/**
 * 本地合成数据演练 0040 -> 0048 迁移与回退的 SQLite / D1 测试助手。
 *
 * 与真实 Cloudflare D1 的差异及影响说明：
 * 1. 执行引擎与事务边界：本地使用 Node 内置 `node:sqlite` (`DatabaseSync`) 并在测试中显式用
 *    `BEGIN`/`COMMIT` 包裹单个迁移文件；真实 D1 由托管迁移引擎按文件顺序执行，不支持在 SQL 内手写事务控制，
 *    且对 `PRAGMA foreign_keys` 的切换语义由平台接管（本助手与上游 `cloudflare-version-upgrade.test.ts`
 *    一致，执行前剥离迁移 SQL 中的 `PRAGMA foreign_keys = OFF/ON;` 行）。
 * 2. 并发与停写窗口：本地单进程 SQLite 不存在远端 HTTP/RPC 延迟、7429 超时、多 isolate 并发写入，
 *    也无法复现生产 Cron/Queue 投递竞争；真实生产对排他迁移（0041/0044/0045/0046）必须经由
 *    `scripts/cloudflare-deploy.ts` 进入维护模式并解绑 Cron/Queue 等待 15 分钟停写窗口。
 * 3. 参数与资源限额：本助手复用 `TransactionalD1Database` 施加 D1 的 100 绑定参数上限，
 *    但本地 SQLite 不会施加真实 D1/Workers 的 100KB 单 SQL 长度、1MB 行体积、subrequest 与 CPU 时间上限。
 * 4. 回退机制：本地演练用 SQLite 文件副本模拟升级前快照恢复；真实生产回退依赖 D1 Time Travel bookmark、
 *    完整 SQL 逻辑备份以及 `pnpm cloudflare:deploy:recover`（先恢复 D1 再回滚 Worker 版本）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { TransactionalD1Database } from "../../subscription-d1-test-support";
import type { Env } from "../../types";
import type {
  D1Client,
  D1QueryResult,
  D1RowParser,
  D1Statement,
  D1Value,
} from "../../../../../scripts/cloudflare-d1-client";

const currentDir = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = resolve(currentDir, "../../../migrations");

export const OWNER_USER_ID = "usr_carpool_mig_owner";
export const PEER_USER_ID = "usr_carpool_mig_peer";
export const SUB_GPT_ID = "sub_carpool_mig_gpt";
export const SUB_SPOTIFY_ID = "sub_carpool_mig_spotify";
export const SUB_PAUSED_ID = "sub_carpool_mig_paused";
export const SUB_PEER_ID = "sub_carpool_mig_peer";
export const PLAN_OWNER_ID = "plan_carpool_mig_team";
export const PLAN_PEER_ID = "plan_carpool_mig_peer";
export const MEMBER_ALICE_ID = "mem_carpool_mig_alice";
export const MEMBER_BOB_ID = "mem_carpool_mig_bob";
export const MEMBER_CAROL_ID = "mem_carpool_mig_carol";
export const MEMBER_PEER_ID = "mem_carpool_mig_peer";
export const NOTIFY_LONG_JOB_ID = "job_carpool_mig_long";
export const NOTIFY_SKIPPED_JOB_ID = "job_carpool_mig_skipped";
export const FIXTURE_TIMESTAMP = "2026-08-15T01:00:00.000Z";
export const BACKFILL_NOW = (): Date => new Date("2026-08-21T02:00:00.000Z");

export const CARPOOL_TABLES = [
  "carpool_member_meta",
  "carpool_subscription_meta",
  "carpool_plan",
  "carpool_plan_subscription",
  "carpool_notification",
  "carpool_notification_log",
] as const;

export type CarpoolTablesSnapshot = Record<(typeof CARPOOL_TABLES)[number], Array<Record<string, unknown>>>;

/** 将 Node SQLite 包装为上游 `scripts/backfill-cloudflare-subscription-derived-state.ts` 所需的 `D1Client`。 */
export class SqliteD1OperationsClient implements D1Client {
  constructor(readonly db: DatabaseSync) {}

