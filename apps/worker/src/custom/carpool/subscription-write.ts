/**
 * 拼车共享订阅写入层：在同一个 D1 batch 内原子维护 `subscriptions`、上游收款索引镜像、
 * 订阅列表/统计派生状态与拼车扩展表，并以乐观锁 `expectedUpdatedAt` + 快照 guard 防止并发覆盖。
 */
import {
  nextCostSharingCollectionReminderDate,
  type CostSharing,
  type CostSharingMember,
  type CostSharingSplitMode,
} from "@renewlet/shared/cost-sharing";
import { moneyFromNumber } from "@renewlet/shared/money";
import type { BillingCycle } from "@renewlet/shared/runtime";
import type { ApiAppSettings } from "@renewlet/shared/schemas/settings";
import { boolToInt, getSettings, getSubscription, subscriptionRowValues } from "../../db";
import { subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import { dateOnlyInZone as upstreamDateOnlyInZone } from "../../subscription-renewal";
import type { Env, SubscriptionRow } from "../../types";
import { costSharingContractError } from "./contract";
import { ensureCarpoolSchema } from "./schema";
import {
  addCycle,
  defaultMeta,
  nextRenewalExpiry,
  normalizeText,
  parseCostSharing,
  toBillingCycle,
  toMemberStatus,
  type CarpoolMemberInput,
} from "./shared";
import { dateOnlyInZone as carpoolDateOnlyInZone } from "./time";

const EDIT_CONFLICT_MESSAGE = "该订阅已被其他页面或操作更新，请先刷新最新数据后再保存";

export interface SaveCarpoolMembersInput {
  expectedUpdatedAt: string;
  enabled: boolean;
  splitMode: CostSharingSplitMode;
  account?: string | undefined;
  cardLast4?: string | undefined;
  members: CarpoolMemberInput[];
}

export type SaveCarpoolMembersResult =
  | { ok: true; updatedAt: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; message: string; currentUpdatedAt: string }
  | { ok: false; reason: "invalid"; message: string };

export type RenewCarpoolMemberResult =
  | { ok: true; newExpiry: string; updatedAt: string }
  | { ok: false; reason: "not_found"; newExpiry: null }
  | { ok: false; reason: "conflict"; message: string; currentUpdatedAt: string; newExpiry: null };

/** 同一毫秒内的连续修改也必须推进 updated_at，避免旧版本草稿与并发续费逃过版本检查。 */
function nextMonotonicTimestamp(previousUpdatedAt: string, now: Date): string {
  const previousMs = Date.parse(previousUpdatedAt);
  const nextMs = Number.isFinite(previousMs) ? Math.max(now.getTime(), previousMs + 1) : now.getTime();
  return new Date(nextMs).toISOString();
}

function sameAnchorMap(
  left: Map<string, string | null>,
  right: Map<string, string | null>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [id, date] of left) {
    if (!right.has(id) || right.get(id) !== date) return false;
  }
  return true;
}

function anchorsPreserved(
  previous: Map<string, string | null>,
  next: Map<string, string | null>,
): boolean {
  for (const [id, date] of previous) {
    if (!next.has(id) || next.get(id) !== date) return false;
  }
  return true;
}

/**
 * 计算家庭共享收款提醒镜像列。
 *
 * 仅编辑联系方式、备注、分摊金额或拼车独立周期字段时，家庭收款锚点并未变化：此时直接保留
 * 现有镜像，避免按「今天」重算导致跳过尚未被上游 Cron 处理的待收款日期。
 */
