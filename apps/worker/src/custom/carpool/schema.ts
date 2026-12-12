/**
 * 拼车自定义表的运行时建表 / 补列（懒执行）。
 *
 * 所有自定义表都用 `CREATE TABLE IF NOT EXISTS` 懒建；旧版表缺列时用 PRAGMA + ALTER 幂等补列，
 * 不占用上游 D1 迁移编号。缓存按 D1Database 实例隔离（WeakMap），避免多库单测串台，并为 Cron
 * 提供共享 `CronBudget` 的低开销 schema 探测路径。
 */
import { CRON_SQL_LIMIT, type CronBudget } from "../../cron-budget";
import type { Env } from "../../types";

interface TableDefinition {
  name: string;
  sql: string;
}

interface IndexDefinition {
  name: string;
  sql: string;
}

const TABLE_DEFINITIONS: readonly TableDefinition[] = [
  {
    name: "carpool_member_meta",
    sql: `CREATE TABLE IF NOT EXISTS carpool_member_meta (
      user_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      join_date TEXT,
      expiry_date TEXT,
      status TEXT,
      billing_cycle TEXT,
      custom_days INTEGER,
      auto_calc_expiry INTEGER,
      reminder_days INTEGER,
      wechat TEXT,
      email TEXT,
      amount_cny REAL,
      reminded_for TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, subscription_id, member_id)
    )`,
  },
  {
    name: "carpool_subscription_meta",
    sql: `CREATE TABLE IF NOT EXISTS carpool_subscription_meta (
      user_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      account TEXT,
      card_last4 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, subscription_id)
    )`,
  },
  {
    name: "carpool_plan",
    sql: `CREATE TABLE IF NOT EXISTS carpool_plan (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  },
  {
    name: "carpool_plan_subscription",
    sql: `CREATE TABLE IF NOT EXISTS carpool_plan_subscription (
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (plan_id, subscription_id)
    )`,
  },
  {
    name: "carpool_notification",
    sql: `CREATE TABLE IF NOT EXISTS carpool_notification (
      user_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      webhook_url TEXT,
      webhook_method TEXT,
      webhook_headers TEXT,
      webhook_payload TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id)
    )`,
  },
  {
    name: "carpool_notification_log",
    sql: `CREATE TABLE IF NOT EXISTS carpool_notification_log (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT,
      context TEXT,
      kind TEXT
    )`,
  },
  {
    name: "carpool_reminder_progress",
    sql: `CREATE TABLE IF NOT EXISTS carpool_reminder_progress (
      user_id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'idle',
      local_date TEXT NOT NULL DEFAULT '',
      time_zone TEXT NOT NULL DEFAULT 'UTC',
      cursor_sub_id TEXT NOT NULL DEFAULT '',
      cursor_member_id TEXT NOT NULL DEFAULT '',
      claim_token TEXT,
      claim_until_utc TEXT,
      served_at_utc TEXT NOT NULL DEFAULT '',
      cooldown_until_utc TEXT,
      next_check_at_utc TEXT,
      window_end_utc TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
  },
];

// 所有查询都先按 user_id 过滤，但部分表的主键不以 user_id 开头，会退化成全表扫描；这些索引把它们变回点查或有序轮转。
const INDEX_DEFINITIONS: readonly IndexDefinition[] = [
  { name: "idx_carpool_plan_user", sql: `CREATE INDEX IF NOT EXISTS idx_carpool_plan_user ON carpool_plan (user_id)` },
  { name: "idx_carpool_plan_sub_user", sql: `CREATE INDEX IF NOT EXISTS idx_carpool_plan_sub_user ON carpool_plan_subscription (user_id, plan_id)` },
  { name: "idx_carpool_notification_log_user", sql: `CREATE INDEX IF NOT EXISTS idx_carpool_notification_log_user ON carpool_notification_log (user_id, created_at)` },
  { name: "idx_carpool_reminder_progress_schedule", sql: `CREATE INDEX IF NOT EXISTS idx_carpool_reminder_progress_schedule ON carpool_reminder_progress (served_at_utc, user_id)` },
];

// 旧版 carpool_member_meta 只有 join_date/expiry_date；这些列在已存在的表上用 ALTER 幂等补齐。
const MEMBER_META_ADDED_COLUMNS: ReadonlyArray<readonly [name: string, def: string]> = [
  ["status", "TEXT"],
  ["billing_cycle", "TEXT"],
  ["custom_days", "INTEGER"],
  ["auto_calc_expiry", "INTEGER"],
  ["reminder_days", "INTEGER"],
  ["wechat", "TEXT"],
  ["email", "TEXT"],
  ["amount_cny", "REAL"],
  ["reminded_for", "TEXT"],
];

const SUBSCRIPTION_META_ADDED_COLUMNS: ReadonlyArray<readonly [name: string, def: string]> = [["card_last4", "TEXT"]];
const NOTIFICATION_LOG_ADDED_COLUMNS: ReadonlyArray<readonly [name: string, def: string]> = [["kind", "TEXT"]];

const ADDED_COLUMNS_BY_TABLE: ReadonlyArray<readonly [table: string, columns: ReadonlyArray<readonly [name: string, def: string]>]> = [
  ["carpool_member_meta", MEMBER_META_ADDED_COLUMNS],
  ["carpool_subscription_meta", SUBSCRIPTION_META_ADDED_COLUMNS],
  ["carpool_notification_log", NOTIFICATION_LOG_ADDED_COLUMNS],
];

