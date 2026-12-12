/**
 * 拼车定时提醒的持久化调度进度、并发租约、有界分页扫描、乐观并发写回与限量孤儿行回收。
 *
 * 对齐上游 `cron-progress.ts` 的设计契约：
 * - 单次触发只认领 1 位到期用户并按最久未服务（`served_at_utc, user_id`）公平轮转；
 * - 并发触发由原子 `UPDATE ... RETURNING` 租约互斥，过期租约（15 分钟）可安全接管，迟到提交由
 *   `carpoolClaimGuard` 整批回滚；
 * - 候选订阅与成员按 `(subscription_id, member_id)` 有界分页扫描，绝不全表拉取；
 * - `reminded_for` 批量写回走 `json_each` 单条 SQL + 乐观并发守卫，防止续费/编辑并发被覆盖；
 * - 孤儿行清理使用 `rowid IN (SELECT ... LIMIT ?)` 限量分批删除。
 */
import { addBillingCycles } from "@renewlet/shared/subscription-renewal";
import { CRON_CLAIM_DURATION_MS, CRON_SQL_LIMIT, type CronBudget } from "../../cron-budget";
import type { Env } from "../../types";
import type { CarpoolNotificationConfig } from "./notification-store";

type CarpoolBillingCycle = "monthly" | "quarterly" | "yearly" | "custom";

export const CARPOOL_ENQUEUE_LIMIT = 50;
export const CARPOOL_SUBSCRIPTION_PAGE_SIZE = 20;
export const CARPOOL_MAX_MEMBERS_PER_MESSAGE = 20;
export const CARPOOL_ORPHAN_CLEANUP_LIMIT = 50;
export const CARPOOL_COMMIT_SQL_RESERVE = 6;
export const CARPOOL_MIN_START_SQL = 5;
export const CARPOOL_ORPHAN_CLEANUP_MIN_SQL = 6;
const CARPOOL_MAX_EMPTY_SCAN_PAGES = 3;

export type CarpoolReminderState = "idle" | "active" | "cooldown" | "settled" | "waiting_window";

export interface CarpoolReminderProgress {
  user_id: string;
  state: CarpoolReminderState;
  local_date: string;
  time_zone: string;
  cursor_sub_id: string;
  cursor_member_id: string;
  claim_token: string;
  claim_until_utc: string;
  served_at_utc: string;
  cooldown_until_utc: string | null;
  next_check_at_utc: string | null;
  window_end_utc: string;
  updated_at: string;
}

export interface ClaimedUserContext {
  userBanned: boolean;
  config: CarpoolNotificationConfig;
  timezone: string;
}

export interface DueCarpoolMember {
  subId: string;
  subName: string;
  memberId: string;
  memberName: string;
  wechat: string | null;
  email: string | null;
  expiry: string;
  days: number;
  // 乐观并发快照字段：发送成功后仅当该成员到期计划未变、reminded_for 未被并发写入新值且仍为 active 才写回 reminded_for。
  snapshotRemindedFor: string | null;
  snapshotExpiryDate: string | null;
  snapshotJoinDate: string | null;
  snapshotAutoCalcExpiry: number;
  snapshotBillingCycle: string;
  snapshotCustomDays: number | null;
}

export interface DueCarpoolBatchResult {
  batch: DueCarpoolMember[];
  hasMore: boolean;
  nextCursorSubId: string;
  nextCursorMemberId: string;
}

interface CandidateSubscriptionRow {
  subscription_id: string;
  subscription_name: string;
  cost_sharing_json: string | null;
}

interface CandidateMemberMetaRow {
  subscription_id: string;
  member_id: string;
  join_date: string | null;
  expiry_date: string | null;
  status: string | null;
  billing_cycle: string | null;
  custom_days: number | null;
  auto_calc_expiry: number | null;
  reminder_days: number | null;
  wechat: string | null;
  email: string | null;
  reminded_for: string | null;
  updated_at: string;
}

interface ParsedCostSharing {
  enabled: boolean;
  members: Array<{ id: string; name: string }>;
}

function compareCodepoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toBillingCycle(value: string | null | undefined): CarpoolBillingCycle {
  return value === "quarterly" || value === "yearly" || value === "custom" ? value : "monthly";
}

