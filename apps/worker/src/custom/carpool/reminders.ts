/**
 * 拼车到期推送提醒（定时任务）+ 拼车专属 webhook 通知。
 *
 * 由 `apps/worker/src/cron.ts` 在 `runCronTick` 中共享同一 `CronBudget` 调用。拼车通知**独立于系统订阅通知**：
 * 只走用户在拼车页面单独配置的一个 webhook。JSON 模板走 JSON 替换并转义，纯文本模板原样替换，兼容 ntfy 等纯文本 webhook；
 * URL 走上游 `assertSafeOutboundUrl` 做 SSRF 校验并纳入同一 `CronBudget` 外发预算。
 *
 * 调度与可靠性边界：
 * - 维护模式（`RENEWLET_MAINTENANCE_MODE === "true"`）不调度、不外发、不写 D1；
 * - 仅在用户本地 09:00–09:59 窗口内提醒，其余时间精确休眠到下一次本地 09:00；
 * - 按用户公平轮转、每 tick 至多 1 批（<=20 人）、带租约与可恢复游标；
 * - 外发前显式预留 D1 提交与外发预算，成功批次立即原子写回 `reminded_for` + 日志 + 游标，
 *   失败仅记定时提醒失败日志并进入 30 分钟冷却，绝不写 `reminded_for`，也不受手动测试推送污染。
 *
 * 注意：`assertSafeOutboundUrl` 只在真正发送时 `import()`，避免测试加载 index.ts 时牵连（与 cloudflare:sockets 同理）。
 */
import type { NotificationEmailMessage } from "@renewlet/shared/email-template";
import { CronBudget, CronBudgetExceeded, CRON_SQL_LIMIT } from "../../cron-budget";
import { DEFAULT_SERVER_I18N_LOCALE } from "../../server-i18n";
import type { Env } from "../../types";
import {
  appendCarpoolNotificationLog,
  buildCarpoolNotificationLogStatements,
  getReminderFailureCooldownUntil,
  type CarpoolNotificationConfig,
} from "./notification-store";
import {
  buildMarkRemindedBatchStatement,
  CARPOOL_COMMIT_SQL_RESERVE,
  CARPOOL_MIN_START_SQL,
  CARPOOL_ORPHAN_CLEANUP_MIN_SQL,
  carpoolCheckpointStatement,
  carpoolClaimGuard,
  claimCarpoolReminderAccount,
  enqueueCarpoolReminderAccounts,
  loadNextDueCarpoolBatch,
  purgeBoundedOrphanCarpoolRows,
  readClaimedUserContext,
  releaseCarpoolClaim,
  removeDisabledCarpoolProgress,
  type CarpoolReminderProgress,
  type DueCarpoolMember,
} from "./reminder-progress";
import { ensureCarpoolCronSchema } from "./schema";
import { currentLocalHourEndUtc, dateOnlyInZone, hourInZone, nextLocalHourStartUtc, safeTimeZone } from "./time";

/** 只在用户本地时间的这个整点推送（09:00–09:59）。 */
const REMIND_HOUR = 9;
/** 发送失败后的冷却：期间不重试，冷却过后再试（失败不记 reminded_for，所以不会丢提醒）。 */
const FAILURE_COOLDOWN_MS = 30 * 60_000;
/** 外发前至少预留 2 次 DoH + 1 次 webhook 请求额度，避免只够做 DNS 却在真正外发前耗尽。 */
const MIN_EXTERNAL_REQUESTS_FOR_WEBHOOK = 3;

export interface CarpoolCronTickOptions {
  /** 无提醒可做时是否立即做限量孤儿行清理（carpoolFirst 让位给上游前传 false，由上游结束后再清理）。 */
  allowIdleOrphanCleanup?: boolean;
}

export interface CarpoolCronTickResult {
  schemaReady: boolean;
  didWork: boolean;
  outcome: "maintenance" | "uninitialized" | "deferred" | "idle" | "processed" | "failed";
}