const TABLE_NAMES_SQL_LIST = TABLE_DEFINITIONS.map((item) => `'${item.name}'`).join(", ");
const INDEX_NAMES_SQL_LIST = INDEX_DEFINITIONS.map((item) => `'${item.name}'`).join(", ");

function isDuplicateColumnError(error: unknown): boolean {
  return /duplicate column/i.test(error instanceof Error ? error.message : String(error));
}

function tableSqlHasColumn(tableSql: string, columnName: string): boolean {
  return new RegExp(`[(,\\s][\`"\\[]?${columnName}[\`"\\]]?\\s`, "i").test(tableSql);
}

/** 幂等补列：只对表上缺失的列执行 ALTER ADD COLUMN。 */
async function migrateColumns(
  env: Env,
  table: string,
  columns: ReadonlyArray<readonly [name: string, def: string]>,
): Promise<void> {
  const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  const existing = new Set((info.results ?? []).map((row) => row.name));
  for (const [name, def] of columns) {
    if (existing.has(name)) continue;
    try {
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`).run();
    } catch (error) {
      // 两个 isolate 可能同时 PRAGMA 到「缺列」再各自 ALTER；后到的那个报 duplicate column，视为已补齐。
      if (!isDuplicateColumnError(error)) throw error;
    }
  }
}

const schemaReadyByDb = new WeakMap<D1Database, Promise<void>>();
const cronSchemaVerifiedByDb = new WeakSet<D1Database>();

/** 懒建自定义表并补齐旧表缺列；失败时清空缓存以便下次请求重试。 */
export function ensureCarpoolSchema(env: Env): Promise<void> {
  const db = env.DB;
  let ready = schemaReadyByDb.get(db);
  if (!ready) {
    ready = (async () => {
      await db.batch(TABLE_DEFINITIONS.map((item) => db.prepare(item.sql)));
      for (const [table, columns] of ADDED_COLUMNS_BY_TABLE) {
        await migrateColumns(env, table, columns);
      }
      await db.batch(INDEX_DEFINITIONS.map((item) => db.prepare(item.sql)));
      cronSchemaVerifiedByDb.add(db);
    })()
      .then(() => undefined)
      .catch((error) => {
        schemaReadyByDb.delete(db);
        cronSchemaVerifiedByDb.delete(db);
        throw error;
      });
    schemaReadyByDb.set(db, ready);
  }
  return ready;
}

export type CarpoolCronSchemaStatus = "uninitialized" | "ready" | "deferred";

/**
 * Cron 专用的低开销 schema 探测与增量补齐（受同一 `CronBudget` 约束）：
 * - 全新库尚未启用拼车（0 张自定义表）时返回 `uninitialized`，不执行任何 DDL 写库。
 * - 旧版 6 表库升级后首次触发时，仅补齐缺失表/列/索引，保留旧表原有行和字段。
 * - 稳态检查命中缓存 0 SQL，冷启动 1 SQL。
 */
export async function ensureCarpoolCronSchema(
  rawDb: D1Database,
  boundedEnv: Env,
  budget: CronBudget,
): Promise<CarpoolCronSchemaStatus> {
  if (cronSchemaVerifiedByDb.has(rawDb)) return "ready";
  if (CRON_SQL_LIMIT - budget.used.sql < 1) return "deferred";

  const rows = await boundedEnv.DB.prepare(
    `SELECT type, name, sql FROM sqlite_master
     WHERE (type = 'table' AND name IN (${TABLE_NAMES_SQL_LIST}))
        OR (type = 'index' AND name IN (${INDEX_NAMES_SQL_LIST}))`,
  ).all<{ type: string; name: string; sql: string | null }>();

  const existingTables = new Map<string, string>();
  const existingIndexes = new Set<string>();
  for (const row of rows.results ?? []) {
    if (row.type === "table") existingTables.set(row.name, row.sql ?? "");
    else if (row.type === "index") existingIndexes.add(row.name);
  }

  if (existingTables.size === 0) return "uninitialized";

  const missingTables = TABLE_DEFINITIONS.filter((item) => !existingTables.has(item.name));
  const missingColumns: Array<{ table: string; name: string; def: string }> = [];
  for (const [table, columns] of ADDED_COLUMNS_BY_TABLE) {
    const tableSql = existingTables.get(table);
    if (!tableSql) continue;
    for (const [name, def] of columns) {
      if (!tableSqlHasColumn(tableSql, name)) missingColumns.push({ table, name, def });
    }
  }
  const missingIndexes = INDEX_DEFINITIONS.filter((item) => !existingIndexes.has(item.name));

  const neededSql = missingTables.length + missingColumns.length + missingIndexes.length;
  if (neededSql === 0) {
    cronSchemaVerifiedByDb.add(rawDb);
    return "ready";
  }
  if (CRON_SQL_LIMIT - budget.used.sql < neededSql) return "deferred";

  if (missingTables.length > 0) {
    await boundedEnv.DB.batch(missingTables.map((item) => boundedEnv.DB.prepare(item.sql)));
  }
  for (const column of missingColumns) {
    try {
      await boundedEnv.DB.prepare(`ALTER TABLE ${column.table} ADD COLUMN ${column.name} ${column.def}`).run();
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
    }
  }
  if (missingIndexes.length > 0) {
    await boundedEnv.DB.batch(missingIndexes.map((item) => boundedEnv.DB.prepare(item.sql)));
  }

  cronSchemaVerifiedByDb.add(rawDb);
  return "ready";
}
