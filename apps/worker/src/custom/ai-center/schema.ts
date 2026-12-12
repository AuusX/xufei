/**
 * AI 中心自定义表的运行时懒建（幂等）。
 *
 * 与拼车自定义表保持一致：不占用上游 D1 迁移编号，按 D1Database 实例用 WeakMap 缓存建表状态，
 * 失败时清除缓存允许后续请求重试；仅保存用户级 AI 元数据，不触碰上游 `subscriptions` 或拼车表。
 * 表定义参考原生派生表声明用户与订阅 `ON DELETE CASCADE` 外键，删除原订阅或注销用户时物理级联清理，
 * 并自动重建早期本地/测试库中尚未带外键约束的同名表。
 */
import type { Env } from "../../types";

function stateTableSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
}

function platformTableSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY (user_id, id)
  )`;
}

function linkTableSql(tableName: string, platformTableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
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
    FOREIGN KEY (user_id, platform_id) REFERENCES ${platformTableName}(user_id, id) ON DELETE CASCADE
  )`;
}

const TABLE_STATEMENTS: readonly string[] = [
  stateTableSql("ai_center_state"),
  platformTableSql("ai_center_platform"),
  linkTableSql("ai_center_link", "ai_center_platform"),
];

const INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_ai_center_platform_user_order ON ai_center_platform (user_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_link_user_order ON ai_center_link (user_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_ai_center_link_subscription ON ai_center_link (subscription_id)`,
];

const REBUILD_STATEMENTS: readonly string[] = [
  `DROP TABLE IF EXISTS ai_center_link__new`,
  `DROP TABLE IF EXISTS ai_center_platform__new`,
  `DROP TABLE IF EXISTS ai_center_state__new`,
  stateTableSql("ai_center_state__new"),
  platformTableSql("ai_center_platform__new"),
  linkTableSql("ai_center_link__new", "ai_center_platform__new"),
  `INSERT INTO ai_center_state__new (user_id, revision, created_at, updated_at)
   SELECT s.user_id, s.revision, s.created_at, s.updated_at
   FROM ai_center_state s
   JOIN users u ON u.id = s.user_id`,
  `INSERT INTO ai_center_platform__new (user_id, id, name, pinned, sort_order)
   SELECT p.user_id, p.id, p.name, p.pinned, p.sort_order
   FROM ai_center_platform p
   JOIN users u ON u.id = p.user_id`,
  `INSERT INTO ai_center_link__new (
     user_id, subscription_id, platform_id, alias, email, card_name, card_last4,
     plan, login_method, usage, account_status, sort_order
   )
   SELECT
     l.user_id, l.subscription_id, l.platform_id, l.alias, l.email, l.card_name, l.card_last4,
     l.plan, l.login_method, l.usage, l.account_status, l.sort_order
   FROM ai_center_link l
   JOIN users u ON u.id = l.user_id
   JOIN subscriptions s ON s.id = l.subscription_id AND s.user_id = l.user_id
   JOIN ai_center_platform__new p ON p.user_id = l.user_id AND p.id = l.platform_id`,
  `DROP TABLE ai_center_link`,
  `DROP TABLE ai_center_platform`,
  `DROP TABLE ai_center_state`,
  `ALTER TABLE ai_center_state__new RENAME TO ai_center_state`,
  `ALTER TABLE ai_center_platform__new RENAME TO ai_center_platform`,
  `ALTER TABLE ai_center_link__new RENAME TO ai_center_link`,
  ...INDEX_STATEMENTS,
];

const USERS_CASCADE_RE = /REFERENCES\s+["'`]?users["'`]?\s*\(\s*id\s*\)\s*ON\s+DELETE\s+CASCADE/i;
const SUBSCRIPTIONS_CASCADE_RE = /REFERENCES\s+["'`]?subscriptions["'`]?\s*\(\s*id\s*\)\s*ON\s+DELETE\s+CASCADE/i;
const PLATFORM_CASCADE_RE =
  /REFERENCES\s+["'`]?ai_center_platform["'`]?\s*\(\s*user_id\s*,\s*id\s*\)\s*ON\s+DELETE\s+CASCADE/i;

function hasRequiredForeignKeys(tableSqlByName: Map<string, string>): boolean {
  const stateSql = tableSqlByName.get("ai_center_state") ?? "";
  const platformSql = tableSqlByName.get("ai_center_platform") ?? "";
  const linkSql = tableSqlByName.get("ai_center_link") ?? "";
  return (
    USERS_CASCADE_RE.test(stateSql)
    && USERS_CASCADE_RE.test(platformSql)
    && USERS_CASCADE_RE.test(linkSql)
    && SUBSCRIPTIONS_CASCADE_RE.test(linkSql)
    && PLATFORM_CASCADE_RE.test(linkSql)
  );
}

const schemaReadyByDb = new WeakMap<D1Database, Promise<void>>();

/** 幂等懒建 AI 中心表与索引；若检测到早期测试库缺失 CASCADE 外键则原子重建。单实例稳态命中缓存 0 SQL。 */
export function ensureAiCenterSchema(env: Env): Promise<void> {
  const db = env.DB;
  let ready = schemaReadyByDb.get(db);
  if (!ready) {
    ready = (async () => {
      await db.batch([...TABLE_STATEMENTS, ...INDEX_STATEMENTS].map((sql) => db.prepare(sql)));
      const schemaRows = await db
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'table' AND name IN ('ai_center_state', 'ai_center_platform', 'ai_center_link')`,
        )
        .all<{ name: string; sql: string | null }>();
      const tableSqlByName = new Map<string, string>();
      for (const row of schemaRows.results ?? []) {
        tableSqlByName.set(row.name, row.sql ?? "");
      }
      if (!hasRequiredForeignKeys(tableSqlByName)) {
        await db.batch(REBUILD_STATEMENTS.map((sql) => db.prepare(sql)));
      }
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