function buildMessage(due: DueCarpoolMember[], now: Date): NotificationEmailMessage {
  const blocks = due.map((d) => {
    const when = d.days < 0 ? `已过期 ${-d.days} 天` : d.days === 0 ? "今天到期" : `${d.days} 天后到期`;
    const lines = [d.subName, `车友：${d.memberName}`];
    if (d.wechat) lines.push(`微信：${d.wechat}`);
    if (d.email) lines.push(`邮箱：${d.email}`);
    lines.push(`到期：${d.expiry}（${when}）`);
    return lines.join("\n");
  });
  return {
    title: "拼车通知提醒",
    content: `以下拼车车友即将到期或已过期：\n\n${blocks.join("\n\n")}`,
    timestamp: now.toISOString(),
    hasPayload: false,
    items: [],
  };
}

// ---- webhook 负载渲染 ----

function applyPlain(template: string, m: NotificationEmailMessage): string {
  return template.replaceAll("{title}", m.title).replaceAll("{content}", m.content).replaceAll("{timestamp}", m.timestamp);
}

function substituteJson(value: unknown, m: NotificationEmailMessage): unknown {
  if (typeof value === "string") return applyPlain(value, m);
  if (Array.isArray(value)) return value.map((item) => substituteJson(item, m));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, substituteJson(item, m)]));
  }
  return value;
}

/** JSON 模板走 JSON 替换（自动转义多行正文），纯文本模板原样替换。 */
export function renderCarpoolPayload(template: string, m: NotificationEmailMessage): string {
  const tpl = template.trim();
  if (!tpl) return `${m.title}\n${m.content}\n${m.timestamp}`;
  try {
    return JSON.stringify(substituteJson(JSON.parse(tpl), m));
  } catch {
    return applyPlain(tpl, m);
  }
}

function parseHeaders(raw: string): Headers {
  const headers = new Headers();
  if (!raw.trim()) return headers;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("请求头不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("请求头不是合法 JSON");
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    headers.set(key, String(value));
  }
  return headers;
}

function collectSecrets(headers: Headers): string[] {
  const out: string[] = [];
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name === "authorization" || name.includes("token") || name.includes("secret") || name.includes("key") || name.includes("signature")) {
      out.push(value);
    }
  });
  return out;
}

/** 拼车专属 webhook 发送：支持纯文本或 JSON 负载。出站统一走上游 `assertSafeOutboundUrl` 与 `sendNotificationRequest`（共享 `CronBudget`）。 */
async function sendRawWebhook(
  config: CarpoolNotificationConfig,
  message: NotificationEmailMessage,
  budget?: CronBudget,
): Promise<void> {
  const [{ assertSafeOutboundUrl }, { sendNotificationRequest, requireNotificationHttpOk }] = await Promise.all([
    import("../../outbound-url-policy"),
    import("../../notification-http"),
  ]);
  const url = await assertSafeOutboundUrl(config.webhookUrl, DEFAULT_SERVER_I18N_LOCALE, undefined, budget);

  const headers = parseHeaders(config.webhookHeaders);
  // 请求头的值里也支持 {title}/{timestamp} 占位符（如 ntfy 的 Title 头）；不替换 {content}（多行会破坏请求头）。
  for (const [key, value] of [...headers]) {
    if (value.includes("{title}") || value.includes("{timestamp}")) {
      headers.set(key, value.replaceAll("{title}", message.title).replaceAll("{timestamp}", message.timestamp));
    }
  }
  const method = config.webhookMethod === "GET" ? "GET" : "POST";
  if (method !== "GET" && !headers.has("content-type")) headers.set("content-type", "text/plain; charset=utf-8");

  const init: RequestInit = { method, headers };
  if (method !== "GET") init.body = renderCarpoolPayload(config.webhookPayload, message);

  const secrets = collectSecrets(headers);
  const response = await sendNotificationRequest(url, init, "Carpool", DEFAULT_SERVER_I18N_LOCALE, {
    secrets,
    ...(budget ? { budget } : {}),
  });
  await requireNotificationHttpOk(response, "Carpool", DEFAULT_SERVER_I18N_LOCALE, { secrets });
}

/**
 * 供「测试」按钮调用：用给定配置发一条测试通知并记 `kind = 'test'` 日志（失败会抛错，由路由转成错误响应）。
 * 发送成功但写日志异常时不伪造失败日志；测试日志永不污染定时提醒冷却窗与 `reminded_for`。
 */