function resolveCollectionReminderMirror(
  existing: SubscriptionRow,
  previous: CostSharing,
  next: CostSharing,
  hasMembers: boolean,
  settings: Pick<ApiAppSettings, "timezone" | "notificationReminderDays">,
  now: Date,
): { enabled: boolean; nextReminderDate: string | null } {
  const reminder = next.collectionReminder;
  if (!hasMembers || !next.enabled || !reminder?.enabled) {
    return { enabled: false, nextReminderDate: null };
  }

  const sameScheduleBase =
    previous.enabled
    && previous.collectionReminder?.enabled === true
    && previous.collectionReminder.reminderDays === reminder.reminderDays;
  const existingMirrorDate =
    existing.cost_sharing_collection_reminder_enabled === 1
      ? existing.cost_sharing_next_collection_reminder_date
      : null;
  const previousAnchors = new Map(previous.members.map((member) => [member.id, member.joinedDate ?? null]));
  const nextAnchors = new Map(next.members.map((member) => [member.id, member.joinedDate ?? null]));

  if (sameScheduleBase && existingMirrorDate !== null && sameAnchorMap(previousAnchors, nextAnchors)) {
    return { enabled: true, nextReminderDate: existingMirrorDate };
  }

  const referenceDate = upstreamDateOnlyInZone(now, settings.timezone);
  const recomputed = nextCostSharingCollectionReminderDate({
    costSharing: next,
    subscriptionStartDate: existing.start_date,
    nextBillingDate: existing.next_billing_date,
    billingCycle: existing.billing_cycle as BillingCycle,
    customDays: existing.custom_days,
    customCycleUnit: existing.custom_cycle_unit,
    oneTimeTermCount: existing.one_time_term_count,
    oneTimeTermUnit: existing.one_time_term_unit,
    notificationReminderDays: settings.notificationReminderDays,
    referenceDate,
  });

  if (
    sameScheduleBase
    && existingMirrorDate !== null
    && recomputed !== null
    && anchorsPreserved(previousAnchors, nextAnchors)
    && existingMirrorDate < recomputed
  ) {
    return { enabled: true, nextReminderDate: existingMirrorDate };
  }

  return { enabled: Boolean(recomputed), nextReminderDate: recomputed };
}

/**
 * 覆盖式保存一条订阅的车辆信息与拼车成员。
 *
 * 在同一个 D1 batch 内完成：
 * 1. 上游 `subscriptionDerivedMutationPlan` 快照 guard（确保并发更新无法覆盖新值或破坏统计计数）；
 * 2. 更新 `subscriptions` 的 `cost_sharing_json`、收款索引镜像列和 `updated_at`（不动余额/主周期/备注等）；
 * 3. 更新 `subscription_list_index` 等派生表；
 * 4. 增量删除已移除成员的 `carpool_member_meta`，并用 UPSERT 更新现存成员（不覆盖 Cron 写入的 `reminded_for`）。
 */