function addCycle(dateStr: string, cycle: CarpoolBillingCycle, customDays: number | null): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  try {
    return addBillingCycles(
      dateStr,
      cycle === "yearly" ? "annual" : cycle,
      1,
      cycle === "custom" ? customDays : undefined,
      "day",
    );
  } catch {
    return null;
  }
}

/** 到期日与「今天」相差的天数（date-only）；负数=已过期。today 由调用方按用户时区算好。 */
export function daysBetween(today: string, expiry: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return null;
  const target = Date.parse(`${expiry}T00:00:00.000Z`);
  const base = Date.parse(`${today}T00:00:00.000Z`);
  if (Number.isNaN(target) || Number.isNaN(base)) return null;
  return Math.round((target - base) / 86_400_000);
}

function parseCostSharingForReminder(raw: string | null): ParsedCostSharing {
  if (!raw) return { enabled: false, members: [] };
  try {
    const parsed = JSON.parse(raw) as { enabled?: unknown; members?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || !parsed.enabled || !Array.isArray(parsed.members)) {
      return { enabled: false, members: [] };
    }
    const members = parsed.members
      .filter((item): item is { id: string; name?: unknown } => Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string")
      .map((item) => ({ id: item.id, name: typeof item.name === "string" ? item.name : "" }))
      .sort((left, right) => compareCodepoint(left.id, right.id));
    return { enabled: true, members };
  } catch {
    return { enabled: false, members: [] };
  }
}

/** 将启用了拼车通知且未被禁用的用户有界入队（每 tick 至多 50 人）。 */
export async function enqueueCarpoolReminderAccounts(env: Env, now: Date): Promise<void> {
  const nowIso = now.toISOString();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO carpool_reminder_progress (
       user_id, state, local_date, time_zone, cursor_sub_id, cursor_member_id,
       claim_token, claim_until_utc, served_at_utc, cooldown_until_utc, next_check_at_utc, window_end_utc, updated_at
     )
     SELECT
       u.id, 'idle', '', COALESCE(json_extract(st.settings_json, '$.timezone'), 'UTC'),
       '', '', NULL, NULL, '', NULL, NULL, '', ?
     FROM users AS u
     JOIN carpool_notification AS cn ON cn.user_id = u.id
     LEFT JOIN settings AS st ON st.user_id = u.id
     WHERE u.banned = 0
       AND cn.enabled = 1
       AND TRIM(COALESCE(cn.webhook_url, '')) != ''
       AND NOT EXISTS (SELECT 1 FROM carpool_reminder_progress AS p WHERE p.user_id = u.id)
     ORDER BY u.id ASC
     LIMIT ?`,
  ).bind(nowIso, CARPOOL_ENQUEUE_LIMIT).run();
}

/** 按最久未服务顺序原子认领 1 位到点（或本窗口内数据已更新/时区变更）的用户。 */
export async function claimCarpoolReminderAccount(env: Env, now: Date): Promise<CarpoolReminderProgress | null> {
  const nowIso = now.toISOString();
  const untilIso = new Date(now.getTime() + CRON_CLAIM_DURATION_MS).toISOString();
  return env.DB.prepare(
    `UPDATE carpool_reminder_progress
     SET claim_token = ?, claim_until_utc = ?, served_at_utc = ?
     WHERE user_id = (
       SELECT p.user_id
       FROM carpool_reminder_progress AS p
       JOIN users AS u ON u.id = p.user_id
       JOIN carpool_notification AS cn ON cn.user_id = p.user_id
       LEFT JOIN settings AS st ON st.user_id = p.user_id
       WHERE u.banned = 0
         AND cn.enabled = 1
         AND TRIM(COALESCE(cn.webhook_url, '')) != ''
         AND (p.claim_until_utc IS NULL OR p.claim_until_utc <= ?)
         AND (
           p.next_check_at_utc IS NULL
           OR p.next_check_at_utc <= ?
           OR p.time_zone != COALESCE(json_extract(st.settings_json, '$.timezone'), 'UTC')
           OR (
             p.state = 'settled'
             AND p.window_end_utc != ''
             AND ? < p.window_end_utc
             AND (
               cn.updated_at > p.updated_at
               OR EXISTS (SELECT 1 FROM carpool_plan_subscription AS ps WHERE ps.user_id = p.user_id AND ps.created_at > p.updated_at)
               OR EXISTS (SELECT 1 FROM carpool_member_meta AS m WHERE m.user_id = p.user_id AND m.updated_at > p.updated_at)
               OR EXISTS (SELECT 1 FROM subscriptions AS s WHERE s.user_id = p.user_id AND s.updated_at > p.updated_at)
             )
           )
         )
       ORDER BY p.served_at_utc ASC, p.user_id ASC
       LIMIT 1
     )
     AND (claim_until_utc IS NULL OR claim_until_utc <= ?)
     RETURNING user_id, state, local_date, time_zone, cursor_sub_id, cursor_member_id,
               claim_token, claim_until_utc, served_at_utc, cooldown_until_utc, next_check_at_utc, window_end_utc, updated_at`,
  ).bind(crypto.randomUUID(), untilIso, nowIso, nowIso, nowIso, nowIso, nowIso).first<CarpoolReminderProgress>();
}

/** 单条 SQL 读取用户的禁用态、拼车通知配置和时区。 */
export async function readClaimedUserContext(env: Env, userId: string): Promise<ClaimedUserContext | null> {
  const row = await env.DB.prepare(
    `SELECT
       u.banned AS user_banned,
       cn.enabled AS enabled,
       cn.webhook_url AS webhook_url,
       cn.webhook_method AS webhook_method,
       cn.webhook_headers AS webhook_headers,
       cn.webhook_payload AS webhook_payload,
       COALESCE(json_extract(st.settings_json, '$.timezone'), 'UTC') AS timezone
     FROM users AS u
     LEFT JOIN carpool_notification AS cn ON cn.user_id = u.id
     LEFT JOIN settings AS st ON st.user_id = u.id
     WHERE u.id = ?
     LIMIT 1`,
  ).bind(userId).first<{
    user_banned: number;
    enabled: number | null;
    webhook_url: string | null;
    webhook_method: string | null;
    webhook_headers: string | null;
    webhook_payload: string | null;
    timezone: string | null;
  }>();
  if (!row) return null;
  return {
    userBanned: row.user_banned !== 0,
    config: {
      enabled: row.enabled === 1,
      webhookUrl: row.webhook_url ?? "",
      webhookMethod: row.webhook_method === "GET" ? "GET" : "POST",
      webhookHeaders: row.webhook_headers ?? "",
      webhookPayload: row.webhook_payload ?? "",
    },
    timezone: row.timezone || "UTC",
  };
}

/**
 * 租约与活跃账号守卫：放入事实写回的同一 `DB.batch`，一旦租约被接管或用户被禁用/关闭拼车通知，
 * 整批原子回滚，防止迟到或禁用后的写入污染 `reminded_for` 与进度。
 */
export function carpoolClaimGuard(
  env: Env,
  claim: Pick<CarpoolReminderProgress, "user_id" | "claim_token">,
  requireActiveUser = true,
): D1PreparedStatement {
  if (requireActiveUser) {
    return env.DB.prepare(
      `SELECT CASE WHEN EXISTS (
         SELECT 1
         FROM carpool_reminder_progress AS p
         JOIN users AS u ON u.id = p.user_id
         JOIN carpool_notification AS cn ON cn.user_id = p.user_id
         WHERE p.user_id = ?
           AND p.claim_token = ?
           AND u.banned = 0
           AND cn.enabled = 1
           AND TRIM(COALESCE(cn.webhook_url, '')) != ''
       ) THEN 1 ELSE json('CARPOOL_CLAIM_LOST') END AS carpool_claim_guard`,
    ).bind(claim.user_id, claim.claim_token);
  }
  return env.DB.prepare(
    `SELECT CASE WHEN EXISTS (
       SELECT 1 FROM carpool_reminder_progress WHERE user_id = ? AND claim_token = ?
     ) THEN 1 ELSE json('CARPOOL_CLAIM_LOST') END AS carpool_claim_guard`,
  ).bind(claim.user_id, claim.claim_token);
}

export interface CarpoolCheckpointInput {
  state: CarpoolReminderState;
  localDate: string;
  timeZone: string;
  cursorSubId: string;
  cursorMemberId: string;
  cooldownUntilUtc: string | null;
  nextCheckAtUtc: string | null;
  windowEndUtc: string;
  updatedAt: string;
}

/** 释放租约并持久化下一阶段状态与游标。 */
export function carpoolCheckpointStatement(
  env: Env,
  claim: Pick<CarpoolReminderProgress, "user_id" | "claim_token">,
  next: CarpoolCheckpointInput,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE carpool_reminder_progress
     SET state = ?,
         local_date = ?,
         time_zone = ?,
         cursor_sub_id = ?,
         cursor_member_id = ?,
         claim_token = NULL,
         claim_until_utc = NULL,
         cooldown_until_utc = ?,
         next_check_at_utc = ?,
         window_end_utc = ?,
         updated_at = ?
     WHERE user_id = ? AND claim_token = ?`,
  ).bind(
    next.state,
    next.localDate,
    next.timeZone,
    next.cursorSubId,
    next.cursorMemberId,
    next.cooldownUntilUtc,
    next.nextCheckAtUtc,
    next.windowEndUtc,
    next.updatedAt,
    claim.user_id,
    claim.claim_token,
  );
}