export async function sendCarpoolTestNotification(env: Env, userId: string, config: CarpoolNotificationConfig): Promise<void> {
  const message: NotificationEmailMessage = {
    title: "拼车通知测试",
    content: "这是一条来自「拼车」的测试通知。收到即说明 webhook 配置正确。",
    timestamp: new Date().toISOString(),
    hasPayload: false,
    items: [],
  };
  let sendError: unknown = null;
  try {
    await sendRawWebhook(config, message);
  } catch (error) {
    sendError = error;
  }
  if (sendError !== null) {
    await appendCarpoolNotificationLog(
      env,
      userId,
      false,
      sendError instanceof Error ? sendError.message : String(sendError),
      "测试发送",
      { kind: "test" },
    );
    throw sendError;
  }
  await appendCarpoolNotificationLog(env, userId, true, null, "测试发送", { kind: "test" });
}

/** 决定本轮是否让拼车优先执行：偶数分钟上游优先、奇数分钟拼车优先，防止上游重任务长期占满额度饿死拼车。 */
export function shouldPrioritizeCarpool(now: Date): boolean {
  return Math.floor(now.getTime() / 60_000) % 2 === 1;
}

async function processClaimedCarpoolUser(
  progressEnv: Env,
  businessEnv: Env,
  claim: CarpoolReminderProgress,
  now: Date,
  budget: CronBudget,
): Promise<"processed" | "deferred"> {
  const nowIso = now.toISOString();
  const ctx = await readClaimedUserContext(businessEnv, claim.user_id);
  if (!ctx || ctx.userBanned || !ctx.config.enabled || !ctx.config.webhookUrl.trim()) {
    await removeDisabledCarpoolProgress(progressEnv, claim);
    return "processed";
  }

  const timezone = safeTimeZone(ctx.timezone);
  const hour = hourInZone(now, timezone);
  const nextNineUtc = nextLocalHourStartUtc(now, timezone, REMIND_HOUR);
  if (hour !== REMIND_HOUR) {
    await progressEnv.DB.batch([
      carpoolClaimGuard(progressEnv, claim, false),
      carpoolCheckpointStatement(progressEnv, claim, {
        state: "waiting_window",
        localDate: "",
        timeZone: timezone,
        cursorSubId: "",
        cursorMemberId: "",
        cooldownUntilUtc: claim.cooldown_until_utc && claim.cooldown_until_utc > nowIso ? claim.cooldown_until_utc : null,
        nextCheckAtUtc: nextNineUtc,
        windowEndUtc: "",
        updatedAt: nowIso,
      }),
    ]);
    return "processed";
  }

  const today = dateOnlyInZone(now, timezone);
  const windowEndUtc = currentLocalHourEndUtc(now, timezone, REMIND_HOUR);

  // 检查 30 分钟失败冷却（仅看定时提醒失败，忽略手动测试推送）。
  const progressCooldownUntil = claim.cooldown_until_utc && claim.cooldown_until_utc > nowIso ? claim.cooldown_until_utc : null;
  const logCooldownUntil = progressCooldownUntil ?? await getReminderFailureCooldownUntil(businessEnv, claim.user_id, now, FAILURE_COOLDOWN_MS);
  if (logCooldownUntil) {
    const resumeInWindow = logCooldownUntil < windowEndUtc;
    await progressEnv.DB.batch([
      carpoolClaimGuard(progressEnv, claim, false),
      carpoolCheckpointStatement(progressEnv, claim, {
        state: "cooldown",
        localDate: resumeInWindow && claim.local_date === today ? today : "",
        timeZone: timezone,
        cursorSubId: resumeInWindow && claim.local_date === today ? claim.cursor_sub_id : "",
        cursorMemberId: resumeInWindow && claim.local_date === today ? claim.cursor_member_id : "",
        cooldownUntilUtc: logCooldownUntil,
        nextCheckAtUtc: resumeInWindow ? logCooldownUntil : nextNineUtc,
        windowEndUtc,
        updatedAt: nowIso,
      }),
    ]);
    return "processed";
  }

  const samePass = claim.state === "active" && claim.local_date === today && claim.time_zone === timezone;
  const startSubId = samePass ? claim.cursor_sub_id : "";
  const startMemberId = samePass ? claim.cursor_member_id : "";
  const loaded = await loadNextDueCarpoolBatch(businessEnv, claim.user_id, today, startSubId, startMemberId, budget);

  if (loaded.batch.length === 0) {
    await progressEnv.DB.batch([
      carpoolClaimGuard(progressEnv, claim, false),
      carpoolCheckpointStatement(progressEnv, claim, loaded.hasMore
        ? {
            state: "active",
            localDate: today,
            timeZone: timezone,
            cursorSubId: loaded.nextCursorSubId,
            cursorMemberId: loaded.nextCursorMemberId,
            cooldownUntilUtc: null,
            nextCheckAtUtc: null,
            windowEndUtc,
            updatedAt: nowIso,
          }
        : {
            state: "settled",
            localDate: today,
            timeZone: timezone,
            cursorSubId: "",
            cursorMemberId: "",
            cooldownUntilUtc: null,
            nextCheckAtUtc: nextNineUtc,
            windowEndUtc,
            updatedAt: nowIso,
          }),
    ]);
    return "processed";
  }

  // 外发前硬性预留 D1 原子提交与外发请求额度：不足时绝不外发，直接释放租约等下次触发。
  budget.requireSql(CARPOOL_COMMIT_SQL_RESERVE);
  budget.requireExternal(MIN_EXTERNAL_REQUESTS_FOR_WEBHOOK);

  const context = `到期提醒 ${loaded.batch.length} 位车友`;
  const message = buildMessage(loaded.batch, now);
  let deliveryError: unknown = null;
  try {
    await sendRawWebhook(ctx.config, message, budget);
  } catch (error) {
    if (error instanceof CronBudgetExceeded) throw error;
    deliveryError = error;
  }

  if (deliveryError !== null) {
    const cooldownUntilUtc = new Date(now.getTime() + FAILURE_COOLDOWN_MS).toISOString();
    const resumeInWindow = cooldownUntilUtc < windowEndUtc;
    const errorMessage = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
    await progressEnv.DB.batch([
      carpoolClaimGuard(progressEnv, claim, true),
      ...buildCarpoolNotificationLogStatements(progressEnv, claim.user_id, false, errorMessage, context, "reminder", now),
      carpoolCheckpointStatement(progressEnv, claim, {
        state: "cooldown",
        localDate: resumeInWindow ? today : "",
        timeZone: timezone,
        cursorSubId: resumeInWindow ? startSubId : "",
        cursorMemberId: resumeInWindow ? startMemberId : "",
        cooldownUntilUtc,
        nextCheckAtUtc: resumeInWindow ? cooldownUntilUtc : nextNineUtc,
        windowEndUtc,
        updatedAt: nowIso,
      }),
    ]);
    return "processed";
  }

  // 成功发送后：守卫 + 批量乐观写 reminded_for + 日志 + 裁剪 + 游标在同一 D1 原子批次提交。
  // 若 D1 失败则整批回滚，不会写假失败日志、不会写半套 reminded_for，也不会误标今日完成。
  await progressEnv.DB.batch([
    carpoolClaimGuard(progressEnv, claim, true),
    buildMarkRemindedBatchStatement(progressEnv, claim.user_id, loaded.batch),
    ...buildCarpoolNotificationLogStatements(progressEnv, claim.user_id, true, null, context, "reminder", now),
    carpoolCheckpointStatement(progressEnv, claim, loaded.hasMore
      ? {
          state: "active",
          localDate: today,
          timeZone: timezone,
          cursorSubId: loaded.nextCursorSubId,
          cursorMemberId: loaded.nextCursorMemberId,
          cooldownUntilUtc: null,
          nextCheckAtUtc: null,
          windowEndUtc,
          updatedAt: nowIso,
        }
      : {
          state: "settled",
          localDate: today,
          timeZone: timezone,
          cursorSubId: "",
          cursorMemberId: "",
          cooldownUntilUtc: null,
          nextCheckAtUtc: nextNineUtc,
          windowEndUtc,
          updatedAt: nowIso,
        }),
  ]);
  return "processed";
}

