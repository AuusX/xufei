/**
 * AI 中心自定义表的运行时懒建（幂等）。
 *
 * 与拼车自定义表保持一致：不占用上游 D1 迁移编号，按 D1Database 实例用 WeakMap 缓存建表状态，
 * 失败时清除缓存允许后续请求重试；仅保存用户级 AI 元数据，不触碰上游 `subscriptions` 或拼车表。
 */
import type { Env } from "../../types";

const TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ai_center_state (
    user_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ai_center_platform (
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_center_link (
    user_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    platform_id TEXT NOT NULL,
    alias TEXT,
    email TEXT,
    card_name TEXT,
    card_last4 TEXT,
    plan TEXT,
    login_method TEXT,
    usage TEXT,
    account_status TEXT,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (user_id, subscription_id)
  )`,
];

const INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_ai_center_platform_user_order ON ai_center_platform (user_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_link_user_order ON ai_center_link (user_id, sort_order)`,
];

const schemaReadyByDb = new WeakMap<D1Database, Promise<void>>();

/** 幂等懒建 AI 中心表与索引；单实例稳态命中缓存 0 SQL。 */
export function ensureAiCenterSchema(env: Env): Promise<void> {
  const db = env.DB;
  let ready = schemaReadyByDb.get(db);
  if (!ready) {
    ready = db
      .batch([...TABLE_STATEMENTS, ...INDEX_STATEMENTS].map((sql) => db.prepare(sql)))
      .then(() => undefined)
      .catch((error) => {
        schemaReadyByDb.delete(db);
        throw error;
      });
    schemaReadyByDb.set(db, ready);
  }
  return ready;
}