/** 仅释放当前租约（用于预算不足或瞬时异常延后，不丢弃已有游标）。 */
export async function releaseCarpoolClaim(
  env: Env,
  claim: Pick<CarpoolReminderProgress, "user_id" | "claim_token">,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE carpool_reminder_progress
     SET claim_token = NULL, claim_until_utc = NULL
     WHERE user_id = ? AND claim_token = ?`,
  ).bind(claim.user_id, claim.claim_token).run();
}

/** 用户被禁用或关闭拼车通知时移除其进度行（带租约校验）。 */
export async function removeDisabledCarpoolProgress(
  env: Env,
  claim: Pick<CarpoolReminderProgress, "user_id" | "claim_token">,
): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM carpool_reminder_progress WHERE user_id = ? AND claim_token = ?`,
  ).bind(claim.user_id, claim.claim_token).run();
}

/**
 * 单条 SQL 批量提交本批次的 `reminded_for`，并带乐观并发守卫：
 * - 不依赖 `updated_at` 完全相等：发送进行中用户仅改微信/邮箱/账号或编辑同车其他成员时，
 *   `saveCarpoolMembers` 会推进整车成员的 `updated_at`，但相同成员相同到期日仍应正常落盘 `reminded_for`，
 *   避免本窗口因变更唤醒后重复推送；
 * - 若期间成员被并发续费、改期、暂停/过期，或 `reminded_for` 已被并发写入其他值（防覆盖新 `reminded_for`），
 *   该成员行自动跳过。
 */
