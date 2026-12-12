/**
 * 拼车专属通知的配置与发送日志存储。
 *
 * 拼车通知独立于系统订阅通知：只有一个用户自己配的 webhook。从 store.ts 拆出以控制单文件长度，
 * 表的建表/补列仍统一由 schema.ts 的 `ensureCarpoolSchema` 负责。
 */
import type { Env } from "../../types";
import { ensureCarpoolSchema } from "./schema";

/** 拼车专属通知配置（只支持 webhook；系统 webhook 是给订阅用的，这里独立一份，字段照搬系统 webhook）。 */
export interface CarpoolNotificationConfig {
  enabled: boolean;
  webhookUrl: string;
  webhookMethod: "GET" | "POST";
  webhookHeaders: string;
  webhookPayload: string;
}

/** 通知日志来源：区分定时提醒与手动测试推送，防止测试失败污染定时提醒冷却窗。 */
export type CarpoolNotificationLogKind = "reminder" | "test";

const DEFAULT_NOTIFICATION: CarpoolNotificationConfig = {
  enabled: false,
  webhookUrl: "",
  webhookMethod: "POST",
  webhookHeaders: "",
  webhookPayload: "",
};

const MAX_LOG_ROWS_PER_USER = 30;
const LEGACY_TEST_CONTEXT = "测试发送";

/** 读取用户的拼车通知配置（无则返回默认）。 */
export async function getCarpoolNotification(env: Env, userId: string): Promise<CarpoolNotificationConfig> {
  await ensureCarpoolSchema(env);
  const row = await env.DB.prepare(
    `SELECT enabled, webhook_url, webhook_method, webhook_headers, webhook_payload FROM carpool_notification WHERE user_id = ? LIMIT 1`,
  )
    .bind(userId)
    .first<{ enabled: number; webhook_url: string | null; webhook_method: string | null; webhook_headers: string | null; webhook_payload: string | null }>();
  if (!row) return { ...DEFAULT_NOTIFICATION };
  return {
    enabled: row.enabled === 1,
    webhookUrl: row.webhook_url ?? "",
    webhookMethod: row.webhook_method === "GET" ? "GET" : "POST",
    webhookHeaders: row.webhook_headers ?? "",
    webhookPayload: row.webhook_payload ?? "",
  };
}

/** 覆盖保存用户的拼车通知配置。 */
export async function saveCarpoolNotification(env: Env, userId: string, config: CarpoolNotificationConfig): Promise<void> {
  await ensureCarpoolSchema(env);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO carpool_notification (user_id, enabled, webhook_url, webhook_method, webhook_headers, webhook_payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      userId,
      config.enabled ? 1 : 0,
      config.webhookUrl.trim() || null,
      config.webhookMethod === "GET" ? "GET" : "POST",
      config.webhookHeaders || null,
      config.webhookPayload || null,
      now,
      now,
    )
    .run();
}

/** 拼车通知发送日志（含失败原因）。 */
export interface CarpoolNotificationLog {
  id: string;
  createdAt: string;
  ok: boolean;
  error: string | null;
  context: string | null;
}

/**
 * 构造写入一条通知日志并裁剪到最近 30 条的 D1 语句（2 条 SQL）。
 * 定时提醒可将其放进与 `reminded_for`、游标同批的原子 `DB.batch` 中，避免发送后半提交。
 */
export function buildCarpoolNotificationLogStatements(
  env: Env,
  userId: string,
  ok: boolean,
  error: string | null,
  context: string | null,
  kind: CarpoolNotificationLogKind = "reminder",
  now: Date = new Date(),
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    env.DB.prepare(
      `INSERT INTO carpool_notification_log (id, user_id, created_at, ok, error, context, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      userId,
      now.toISOString(),
      ok ? 1 : 0,
      error ? error.slice(0, 1000) : null,
      context ? context.slice(0, 500) : null,
      kind,
    ),
    // 只保留最近 30 条，避免日志无限增长。
    env.DB.prepare(
      `DELETE FROM carpool_notification_log WHERE user_id = ? AND id NOT IN (
         SELECT id FROM carpool_notification_log WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
       )`,
    ).bind(userId, userId, MAX_LOG_ROWS_PER_USER),
  ];
}

/** 追加一条通知发送日志，并保留每用户最近 30 条。 */
export async function appendCarpoolNotificationLog(
  env: Env,
  userId: string,
  ok: boolean,
  error: string | null,
  context: string | null,
  options: { kind?: CarpoolNotificationLogKind; now?: Date } = {},
): Promise<void> {
  await ensureCarpoolSchema(env);
  const kind = options.kind ?? (context === LEGACY_TEST_CONTEXT ? "test" : "reminder");
  await env.DB.batch(buildCarpoolNotificationLogStatements(env, userId, ok, error, context, kind, options.now ?? new Date()));
}

/** 读取用户最近的通知发送日志。 */
export async function listCarpoolNotificationLog(env: Env, userId: string): Promise<CarpoolNotificationLog[]> {
  await ensureCarpoolSchema(env);
  const rows = await env.DB.prepare(
    `SELECT id, created_at, ok, error, context FROM carpool_notification_log WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
  )
    .bind(userId, MAX_LOG_ROWS_PER_USER)
    .all<{ id: string; created_at: string; ok: number; error: string | null; context: string | null }>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    ok: row.ok === 1,
    error: row.error ?? null,
    context: row.context ?? null,
  }));
}

/**
 * 读取最近一条「定时提醒」日志的失败冷却截止时刻（若最近一次定时提醒成功或已过冷却返回 null）。
 *
 * 严格忽略 `kind = 'test'`（以及旧表 `kind IS NULL` 且 `context = '测试发送'`）的手动测试记录，
 * 避免用户在页面上测试错误 URL 时把定时提醒误锁进 30 分钟冷却，也避免测试成功掩盖定时失败。
 */
export async function getReminderFailureCooldownUntil(
  env: Env,
  userId: string,
  now: Date,
  cooldownMs: number,
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT ok, created_at
     FROM carpool_notification_log
     WHERE user_id = ?
       AND COALESCE(kind, CASE WHEN context = ? THEN 'test' ELSE 'reminder' END) = 'reminder'
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
  )
    .bind(userId, LEGACY_TEST_CONTEXT)
    .first<{ ok: number; created_at: string }>();
  if (!row || row.ok === 1) return null;
  const at = Date.parse(row.created_at);
  if (!Number.isFinite(at)) return null;
  const untilMs = at + cooldownMs;
  return untilMs > now.getTime() ? new Date(untilMs).toISOString() : null;
}

/**
 * 上一次定时提醒发送是否失败且仍在冷却窗内（忽略手动测试推送日志）。
 */
export async function lastNotificationFailedWithin(
  env: Env,
  userId: string,
  now: Date,
  cooldownMs: number,
): Promise<boolean> {
  return (await getReminderFailureCooldownUntil(env, userId, now, cooldownMs)) !== null;
}