export async function saveCarpoolMembers(
  env: Env,
  userId: string,
  subscriptionId: string,
  input: SaveCarpoolMembersInput,
): Promise<SaveCarpoolMembersResult> {
  await ensureCarpoolSchema(env);

  const existing = await getSubscription(env, userId, subscriptionId);
  if (!existing) return { ok: false, reason: "not_found" };
  if (existing.updated_at !== input.expectedUpdatedAt) {
    return {
      ok: false,
      reason: "conflict",
      message: EDIT_CONFLICT_MESSAGE,
      currentUpdatedAt: existing.updated_at,
    };
  }

  // 保留家庭共享侧设置、但拼车 UI 不管理的成员字段（id、currency、note、joinedDate、既有 customAmount）。
  const previous = parseCostSharing(existing.cost_sharing_json ?? null);
  const previousById = new Map(previous.members.map((member) => [member.id, member]));

  const members = input.members.map((member) => {
    const id = member.id && previousById.has(member.id) ? member.id : crypto.randomUUID();
    const prior = member.id ? previousById.get(member.id) : undefined;
    const customAmount = typeof member.customAmount === "number"
      ? moneyFromNumber(member.customAmount)
      : input.splitMode === "custom"
        ? (prior?.customAmount ?? moneyFromNumber(0))
        : prior?.customAmount;
    const costMember: CostSharingMember = {
      id,
      name: member.name.trim(),
      ...(member.note?.trim() ? { note: member.note.trim() } : prior?.note ? { note: prior.note } : {}),
      // 上游 joinedDate 是家庭收款周期依据；拼车 joinDate/expiryDate 独立保存于 carpool_member_meta，绝不混写。
      ...(prior?.joinedDate ? { joinedDate: prior.joinedDate } : {}),
      ...(prior?.currency ? { currency: prior.currency } : {}),
      ...(customAmount !== undefined ? { customAmount } : {}),
    };
    return { costMember, input: member };
  });

  const hasMembers = members.length > 0;
  const enabled = input.enabled && hasMembers;
  // 上游 costSharingSchema 禁止 enabled=false 且 collectionReminder.enabled=true；关闭开关时保留 reminderDays 并置 false。
  const collectionReminder = previous.collectionReminder
    ? {
        enabled: enabled ? previous.collectionReminder.enabled : false,
        reminderDays: previous.collectionReminder.reminderDays,
      }
    : undefined;

  const costSharing: CostSharing = {
    enabled,
    splitMode: input.splitMode,
    members: members.map((item) => item.costMember),
    ...(collectionReminder ? { collectionReminder } : {}),
  };
  const invalid = hasMembers
    ? costSharingContractError(costSharing, {
        billingCycle: existing.billing_cycle as BillingCycle,
        startDate: existing.start_date,
        nextBillingDate: existing.next_billing_date,
        oneTimeTermCount: existing.one_time_term_count,
        oneTimeTermUnit: existing.one_time_term_unit,
      })
    : null;
  if (invalid) return { ok: false, reason: "invalid", message: invalid };

  const costSharingJson = hasMembers ? JSON.stringify(costSharing) : "{}";
  const settings = await getSettings(env, userId);
  const now = new Date();
  const timestamp = nextMonotonicTimestamp(existing.updated_at, now);
  const mirror = resolveCollectionReminderMirror(existing, previous, costSharing, hasMembers, settings, now);

  const after: SubscriptionRow = {
    ...existing,
    cost_sharing_json: costSharingJson,
    cost_sharing_collection_reminder_enabled: boolToInt(mirror.enabled),
    cost_sharing_next_collection_reminder_date: mirror.nextReminderDate,
    updated_at: timestamp,
  };

  const factStatement = env.DB.prepare(`
    UPDATE subscriptions
    SET cost_sharing_json = ?,
        cost_sharing_collection_reminder_enabled = ?,
        cost_sharing_next_collection_reminder_date = ?,
        updated_at = ?
    WHERE user_id = ? AND id = ?
  `).bind(
    after.cost_sharing_json,
    after.cost_sharing_collection_reminder_enabled,
    after.cost_sharing_next_collection_reminder_date,
    after.updated_at,
    userId,
    subscriptionId,
  );
  const derived = subscriptionDerivedMutationPlan(env, { before: existing, after, kind: "update" }, settings, now);

  const memberIds = members.map((item) => item.costMember.id);
  const deleteRemovedMembersStatement = memberIds.length === 0
    ? env.DB.prepare(`DELETE FROM carpool_member_meta WHERE user_id = ? AND subscription_id = ?`)
        .bind(userId, subscriptionId)
    : env.DB.prepare(
        `DELETE FROM carpool_member_meta
         WHERE user_id = ? AND subscription_id = ?
           AND member_id NOT IN (SELECT value FROM json_each(?))`,
      ).bind(userId, subscriptionId, JSON.stringify(memberIds));

  // 用 ON CONFLICT DO UPDATE 而不是全删重写：即使 Cron 在读之后、batch 之前写入了 reminded_for，也不会被覆盖回 NULL。
  const carpoolStatements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO carpool_subscription_meta (user_id, subscription_id, account, card_last4, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, subscription_id) DO UPDATE SET
         account = excluded.account,
         card_last4 = excluded.card_last4,
         updated_at = excluded.updated_at`,
    ).bind(userId, subscriptionId, normalizeText(input.account), normalizeText(input.cardLast4), timestamp, timestamp),
    deleteRemovedMembersStatement,
    ...members.map(({ costMember, input: member }) => {
      // 未传 amountCny（undefined）时保留 carpool_member_meta 现有值（可能是实付额或 NULL），
      // 避免只改联系人/启停/续费时把原 amount_cny 清空，也避免把自动折算 CNY 误写进数据库。
      const hasAmountCnyUpdate = member.amountCny !== undefined;
      const amountCnyUpdateClause = hasAmountCnyUpdate ? "\n           amount_cny = excluded.amount_cny," : "";
      return env.DB.prepare(
        `INSERT INTO carpool_member_meta
           (user_id, subscription_id, member_id, join_date, expiry_date, status, billing_cycle, custom_days, auto_calc_expiry, reminder_days, wechat, email, amount_cny, reminded_for, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT (user_id, subscription_id, member_id) DO UPDATE SET
           join_date = excluded.join_date,
           expiry_date = excluded.expiry_date,
           status = excluded.status,
           billing_cycle = excluded.billing_cycle,
           custom_days = excluded.custom_days,
           auto_calc_expiry = excluded.auto_calc_expiry,
           reminder_days = excluded.reminder_days,
           wechat = excluded.wechat,
           email = excluded.email,${amountCnyUpdateClause}
           updated_at = excluded.updated_at`,
      ).bind(
        userId,
        subscriptionId,
        costMember.id,
        normalizeText(member.joinDate),
        normalizeText(member.expiryDate),
        toMemberStatus(member.status),
        toBillingCycle(member.billingCycle),
        member.billingCycle === "custom" && typeof member.customDays === "number" ? member.customDays : null,
        member.autoCalcExpiry ? 1 : 0,
        typeof member.reminderDays === "number" ? member.reminderDays : -1,
        normalizeText(member.wechat),
        normalizeText(member.email),
        typeof member.amountCny === "number" ? member.amountCny : null,
        timestamp,
        timestamp,
      );
    }),
  ];

  try {
    await env.DB.batch([...derived.beforeFact, factStatement, ...derived.afterFact, ...carpoolStatements]);
  } catch (error) {
    // 仅在 batch 失败后回读区分并发编辑、订阅删除与真实存储故障，不把存储错误伪装成 409。
    const current = await getSubscription(env, userId, subscriptionId).catch(() => { throw error; });
    if (!current) return { ok: false, reason: "not_found" };
    if (
      current.updated_at !== input.expectedUpdatedAt
      || JSON.stringify(subscriptionRowValues(current)) !== JSON.stringify(subscriptionRowValues(existing))
    ) {
      return {
        ok: false,
        reason: "conflict",
        message: EDIT_CONFLICT_MESSAGE,
        currentUpdatedAt: current.updated_at,
      };
    }
    throw error;
  }

  return { ok: true, updatedAt: timestamp };
}

/**
 * 手动续费一个成员：仅推进该成员的拼车到期日、清除其提醒去重标记并置为「使用中」，
 * 不推进主订阅的 `next_billing_date`，且禁止续费已从 `cost_sharing_json` 移除的成员。
 *
 * 与 `saveCarpoolMembers` 共享 `subscriptions.updated_at` 乐观锁与快照 guard：
 * - 单人续费会原子推进 `subscriptions.updated_at` 与列表索引，防止旧草稿随后静默覆盖本次续费；
 * - 若保存并发移除了该成员，续费 batch 回滚并返回 not_found，不会复活已删除成员的 overlay 行。
 */
export async function renewCarpoolMember(
  env: Env,
  userId: string,
  subscriptionId: string,
  memberId: string,
  options?: { expectedUpdatedAt?: string | undefined },
): Promise<RenewCarpoolMemberResult> {
  await ensureCarpoolSchema(env);

  const existing = await getSubscription(env, userId, subscriptionId);
  if (!existing) return { ok: false, reason: "not_found", newExpiry: null };
  if (options?.expectedUpdatedAt && existing.updated_at !== options.expectedUpdatedAt) {
    return {
      ok: false,
      reason: "conflict",
      message: EDIT_CONFLICT_MESSAGE,
      currentUpdatedAt: existing.updated_at,
      newExpiry: null,
    };
  }

  // 必须以共享 cost_sharing_json 为成员存在性的唯一事实源：家庭共享侧移除了成员时，
  // carpool_member_meta 可能仍残留旧行，绝不允许据此继续续费已移除成员。
  const costSharing = parseCostSharing(existing.cost_sharing_json ?? null);
  if (!costSharing.members.some((member) => member.id === memberId)) {
    return { ok: false, reason: "not_found", newExpiry: null };
  }

  const [row, settings] = await Promise.all([
    env.DB.prepare(
      `SELECT join_date, expiry_date, billing_cycle, custom_days, auto_calc_expiry
       FROM carpool_member_meta WHERE user_id = ? AND subscription_id = ? AND member_id = ? LIMIT 1`,
    )
      .bind(userId, subscriptionId, memberId)
      .first<{
        join_date: string | null;
        expiry_date: string | null;
        billing_cycle: string | null;
        custom_days: number | null;
        auto_calc_expiry: number | null;
      }>(),
    getSettings(env, userId),
  ]);

  const now = new Date();
  const cycle = toBillingCycle(row?.billing_cycle);
  const customDays = row?.custom_days ?? null;
  const todayStr = carpoolDateOnlyInZone(now, settings.timezone || "UTC");
  const currentExpiry =
    row?.auto_calc_expiry === 1 && row.join_date ? addCycle(row.join_date, cycle, customDays) : (row?.expiry_date ?? null);
  const newExpiry = nextRenewalExpiry(currentExpiry, cycle, customDays, todayStr);
  const timestamp = nextMonotonicTimestamp(existing.updated_at, now);

  const after: SubscriptionRow = {
    ...existing,
    updated_at: timestamp,
  };
  const factStatement = env.DB.prepare(
    `UPDATE subscriptions SET updated_at = ? WHERE user_id = ? AND id = ?`,
  ).bind(timestamp, userId, subscriptionId);
  const derived = subscriptionDerivedMutationPlan(env, { before: existing, after, kind: "update" }, settings, now);
  const memberMetaStatement = env.DB.prepare(
    `INSERT INTO carpool_member_meta
       (user_id, subscription_id, member_id, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, reminded_for, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, 0, ?, NULL, ?, ?)
     ON CONFLICT (user_id, subscription_id, member_id) DO UPDATE SET
       expiry_date = excluded.expiry_date,
       auto_calc_expiry = 0,
       status = 'active',
       reminded_for = NULL,
       updated_at = excluded.updated_at`,
  ).bind(userId, subscriptionId, memberId, newExpiry, cycle, defaultMeta().reminderDays, timestamp, timestamp);

  try {
    await env.DB.batch([...derived.beforeFact, factStatement, ...derived.afterFact, memberMetaStatement]);
  } catch (error) {
    const current = await getSubscription(env, userId, subscriptionId).catch(() => { throw error; });
    if (!current) return { ok: false, reason: "not_found", newExpiry: null };
    if (!parseCostSharing(current.cost_sharing_json ?? null).members.some((member) => member.id === memberId)) {
      return { ok: false, reason: "not_found", newExpiry: null };
    }
    if (
      current.updated_at !== existing.updated_at
      || JSON.stringify(subscriptionRowValues(current)) !== JSON.stringify(subscriptionRowValues(existing))
    ) {
      return {
        ok: false,
        reason: "conflict",
        message: EDIT_CONFLICT_MESSAGE,
        currentUpdatedAt: current.updated_at,
        newExpiry: null,
      };
    }
    throw error;
  }

  return { ok: true, newExpiry, updatedAt: timestamp };
}