export function buildMarkRemindedBatchStatement(
  env: Env,
  userId: string,
  delivered: readonly DueCarpoolMember[],
): D1PreparedStatement {
  const payload = JSON.stringify(
    delivered.map((item) => ({
      subId: item.subId,
      memberId: item.memberId,
      expiry: item.expiry,
      remindedFor: item.snapshotRemindedFor,
      expiryDate: item.snapshotExpiryDate,
      joinDate: item.snapshotJoinDate,
      autoCalcExpiry: item.snapshotAutoCalcExpiry,
      billingCycle: item.snapshotBillingCycle,
      customDays: item.snapshotCustomDays,
    })),
  );
  return env.DB.prepare(
    `UPDATE carpool_member_meta
     SET reminded_for = (
       SELECT json_extract(j.value, '$.expiry')
       FROM json_each(?) AS j
       WHERE json_extract(j.value, '$.subId') = carpool_member_meta.subscription_id
         AND json_extract(j.value, '$.memberId') = carpool_member_meta.member_id
       LIMIT 1
     )
     WHERE user_id = ?
       AND (status IS NULL OR status NOT IN ('paused', 'expired'))
       AND EXISTS (
         SELECT 1
         FROM json_each(?) AS j
         WHERE json_extract(j.value, '$.subId') = carpool_member_meta.subscription_id
           AND json_extract(j.value, '$.memberId') = carpool_member_meta.member_id
           AND carpool_member_meta.reminded_for IS json_extract(j.value, '$.remindedFor')
           AND COALESCE(carpool_member_meta.auto_calc_expiry, 0) = json_extract(j.value, '$.autoCalcExpiry')
           AND (
             (
               json_extract(j.value, '$.autoCalcExpiry') = 0
               AND carpool_member_meta.expiry_date IS json_extract(j.value, '$.expiryDate')
             )
             OR (
               json_extract(j.value, '$.autoCalcExpiry') = 1
               AND carpool_member_meta.join_date IS json_extract(j.value, '$.joinDate')
               AND COALESCE(carpool_member_meta.billing_cycle, 'monthly') = json_extract(j.value, '$.billingCycle')
               AND (
                 COALESCE(carpool_member_meta.billing_cycle, 'monthly') != 'custom'
                 OR carpool_member_meta.custom_days IS json_extract(j.value, '$.customDays')
               )
             )
           )
       )`,
  ).bind(payload, userId, payload);
}