  async query<T>(sql: string, params: readonly D1Value[], parseRow: D1RowParser<T>): Promise<T[]> {
    return this.db.prepare(sql).all(...([...params] as SQLInputValue[])).map(parseRow);
  }

  async batch(statements: readonly D1Statement[]): Promise<D1QueryResult[]> {
    if (statements.length === 0) return [];
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement): D1QueryResult => {
        this.db.prepare(statement.sql).run(...([...(statement.params ?? [])] as SQLInputValue[]));
        return { success: true, results: [] };
      });
      this.db.exec("COMMIT");
      return results;
    } catch (error: unknown) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function createWorkerEnv(db: DatabaseSync): Env {
  const database = new TransactionalD1Database(db);
  return {
    DB: database as unknown as D1Database,
    ASSETS: {} as Fetcher,
    ASSETS_BUCKET: {} as R2Bucket,
  };
}

export function listMigrationNames(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .sort();
}

function readMigrationSql(name: string): string {
  return readFileSync(resolve(MIGRATIONS_DIR, name), "utf8")
    .replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*(?:OFF|ON)\s*;\s*$/gim, "");
}

export function createEmptyD1Database(filename = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
  `);
  return db;
}

export function applyMigration(db: DatabaseSync, name: string): void {
  db.exec("BEGIN");
  try {
    db.exec(readMigrationSql(name));
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
    db.exec("COMMIT");
  } catch (error: unknown) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function applyPendingMigrations(db: DatabaseSync, upToPrefix?: string): string[] {
  const applied = new Set(
    db.prepare("SELECT name FROM d1_migrations").all().map((row) => String(row["name"])),
  );
  const newlyApplied: string[] = [];
  for (const name of listMigrationNames()) {
    if (upToPrefix && name > upToPrefix) break;
    if (applied.has(name)) continue;
    applyMigration(db, name);
    newlyApplied.push(name);
  }
  return newlyApplied;
}

export function plainRows(rows: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((row) => ({ ...row }));
}

export function snapshotCarpoolTables(db: DatabaseSync): CarpoolTablesSnapshot {
  return {
    carpool_member_meta: plainRows(
      db.prepare("SELECT * FROM carpool_member_meta ORDER BY user_id, subscription_id, member_id").all(),
    ),
    carpool_subscription_meta: plainRows(
      db.prepare("SELECT * FROM carpool_subscription_meta ORDER BY user_id, subscription_id").all(),
    ),
    carpool_plan: plainRows(db.prepare("SELECT * FROM carpool_plan ORDER BY id").all()),
    carpool_plan_subscription: plainRows(
      db.prepare("SELECT * FROM carpool_plan_subscription ORDER BY plan_id, subscription_id").all(),
    ),
    carpool_notification: plainRows(db.prepare("SELECT * FROM carpool_notification ORDER BY user_id").all()),
    carpool_notification_log: plainRows(db.prepare("SELECT * FROM carpool_notification_log ORDER BY id").all()),
  };
}

export function readIntegrityErrors(db: DatabaseSync): { integrity: string[]; foreignKeys: unknown[] } {
  const integrity = db
    .prepare("PRAGMA integrity_check")
    .all()
    .map((row) => String(row["integrity_check"]))
    .filter((value) => value !== "ok");
  const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
  return { integrity, foreignKeys };
}

/** 创建旧版六张拼车表（与 0040 线上一致的完整结构）并写入覆盖关键字段的合成数据。 */
export function seedLegacySixCarpoolTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS carpool_member_meta (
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
    );
    CREATE TABLE IF NOT EXISTS carpool_subscription_meta (
      user_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      account TEXT,
      card_last4 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, subscription_id)
    );
    CREATE TABLE IF NOT EXISTS carpool_plan (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS carpool_plan_subscription (
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (plan_id, subscription_id)
    );
    CREATE TABLE IF NOT EXISTS carpool_notification (
      user_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      webhook_url TEXT,
      webhook_method TEXT,
      webhook_headers TEXT,
      webhook_payload TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id)
    );
    CREATE TABLE IF NOT EXISTS carpool_notification_log (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT,
      context TEXT
    );
  `);

  db.prepare(
    `INSERT INTO carpool_plan (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(PLAN_OWNER_ID, OWNER_USER_ID, "合成 TEAM 计划", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
  db.prepare(
    `INSERT INTO carpool_plan (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(PLAN_PEER_ID, PEER_USER_ID, "隔离对照计划", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  const insertPlanSub = db.prepare(
    `INSERT INTO carpool_plan_subscription (user_id, plan_id, subscription_id, created_at) VALUES (?, ?, ?, ?)`,
  );
  insertPlanSub.run(OWNER_USER_ID, PLAN_OWNER_ID, SUB_GPT_ID, FIXTURE_TIMESTAMP);
  insertPlanSub.run(OWNER_USER_ID, PLAN_OWNER_ID, SUB_SPOTIFY_ID, FIXTURE_TIMESTAMP);
  insertPlanSub.run(PEER_USER_ID, PLAN_PEER_ID, SUB_PEER_ID, FIXTURE_TIMESTAMP);

  const insertSubMeta = db.prepare(
    `INSERT INTO carpool_subscription_meta (user_id, subscription_id, account, card_last4, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertSubMeta.run(OWNER_USER_ID, SUB_GPT_ID, "synth-team@example.invalid", "4242", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
  insertSubMeta.run(PEER_USER_ID, SUB_PEER_ID, "peer-car@example.invalid", "9999", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  const insertMemberMeta = db.prepare(
    `INSERT INTO carpool_member_meta (
       user_id, subscription_id, member_id, join_date, expiry_date, status, billing_cycle, custom_days,
       auto_calc_expiry, reminder_days, wechat, email, amount_cny, reminded_for, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertMemberMeta.run(
    OWNER_USER_ID, SUB_GPT_ID, MEMBER_ALICE_ID, "2026-07-05", "2026-08-05", "active", "monthly", null,
    0, 5, "wx_alice_synth", "alice@example.invalid", 145.5, "2026-08-05", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertMemberMeta.run(
    OWNER_USER_ID, SUB_GPT_ID, MEMBER_BOB_ID, "2026-06-15", null, "paused", "quarterly", null,
    1, 7, "wx_bob_synth", "bob@example.invalid", 420, null, FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertMemberMeta.run(
    OWNER_USER_ID, SUB_SPOTIFY_ID, MEMBER_CAROL_ID, "2026-07-01", "2026-09-15", "active", "custom", 45,
    0, 3, "wx_carol_synth", "carol@example.invalid", 30, null, FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertMemberMeta.run(
    PEER_USER_ID, SUB_PEER_ID, MEMBER_PEER_ID, "2026-07-10", "2026-08-10", "active", "monthly", null,
    0, 3, "wx_peer_synth", "peer@example.invalid", 50, "2026-08-10", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );

  const insertNotify = db.prepare(
    `INSERT INTO carpool_notification (
       user_id, enabled, webhook_url, webhook_method, webhook_headers, webhook_payload, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertNotify.run(
    OWNER_USER_ID, 1, "https://mock-carpool.example.invalid/hook", "POST",
    '{"X-Synth":"1"}', '{"text":"{{content}}"}', FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertNotify.run(
    PEER_USER_ID, 0, null, "POST", null, null, FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );

  const insertLog = db.prepare(
    `INSERT INTO carpool_notification_log (id, user_id, created_at, ok, error, context) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertLog.run("log_owner_1", OWNER_USER_ID, "2026-08-14T01:00:00.000Z", 1, null, "Alice 到期提醒");
  insertLog.run("log_owner_2", OWNER_USER_ID, "2026-08-15T01:00:00.000Z", 0, "HTTP 503 synthetic", "重发窗口");
  insertLog.run("log_peer_1", PEER_USER_ID, "2026-08-15T01:00:00.000Z", 1, null, "Peer 测试");
}

/** 构造已迁移到 0040 的本地合成旧库：含历史通知长正文、家庭共享、云备份目标与全部六张旧拼车表。 */
export function seedLegacy0040Database(db: DatabaseSync): { longMessageBody: string } {
  applyPendingMigrations(db, "0040_z");

  const insertUser = db.prepare(
    `INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertUser.run(OWNER_USER_ID, "owner@example.invalid", "Synth Owner", "admin", "pbkdf2:fixture", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
  insertUser.run(PEER_USER_ID, "peer@example.invalid", "Synth Peer", "user", "pbkdf2:fixture", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  const ownerSettings = {
    ...createDefaultAppSettings({ timezone: "Asia/Shanghai" }),
    localePreference: "zh-CN",
    notificationTimeLocal: "09:00",
  };
  const peerSettings = {
    ...createDefaultAppSettings({ timezone: "UTC" }),
    localePreference: "en-US",
    notificationTimeLocal: "08:00",
  };
  const insertSettings = db.prepare(
    `INSERT INTO settings (user_id, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  );
  insertSettings.run(OWNER_USER_ID, JSON.stringify(ownerSettings), FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
  insertSettings.run(PEER_USER_ID, JSON.stringify(peerSettings), FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  db.prepare(
    `INSERT INTO auth_security_settings (key, turnstile_enabled, turnstile_site_key, turnstile_secret, created_at, updated_at)
     VALUES ('global', 0, '', '', ?, ?)`,
  ).run(FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  db.prepare(
    `INSERT INTO public_status_pages (id, user_id, token, show_prices, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
  ).run("pub_owner_1", OWNER_USER_ID, "p".repeat(43), FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  const insertBackup = db.prepare(
    `INSERT INTO cloud_backup_targets (user_id, provider, config_json, credential_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertBackup.run(OWNER_USER_ID, "s3", '{"s3":{"bucket":"synth-bucket"}}', '{"s3SecretAccessKey":"synth"}', FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
  insertBackup.run(OWNER_USER_ID, "webdav", '{"webdav":{"url":"https://dav.example.invalid"}}', '{"webdavPassword":"synth"}', FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);

  const gptCostSharing = {
    enabled: true,
    splitMode: "custom",
    members: [
      { id: MEMBER_ALICE_ID, name: "Alice", note: "老车友", joinedDate: "2026-07-05", currency: "CNY", customAmount: "20" },
      { id: MEMBER_BOB_ID, name: "Bob", note: "季付车友", joinedDate: "2026-06-15", customAmount: "19.5" },
    ],
    collectionReminder: { enabled: true, reminderDays: 3 },
  };
  const spotifyCostSharing = {
    enabled: true,
    splitMode: "equal",
    members: [{ id: MEMBER_CAROL_ID, name: "Carol", joinedDate: "2026-07-01" }],
  };
  const peerCostSharing = {
    enabled: true,
    splitMode: "equal",
    members: [{ id: MEMBER_PEER_ID, name: "PeerMember" }],
  };

  const insertSub = db.prepare(`
    INSERT INTO subscriptions (
      id, user_id, name, logo, price, currency, billing_cycle, custom_days, custom_cycle_unit,
      one_time_term_count, one_time_term_unit, category, status, pinned, public_hidden, payment_method,
      start_date, next_billing_date, auto_renew, auto_calculate_next_billing_date, trial_end_date,
      website, notes, tags_json, reminder_days, repeat_reminder_enabled, repeat_reminder_interval,
      repeat_reminder_window, cost_sharing_json, cost_sharing_collection_reminder_enabled,
      cost_sharing_next_collection_reminder_date, extra_json, created_at, updated_at
    ) VALUES (${Array.from({ length: 34 }, () => "?").join(", ")})
  `);

  insertSub.run(
    SUB_GPT_ID, OWNER_USER_ID, "Synth GPT Team", null, "60", "USD", "monthly", null, null,
    null, null, "ai", "active", 1, 0, "Visa 4242", "2026-01-15", "2026-09-15", 1, 1, null,
    "https://chat.example.invalid", "家庭共享+拼车合成测试", JSON.stringify(["AI", "拼车"]), 3, 0, "1h", "72h",
    JSON.stringify(gptCostSharing), 1, "2026-09-05", "{}", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertSub.run(
    SUB_SPOTIFY_ID, OWNER_USER_ID, "Synth Spotify Family", null, "30", "CNY", "monthly", null, null,
    null, null, "entertainment", "active", 0, 0, null, "2026-02-01", "2026-09-01", 0, 1, null,
    null, null, JSON.stringify(["Music"]), 3, 0, "1h", "72h",
    JSON.stringify(spotifyCostSharing), 0, null, "{}", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertSub.run(
    SUB_PAUSED_ID, OWNER_USER_ID, "Synth Paused Plan", null, "12", "USD", "monthly", null, null,
    null, null, "tools", "paused", 0, 0, null, "2026-03-01", "2026-08-22", 1, 1, null,
    null, null, "[]", 3, 1, "1h", "72h",
    "{}", 0, null, "{}", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertSub.run(
    SUB_PEER_ID, PEER_USER_ID, "Peer Private Car", null, "15", "USD", "monthly", null, null,
    null, null, "tools", "active", 0, 0, null, "2026-04-01", "2026-09-01", 0, 1, null,
    null, null, "[]", 3, 0, "1h", "72h",
    JSON.stringify(peerCostSharing), 0, null, "{}", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );

  // 故意写入旧 v2 marker 与陈旧派生行，验证升级后 v5 回填会完整收敛。
  db.prepare(`INSERT INTO subscription_derived_backfills (name, completed_at) VALUES ('subscription-derived-state-v2', ?)`)
    .run(FIXTURE_TIMESTAMP);
  db.prepare(`INSERT OR REPLACE INTO subscription_repeat_schedule (user_id, subscription_id, next_due_at_utc) VALUES (?, ?, ?)`)
    .run(OWNER_USER_ID, SUB_PAUSED_ID, "2026-08-22T01:00:00Z");

  // 历史通知长正文（>8192 字符）+ 旧数字 price，覆盖 0041 的分段拆分与六位小数归一化。
  const longMessageBody = `历史通知长正文-${"续费明细段落。".repeat(1600)}`;
  const legacyNotificationResult = {
    sentChannels: ["webhook"],
    message: {
      title: "到期提醒",
      body: longMessageBody,
      items: [
        { name: "Synth GPT Team", price: 60, currency: "USD" },
        { name: "Synth Spotify Family", price: 29.9, currency: "CNY" },
      ],
    },
  };
  const insertJob = db.prepare(`
    INSERT INTO notification_jobs (
      id, user_id, scheduled_local_date, scheduled_local_time, time_zone, scheduled_instant_utc,
      status, attempts, last_error, result_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertJob.run(
    NOTIFY_LONG_JOB_ID, OWNER_USER_ID, "2026-08-14", "09:00", "Asia/Shanghai", "2026-08-14T01:00:00Z",
    "sent", 1, null, JSON.stringify(legacyNotificationResult), FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );
  insertJob.run(
    NOTIFY_SKIPPED_JOB_ID, OWNER_USER_ID, "2026-08-15", "09:00", "Asia/Shanghai", "2026-08-15T01:00:00Z",
    "skipped", 1, null, JSON.stringify({ skipped: true }), FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP,
  );

  seedLegacySixCarpoolTables(db);
  return { longMessageBody };
}
