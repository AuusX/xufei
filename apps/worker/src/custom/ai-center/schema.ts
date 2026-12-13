/**
 * AI 中心自定义表的运行时懒建（幂等）。
 *
 * 与拼车自定义表保持一致：不占用上游 D1 迁移编号，按 D1Database 实例用 WeakMap 缓存建表状态，
 * 失败时清除缓存允许后续请求重试；仅保存用户级 AI 元数据，不触碰上游 `subscriptions` 或拼车表。
 * 表定义仅使用固定幂等 `CREATE TABLE/INDEX IF NOT EXISTS`，参考原生派生表声明用户、订阅与平台
 * `ON DELETE CASCADE` 外键，删除原订阅或注销用户时物理级联清理，绝不在请求路径中执行删表或重建。
 * `ai_center_plan_price` 仅独立关联 `users(id) ON DELETE CASCADE`，不挂 `ai_center_platform` 外键，
 * 以避免旧客户端 PUT 先删全部平台再插时误级联清空标价；已删平台的标价在同一 batch 内显式清理。
 */
import type { Env } from "../../types";

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ai_center_state (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ai_center_platform (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS ai_center_link (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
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
    PRIMARY KEY (user_id, subscription_id),
    FOREIGN KEY (user_id, platform_id) REFERENCES ai_center_platform(user_id, id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS ai_center_plan_price (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    platform_id TEXT NOT NULL,
    plan_key TEXT NOT NULL,
    plan TEXT NOT NULL,
    usd_cents INTEGER NOT NULL CHECK (usd_cents >= 0 AND usd_cents <= 99999999),
    sort_order INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, platform_id, plan_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_platform_user_order ON ai_center_platform (user_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_link_user_order ON ai_center_link (user_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_link_subscription ON ai_center_link (subscription_id)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_plan_price_user_order ON ai_center_plan_price (user_id, sort_order, platform_id, plan_key)`,
];

const schemaReadyByDb = new WeakMap<D1Database, Promise<void>>();

/** 幂等懒建 AI 中心表与索引（纯增量 DDL，不执行 DROP/ALTER）；单实例稳态命中缓存 0 SQL，失败可重试。 */
export function ensureAiCenterSchema(env: Env): Promise<void> {
  const db = env.DB;
  let ready = schemaReadyByDb.get(db);
  if (!ready) {
    ready = (async () => {
      await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    })()
      .then(() => undefined)
      .catch((error) => {
        schemaReadyByDb.delete(db);
        throw error;
      });
    schemaReadyByDb.set(db, ready);
  }
  return ready;
}