/**
 * 从游标 `(startSubId, startMemberId)` 起有界分页加载最多 1 批（<= 20 人）待提醒车友。
 * 仅命中「已入计划 + 订阅 active + 分摊 enabled + 成员 active + 未针对该到期日提醒过」的对象。
 */
export async function loadNextDueCarpoolBatch(
  env: Env,
  userId: string,
  today: string,
  startSubId: string,
  startMemberId: string,
  budget: CronBudget,
): Promise<DueCarpoolBatchResult> {
  let cursorSubId = startSubId;
  let cursorMemberId = startMemberId;

  for (let page = 0; page < CARPOOL_MAX_EMPTY_SCAN_PAGES; page++) {
    const inclusiveSub = cursorSubId !== "" && cursorMemberId !== "";
    const subComparator = inclusiveSub ? ">=" : ">";
    const subsResult = await env.DB.prepare(
      `SELECT
         s.id AS subscription_id,
         s.name AS subscription_name,
         s.cost_sharing_json AS cost_sharing_json
       FROM subscriptions AS s
       WHERE s.user_id = ?
         AND s.status = 'active'
         AND s.id ${subComparator} ?
         AND EXISTS (
           SELECT 1 FROM carpool_plan_subscription AS ps
           WHERE ps.user_id = s.user_id AND ps.subscription_id = s.id
         )
         AND EXISTS (
           SELECT 1 FROM carpool_member_meta AS m
           WHERE m.user_id = s.user_id
             AND m.subscription_id = s.id
             AND (m.status IS NULL OR m.status NOT IN ('paused', 'expired'))
             AND m.reminder_days IS NOT NULL
             AND m.reminder_days >= 0
         )
       ORDER BY s.id ASC
       LIMIT ?`,
    ).bind(userId, cursorSubId, CARPOOL_SUBSCRIPTION_PAGE_SIZE).all<CandidateSubscriptionRow>();

    const subs = subsResult.results ?? [];
    if (subs.length === 0) {
      return { batch: [], hasMore: false, nextCursorSubId: "", nextCursorMemberId: "" };
    }

    const subIdsJson = JSON.stringify(subs.map((row) => row.subscription_id));
    const metaResult = await env.DB.prepare(
      `SELECT
         subscription_id, member_id, join_date, expiry_date, status, billing_cycle,
         custom_days, auto_calc_expiry, reminder_days, wechat, email, reminded_for, updated_at
       FROM carpool_member_meta
       WHERE user_id = ?
         AND subscription_id IN (SELECT value FROM json_each(?))
         AND (status IS NULL OR status NOT IN ('paused', 'expired'))
         AND reminder_days IS NOT NULL
         AND reminder_days >= 0
       ORDER BY subscription_id ASC, member_id ASC`,
    ).bind(userId, subIdsJson).all<CandidateMemberMetaRow>();

    const metaByKey = new Map<string, CandidateMemberMetaRow>();
    for (const row of metaResult.results ?? []) {
      metaByKey.set(`${row.subscription_id}\0${row.member_id}`, row);
    }

    const due: DueCarpoolMember[] = [];
    for (const sub of subs) {
      const costSharing = parseCostSharingForReminder(sub.cost_sharing_json);
      if (!costSharing.enabled) continue;
      for (const member of costSharing.members) {
        if (inclusiveSub && sub.subscription_id === cursorSubId && compareCodepoint(member.id, cursorMemberId) <= 0) {
          continue;
        }
        const meta = metaByKey.get(`${sub.subscription_id}\0${member.id}`);
        if (!meta) continue;
        if (meta.status === "paused" || meta.status === "expired") continue;
        const reminderDays = typeof meta.reminder_days === "number" ? meta.reminder_days : -1;
        if (reminderDays < 0) continue;

        const billingCycle = toBillingCycle(meta.billing_cycle);
        const autoCalcExpiry = meta.auto_calc_expiry === 1;
        const effectiveExpiry = autoCalcExpiry && meta.join_date
          ? addCycle(meta.join_date, billingCycle, meta.custom_days ?? null)
          : meta.expiry_date ?? null;
        if (!effectiveExpiry) continue;

        const days = daysBetween(today, effectiveExpiry);
        if (days === null || days > reminderDays) continue;
        if (meta.reminded_for === effectiveExpiry) continue;

        due.push({
          subId: sub.subscription_id,
          subName: sub.subscription_name,
          memberId: member.id,
          memberName: member.name,
          wechat: meta.wechat ?? null,
          email: meta.email ?? null,
          expiry: effectiveExpiry,
          days,
          snapshotRemindedFor: meta.reminded_for ?? null,
          snapshotExpiryDate: meta.expiry_date ?? null,
          snapshotJoinDate: meta.join_date ?? null,
          snapshotAutoCalcExpiry: autoCalcExpiry ? 1 : 0,
          snapshotBillingCycle: billingCycle,
          snapshotCustomDays: billingCycle === "custom" ? (meta.custom_days ?? null) : null,
        });
        if (due.length > CARPOOL_MAX_MEMBERS_PER_MESSAGE) break;
      }
      if (due.length > CARPOOL_MAX_MEMBERS_PER_MESSAGE) break;
    }

    if (due.length > CARPOOL_MAX_MEMBERS_PER_MESSAGE) {
      const batch = due.slice(0, CARPOOL_MAX_MEMBERS_PER_MESSAGE);
      const last = batch[batch.length - 1]!;
      return {
        batch,
        hasMore: true,
        nextCursorSubId: last.subId,
        nextCursorMemberId: last.memberId,
      };
    }

    const reachedEnd = subs.length < CARPOOL_SUBSCRIPTION_PAGE_SIZE;
    const lastSubId = subs[subs.length - 1]!.subscription_id;
    if (due.length > 0 || reachedEnd) {
      return {
        batch: due,
        hasMore: !reachedEnd,
        nextCursorSubId: reachedEnd ? "" : lastSubId,
        nextCursorMemberId: "",
      };
    }

    // 本页无待发成员且还有下一页：若剩余预算仍足以为下一轮发送预留提交额度，继续推进；否则落游标等下一次 tick。
    cursorSubId = lastSubId;
    cursorMemberId = "";
    const remainingSql = CRON_SQL_LIMIT - budget.used.sql;
    if (remainingSql < CARPOOL_COMMIT_SQL_RESERVE + 4) {
      return { batch: [], hasMore: true, nextCursorSubId: cursorSubId, nextCursorMemberId: "" };
    }
  }

  return { batch: [], hasMore: true, nextCursorSubId: cursorSubId, nextCursorMemberId: "" };
}