/** 在剩余预算充足时限量回收拼车孤儿行，失败隔离。 */
export async function runCarpoolOrphanCleanupSafe(env: Env, budget: CronBudget): Promise<number> {
  if (env.RENEWLET_MAINTENANCE_MODE === "true") return 0;
  const progressEnv = { ...env, DB: budget.database(env.DB) };
  try {
    const schemaStatus = await ensureCarpoolCronSchema(env.DB, progressEnv, budget);
    if (schemaStatus !== "ready") return 0;
    if (CRON_SQL_LIMIT - budget.used.sql < CARPOOL_ORPHAN_CLEANUP_MIN_SQL) return 0;
    return await purgeBoundedOrphanCarpoolRows(progressEnv);
  } catch (error) {
    if (error instanceof CronBudgetExceeded) return 0;
    console.error("carpool_orphan_cleanup_failed", {
      event: "carpool_orphan_cleanup_failed",
      error: { name: error instanceof Error ? error.name : "Error" },
    });
    return 0;
  }
}

/**
 * 拼车定时提醒单步调度（与上游 `runCronTick` 共享同一 `CronBudget`，失败隔离不向外抛错）。
 */
export async function runCarpoolReminderTickSafe(
  env: Env,
  now: Date,
  budget: CronBudget,
  options: CarpoolCronTickOptions = {},
): Promise<CarpoolCronTickResult> {
  if (env.RENEWLET_MAINTENANCE_MODE === "true") {
    return { schemaReady: false, didWork: false, outcome: "maintenance" };
  }
  const progressEnv = { ...env, DB: budget.database(env.DB) };
  // 业务读查询预留 2 条 SQL，确保异常/预算不足时的租约释放或空页 checkpoint 始终可提交。
  const businessEnv = { ...env, DB: budget.database(env.DB, 2) };
  let claim: CarpoolReminderProgress | null = null;
  let schemaReady = false;
  try {
    const schemaStatus = await ensureCarpoolCronSchema(env.DB, progressEnv, budget);
    if (schemaStatus === "uninitialized") {
      return { schemaReady: false, didWork: false, outcome: "uninitialized" };
    }
    if (schemaStatus === "deferred") {
      return { schemaReady: false, didWork: false, outcome: "deferred" };
    }
    schemaReady = true;

    if (CRON_SQL_LIMIT - budget.used.sql < CARPOOL_MIN_START_SQL) {
      return { schemaReady: true, didWork: false, outcome: "deferred" };
    }

    await enqueueCarpoolReminderAccounts(businessEnv, now);
    claim = await claimCarpoolReminderAccount(businessEnv, now);
    if (!claim) {
      if (options.allowIdleOrphanCleanup) {
        await runCarpoolOrphanCleanupSafe(env, budget);
      }
      return { schemaReady: true, didWork: false, outcome: "idle" };
    }

    const result = await processClaimedCarpoolUser(progressEnv, businessEnv, claim, now, budget);
    if (result === "deferred") {
      await releaseCarpoolClaim(progressEnv, claim);
      claim = null;
      return { schemaReady: true, didWork: false, outcome: "deferred" };
    }
    claim = null;
    await runCarpoolOrphanCleanupSafe(env, budget);
    return { schemaReady: true, didWork: true, outcome: "processed" };
  } catch (error) {
    if (claim) {
      try {
        await releaseCarpoolClaim(progressEnv, claim);
      } catch {
        // 租约释放失败时依靠 15 分钟 claim_until_utc 自动过期接管，不能掩盖主异常。
      }
    }
    if (error instanceof CronBudgetExceeded) {
      return { schemaReady, didWork: false, outcome: "deferred" };
    }
    console.error("carpool_reminder_failed", {
      event: "carpool_reminder_failed",
      phase: claim ? "remind" : "claim",
      error: { name: error instanceof Error ? error.name : "Error" },
    });
    return { schemaReady, didWork: false, outcome: "failed" };
  }
}

/** 兼容入口：执行一次有界拼车提醒 tick（支持外部传入 `now` 与共享 `CronBudget`）。 */
export async function runCarpoolReminders(
  env: Env,
  now = new Date(),
  budget = new CronBudget(),
): Promise<CarpoolCronTickResult> {
  return await runCarpoolReminderTickSafe(env, now, budget, { allowIdleOrphanCleanup: true });
}