/**
 * 限量回收拼车自定义表孤儿行（每表每 tick 至多 `limit` 行，总计 4 条 SQL）：
 * 订阅被删除后清理三张关联表孤儿行，同时清理已删/禁用/关闭拼车通知用户的进度行。
 */
export async function purgeBoundedOrphanCarpoolRows(
  env: Env,
  limit = CARPOOL_ORPHAN_CLEANUP_LIMIT,
): Promise<number> {
  const orphanSubTable = (table: "carpool_member_meta" | "carpool_subscription_meta" | "carpool_plan_subscription") =>
    env.DB.prepare(
      `DELETE FROM ${table}
       WHERE rowid IN (
         SELECT t.rowid FROM ${table} AS t
         WHERE NOT EXISTS (
           SELECT 1 FROM subscriptions AS s
           WHERE s.id = t.subscription_id AND s.user_id = t.user_id
         )
         LIMIT ?
       )`,
    ).bind(limit);

  const orphanProgress = env.DB.prepare(
    `DELETE FROM carpool_reminder_progress
     WHERE rowid IN (
       SELECT p.rowid FROM carpool_reminder_progress AS p
       WHERE NOT EXISTS (
         SELECT 1
         FROM users AS u
         JOIN carpool_notification AS cn ON cn.user_id = u.id
         WHERE u.id = p.user_id
           AND u.banned = 0
           AND cn.enabled = 1
           AND TRIM(COALESCE(cn.webhook_url, '')) != ''
       )
       LIMIT ?
     )`,
  ).bind(limit);

  const results = await env.DB.batch([
    orphanSubTable("carpool_member_meta"),
    orphanSubTable("carpool_subscription_meta"),
    orphanSubTable("carpool_plan_subscription"),
    orphanProgress,
  ]);
  return results.reduce((sum, item) => sum + (item.meta?.changes ?? 0), 0);
}
