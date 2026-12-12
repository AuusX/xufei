/**
 * 本地合成数据 0040 -> 0048 迁移、幂等重跑、回退恢复与空库迁移演练。
 *
 * 仅使用内存或临时目录中的 Node SQLite (`DatabaseSync`) 与合成数据，不访问任何远端 D1、真实用户或生产备份。
 * 本地 SQLite 与真实 Cloudflare D1 的差异及影响说明见 `./upgrade-migration-support.ts`。
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { SUBSCRIPTION_COLUMNS, toApiSubscription } from "../../db";
import type { SubscriptionRow } from "../../types";
import { runBackfill } from "../../../../../scripts/backfill-cloudflare-subscription-derived-state";
import {
  assertD1TriggerDefinitions,
  exclusiveMigrationNames,
  exclusiveMigrationTriggerDefinitions,
  settingsLocaleInvariantQuery,
} from "../../../../../scripts/cloudflare-deploy";
import {
  applyPendingMigrations,
  BACKFILL_NOW,
  createEmptyD1Database,
  createWorkerEnv,
  FIXTURE_TIMESTAMP,
  listMigrationNames,
  MEMBER_ALICE_ID,
  MEMBER_BOB_ID,
  NOTIFY_LONG_JOB_ID,
  NOTIFY_SKIPPED_JOB_ID,
  OWNER_USER_ID,
  PEER_USER_ID,
  PLAN_OWNER_ID,
  plainRows,
  readIntegrityErrors,
  seedLegacy0040Database,
  snapshotCarpoolTables,
  SqliteD1OperationsClient,
  SUB_GPT_ID,
  SUB_PAUSED_ID,
  SUB_SPOTIFY_ID,
} from "./upgrade-migration-support";

function readSubscriptionRow(db: DatabaseSync, id: string): SubscriptionRow {
  const row = db.prepare(`SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE id = ?`).get(id);
  expect(row).toBeDefined();
  return row as unknown as SubscriptionRow;
}

function readDerivedSnapshot(db: DatabaseSync) {
  return {
    list: plainRows(db.prepare("SELECT * FROM subscription_list_index ORDER BY subscription_id").all()),
    tags: plainRows(db.prepare("SELECT * FROM subscription_tags ORDER BY user_id, subscription_id, tag_norm").all()),
    stats: plainRows(db.prepare("SELECT * FROM subscription_user_stats ORDER BY user_id").all()),
    repeats: plainRows(db.prepare("SELECT * FROM subscription_repeat_schedule ORDER BY user_id, subscription_id").all()),
    scheduler: plainRows(db.prepare("SELECT * FROM subscription_scheduler_state ORDER BY user_id").all()),
    markers: plainRows(db.prepare("SELECT * FROM subscription_derived_backfills ORDER BY name").all()),
  };
}

function assertTriggerContracts(db: DatabaseSync): void {
  const expected = exclusiveMigrationTriggerDefinitions(exclusiveMigrationNames());
  const actual = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
    .all() as Array<{ name: string; sql: string }>;
  assertD1TriggerDefinitions(expected, actual.filter((row) => expected.has(row.name)));
  expect(db.prepare(settingsLocaleInvariantQuery).get()?.["count"]).toBe(0);
}

describe("carpool 0040 -> 0048 local synthetic migration rehearsal", () => {
  it("migrates 0040 -> 0048 with historical notifications, cost-sharing, and all 6 carpool tables intact", async () => {
    const db = createEmptyD1Database();
    try {
      const { longMessageBody } = seedLegacy0040Database(db);
      const carpoolBefore = snapshotCarpoolTables(db);
      const factsBefore = plainRows(
        db.prepare("SELECT id, user_id, name, price, currency, next_billing_date, cost_sharing_json FROM subscriptions ORDER BY id").all(),
      );

      const applied = applyPendingMigrations(db);
      expect(applied).toEqual([
        "0041_exclusive_notification_message_snapshots.sql",
        "0042_public_status_filters.sql",
        "0043_settings_locale_preference_ru_ru.sql",
        "0044_exclusive_settings_locale_guard.sql",
        "0045_exclusive_cron_progress.sql",
        "0046_exclusive_cloud_backup_staging.sql",
        "0047_subscription_balance.sql",
        "0048_oidc.sql",
      ]);

      const opsClient = new SqliteD1OperationsClient(db);
      await runBackfill(opsClient, BACKFILL_NOW);

      // 完整性、外键、账本、v5 派生状态与排他触发器契约。
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });
      expect(db.prepare("SELECT name FROM d1_migrations ORDER BY name").all().map((row) => String(row["name"])))
        .toEqual(listMigrationNames());
      expect(db.prepare("SELECT COUNT(*) AS n FROM subscription_derived_backfills WHERE name = 'subscription-derived-state-v5'").get()?.["n"])
        .toBe(1);
      assertTriggerContracts(db);

      // 0041：长正文已分段迁移至 notification_job_messages，数字金额转为字符串，内嵌 $.message 已剥离。
      const chunks = plainRows(
        db.prepare("SELECT chunk_index, content FROM notification_job_messages WHERE job_id = ? ORDER BY chunk_index").all(NOTIFY_LONG_JOB_ID),
      );
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      const reassembled = JSON.parse(chunks.map((chunk) => String(chunk["content"])).join("")) as {
        body: string;
        items: Array<{ name: string; price: unknown }>;
      };
      expect(reassembled.body).toBe(longMessageBody);
      expect(reassembled.items).toEqual([
        { name: "Synth GPT Team", price: "60", currency: "USD" },
        { name: "Synth Spotify Family", price: "29.9", currency: "CNY" },
      ]);

      const longJobResult = JSON.parse(
        String(db.prepare("SELECT result_json FROM notification_jobs WHERE id = ?").get(NOTIFY_LONG_JOB_ID)?.["result_json"]),
      ) as Record<string, unknown>;
      expect(longJobResult["message"]).toBeUndefined();
      expect(longJobResult["messageChunkCount"]).toBe(chunks.length);
      expect(db.prepare("SELECT COUNT(*) AS n FROM notification_job_messages WHERE job_id = ?").get(NOTIFY_SKIPPED_JOB_ID)?.["n"]).toBe(0);
      expect(() =>
        db.prepare("UPDATE notification_jobs SET result_json = ? WHERE id = ?")
          .run(JSON.stringify({ message: { title: "legacy" } }), NOTIFY_SKIPPED_JOB_ID),
      ).toThrow(/NOTIFICATION_MESSAGE_STORAGE_CONTRACT_INVALID/);

      // 0042 / 0044 / 0045 / 0046 / 0047 / 0048 新结构与旧行保留。
      expect(plainRows(db.prepare("SELECT id, hide_expired, hide_lifetime FROM public_status_pages").all()))
        .toEqual([{ id: "pub_owner_1", hide_expired: 0, hide_lifetime: 0 }]);
      expect(db.prepare("SELECT oidc_enabled FROM auth_security_settings WHERE key = 'global'").get()?.["oidc_enabled"]).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM subscription_repeat_schedule WHERE subscription_id = ?").get(SUB_PAUSED_ID)?.["n"]).toBe(0);
      expect(db.prepare("SELECT balance, balance_currency FROM subscriptions WHERE id = ?").get(SUB_GPT_ID))
        .toEqual({ balance: null, balance_currency: null });
      expect(() => db.prepare("UPDATE subscriptions SET balance = '10' WHERE id = ?").run(SUB_GPT_ID)).toThrow();

      // 全部六张旧拼车表行数与关键字段逐项无损。
      const carpoolAfter = snapshotCarpoolTables(db);
      expect(carpoolAfter).toEqual(carpoolBefore);
      expect(carpoolAfter.carpool_plan).toHaveLength(2);
      expect(carpoolAfter.carpool_plan_subscription).toHaveLength(3);
      expect(carpoolAfter.carpool_subscription_meta).toHaveLength(2);
      expect(carpoolAfter.carpool_member_meta).toHaveLength(4);
      expect(carpoolAfter.carpool_notification).toHaveLength(2);
      expect(carpoolAfter.carpool_notification_log).toHaveLength(3);

      // 订阅事实与家庭共享出站解析无损（无 500）。
      expect(
        plainRows(db.prepare("SELECT id, user_id, name, price, currency, next_billing_date, cost_sharing_json FROM subscriptions ORDER BY id").all()),
      ).toEqual(factsBefore);
      const apiSub = toApiSubscription(readSubscriptionRow(db, SUB_GPT_ID));
      expect(apiSub.costSharing?.enabled).toBe(true);
      expect(apiSub.costSharing?.collectionReminder).toEqual({ enabled: true, reminderDays: 3 });
      expect(apiSub.costSharing?.members.map((member) => member.id)).toEqual([MEMBER_ALICE_ID, MEMBER_BOB_ID]);
    } finally {
      db.close();
    }
  });

  it("supports post-migration carpool save, independent member renewal, and notification writes", async () => {
    const db = createEmptyD1Database();
    try {
      seedLegacy0040Database(db);
      applyPendingMigrations(db);
      await runBackfill(new SqliteD1OperationsClient(db), BACKFILL_NOW);

      // 独立重载模块，确保 ensureCarpoolSchema 的模块级缓存针对当前隔离库真实运行。
      vi.resetModules();
      const store = await import("./store");
      const notifyStore = await import("./notification-store");
      const env = createWorkerEnv(db);

      const detail = await store.getCarpoolPlanDetail(env, OWNER_USER_ID, PLAN_OWNER_ID);
      expect(detail).not.toBeNull();
      expect(detail?.subscriptions.map((sub) => sub.id).sort()).toEqual([SUB_GPT_ID, SUB_SPOTIFY_ID].sort());
      const gptBefore = detail?.subscriptions.find((sub) => sub.id === SUB_GPT_ID);
      expect(gptBefore?.account).toBe("synth-team@example.invalid");
      expect(gptBefore?.cardLast4).toBe("4242");
      expect(gptBefore?.members.map((member) => member.name)).toEqual(["Alice", "Bob"]);

      // 给订阅写入余额后保存拼车成员，确认不破坏余额列、家庭共享保留字段与 reminded_for 去重记录。
      db.prepare("UPDATE subscriptions SET balance = '12.5', balance_currency = 'USD' WHERE id = ?").run(SUB_GPT_ID);
      expect(gptBefore?.updatedAt).toBe(FIXTURE_TIMESTAMP);
      const saveResult = await store.saveCarpoolMembers(env, OWNER_USER_ID, SUB_GPT_ID, {
        expectedUpdatedAt: gptBefore!.updatedAt,
        enabled: true,
        splitMode: "custom",
        account: "synth-team-v2@example.invalid",
        cardLast4: "8888",
        members: [
          {
            id: MEMBER_ALICE_ID,
            name: "Alice",
            customAmount: 22,
            joinDate: "2026-07-05",
            expiryDate: "2026-08-05",
            status: "active",
            billingCycle: "monthly",
            autoCalcExpiry: false,
            reminderDays: 5,
            wechat: "wx_alice_new",
            email: "alice-new@example.invalid",
            amountCny: 158,
          },
          {
            name: "Dave",
            customAmount: 18,
            joinDate: "2026-08-20",
            expiryDate: "2026-09-20",
            status: "active",
            billingCycle: "monthly",
            autoCalcExpiry: false,
            reminderDays: 3,
            wechat: "wx_dave",
            amountCny: 128,
          },
        ],
      });
      expect(saveResult.ok).toBe(true);
      if (saveResult.ok) {
        expect(saveResult.updatedAt).not.toBe(gptBefore!.updatedAt);
      }

      // 传入旧版本 expectedUpdatedAt 必须被乐观锁拒绝，不覆盖已保存成员。
      const staleSaveResult = await store.saveCarpoolMembers(env, OWNER_USER_ID, SUB_GPT_ID, {
        expectedUpdatedAt: gptBefore!.updatedAt,
        enabled: true,
        splitMode: "equal",
        members: [{ name: "Stale Overwrite" }],
      });
      expect(staleSaveResult.ok).toBe(false);
      if (!staleSaveResult.ok) {
        expect(staleSaveResult.reason).toBe("conflict");
      }

      const migratedRow = readSubscriptionRow(db, SUB_GPT_ID);
      expect(migratedRow.balance).toBe("12.5");
      expect(migratedRow.balance_currency).toBe("USD");
      const apiAfterSave = toApiSubscription(migratedRow);
      expect(apiAfterSave.costSharing?.collectionReminder).toEqual({ enabled: true, reminderDays: 3 });
      expect(apiAfterSave.costSharing?.members.find((m) => m.id === MEMBER_ALICE_ID)?.joinedDate).toBe("2026-07-05");
      expect(apiAfterSave.costSharing?.members.find((m) => m.id === MEMBER_ALICE_ID)?.currency).toBe("CNY");
      expect(
        db.prepare("SELECT reminded_for FROM carpool_member_meta WHERE user_id = ? AND subscription_id = ? AND member_id = ?")
          .get(OWNER_USER_ID, SUB_GPT_ID, MEMBER_ALICE_ID)?.["reminded_for"],
      ).toBe("2026-08-05");

      // 独立续费成员：仅推进车友到期日并清空 reminded_for，不得推动主订阅 next_billing_date。
      const mainNextBillingBefore = migratedRow.next_billing_date;
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
      try {
        const renewResult = await store.renewCarpoolMember(env, OWNER_USER_ID, SUB_GPT_ID, MEMBER_ALICE_ID);
        expect(renewResult.ok).toBe(true);
        expect(renewResult.newExpiry).toBe("2026-09-05");
      } finally {
        vi.useRealTimers();
      }
      expect(readSubscriptionRow(db, SUB_GPT_ID).next_billing_date).toBe(mainNextBillingBefore);
      expect(
        db.prepare("SELECT expiry_date, reminded_for, auto_calc_expiry FROM carpool_member_meta WHERE user_id = ? AND subscription_id = ? AND member_id = ?")
          .get(OWNER_USER_ID, SUB_GPT_ID, MEMBER_ALICE_ID),
      ).toEqual({ expiry_date: "2026-09-05", reminded_for: null, auto_calc_expiry: 0 });

      // 通知配置与日志表迁移后读写正常，且不影响另一用户隔离数据。
      const notifyConfig = await notifyStore.getCarpoolNotification(env, OWNER_USER_ID);
      expect(notifyConfig.enabled).toBe(true);
      expect(notifyConfig.webhookUrl).toBe("https://mock-carpool.example.invalid/hook");
      await notifyStore.appendCarpoolNotificationLog(env, OWNER_USER_ID, true, null, "post-migration-check");
      expect((await notifyStore.listCarpoolNotificationLog(env, OWNER_USER_ID)).length).toBe(3);
      expect(await store.getCarpoolPlanDetail(env, PEER_USER_ID, PLAN_OWNER_ID)).toBeNull();
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });
    } finally {
      db.close();
    }
  });

  it("is idempotent on repeated migration, v5 backfill, and legacy column upgrade re-runs", async () => {
    const db = createEmptyD1Database();
    try {
      seedLegacy0040Database(db);
      applyPendingMigrations(db);
      const opsClient = new SqliteD1OperationsClient(db);
      await runBackfill(opsClient, BACKFILL_NOW);

      const derivedFirst = readDerivedSnapshot(db);
      const carpoolBeforeSchema = snapshotCarpoolTables(db);
      const messageChunksFirst = plainRows(
        db.prepare("SELECT job_id, chunk_index, content FROM notification_job_messages ORDER BY job_id, chunk_index").all(),
      );

      // 首次运行新版 ensureCarpoolSchema（可能为旧表补可空新列，例如 carpool_notification_log.kind），
      // 随后二次重跑迁移、回填与拼车 schema 初始化必须零增量、零重复。
      vi.resetModules();
      const { ensureCarpoolSchema: ensureFirst } = await import("./schema");
      await ensureFirst(createWorkerEnv(db));
      const carpoolAfterFirstSchema = snapshotCarpoolTables(db);
      for (const table of Object.keys(carpoolBeforeSchema) as Array<keyof typeof carpoolBeforeSchema>) {
        expect(carpoolAfterFirstSchema[table]).toHaveLength(carpoolBeforeSchema[table].length);
        for (let index = 0; index < carpoolBeforeSchema[table].length; index += 1) {
          expect(carpoolAfterFirstSchema[table][index]).toMatchObject(carpoolBeforeSchema[table][index]!);
        }
      }

      expect(applyPendingMigrations(db)).toEqual([]);
      await runBackfill(opsClient, BACKFILL_NOW);
      vi.resetModules();
      const { ensureCarpoolSchema: ensureSecond } = await import("./schema");
      await ensureSecond(createWorkerEnv(db));

      expect(readDerivedSnapshot(db)).toEqual(derivedFirst);
      expect(snapshotCarpoolTables(db)).toEqual(carpoolAfterFirstSchema);
      expect(
        plainRows(db.prepare("SELECT job_id, chunk_index, content FROM notification_job_messages ORDER BY job_id, chunk_index").all()),
      ).toEqual(messageChunksFirst);
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });
    } finally {
      db.close();
    }

    // 另验证更早期的精简列旧拼车表（缺 card_last4 / wechat / reminded_for 等列）在 0048 后补列幂等。
    const minimalLegacyDb = createEmptyD1Database();
    try {
      applyPendingMigrations(minimalLegacyDb);
      minimalLegacyDb.exec(`
        CREATE TABLE carpool_member_meta (
          user_id TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          join_date TEXT,
          expiry_date TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, subscription_id, member_id)
        );
        CREATE TABLE carpool_subscription_meta (
          user_id TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          account TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, subscription_id)
        );
        INSERT INTO carpool_member_meta (user_id, subscription_id, member_id, join_date, expiry_date, created_at, updated_at)
        VALUES ('${OWNER_USER_ID}', '${SUB_GPT_ID}', '${MEMBER_ALICE_ID}', '2026-07-05', '2026-08-05', '${FIXTURE_TIMESTAMP}', '${FIXTURE_TIMESTAMP}');
        INSERT INTO carpool_subscription_meta (user_id, subscription_id, account, created_at, updated_at)
        VALUES ('${OWNER_USER_ID}', '${SUB_GPT_ID}', 'legacy@example.invalid', '${FIXTURE_TIMESTAMP}', '${FIXTURE_TIMESTAMP}');
      `);
      vi.resetModules();
      const { ensureCarpoolSchema } = await import("./schema");
      const env = createWorkerEnv(minimalLegacyDb);
      await ensureCarpoolSchema(env);
      vi.resetModules();
      const { ensureCarpoolSchema: ensureAgain } = await import("./schema");
      await ensureAgain(env);

      const memberCols = minimalLegacyDb.prepare("PRAGMA table_info(carpool_member_meta)").all().map((row) => String(row["name"]));
      expect(memberCols).toEqual(expect.arrayContaining(["status", "billing_cycle", "wechat", "email", "amount_cny", "reminded_for"]));
      const subCols = minimalLegacyDb.prepare("PRAGMA table_info(carpool_subscription_meta)").all().map((row) => String(row["name"]));
      expect(subCols).toContain("card_last4");
      expect(minimalLegacyDb.prepare("SELECT COUNT(*) AS n FROM carpool_member_meta").get()?.["n"]).toBe(1);
      expect(readIntegrityErrors(minimalLegacyDb)).toEqual({ integrity: [], foreignKeys: [] });
    } finally {
      minimalLegacyDb.close();
    }
  });

  it("rolls back a failed migration atomically and restores the pre-upgrade 0040 snapshot cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "xufei-carpool-mig-rollback-"));
    const activePath = join(tempDir, "active.sqlite");
    const snapshotPath = join(tempDir, "snapshot-0040.sqlite");
    let db: DatabaseSync | null = null;
    try {
      db = createEmptyD1Database(activePath);
      seedLegacy0040Database(db);
      const carpoolAt0040 = snapshotCarpoolTables(db);
      const subsAt0040 = plainRows(db.prepare("SELECT * FROM subscriptions ORDER BY id").all());
      const jobsAt0040 = plainRows(db.prepare("SELECT * FROM notification_jobs ORDER BY id").all());
      db.close();
      db = null;

      // 物理快照模拟升级前 D1 备份点。
      copyFileSync(activePath, snapshotPath);

      // 阶段 1：模拟 0047 记账失败，验证单文件事务回滚且不影响六张拼车表。
      db = new DatabaseSync(activePath);
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(`
        CREATE TRIGGER fail_0047_ledger BEFORE INSERT ON d1_migrations
        WHEN NEW.name = '0047_subscription_balance.sql'
        BEGIN SELECT RAISE(ABORT, 'synthetic 0047 failure'); END;
      `);
      expect(() => applyPendingMigrations(db!)).toThrow(/synthetic 0047 failure/);
      expect(db.prepare("SELECT name FROM d1_migrations WHERE name = '0047_subscription_balance.sql'").get()).toBeUndefined();
      expect(db.prepare("PRAGMA table_info(subscriptions)").all().some((row) => row["name"] === "balance")).toBe(false);
      expect(snapshotCarpoolTables(db)).toEqual(carpoolAt0040);

      // 解除故障后继续升级到 0048，并执行升级后写入。
      db.exec("DROP TRIGGER fail_0047_ledger;");
      expect(applyPendingMigrations(db)).toEqual(["0047_subscription_balance.sql", "0048_oidc.sql"]);
      await runBackfill(new SqliteD1OperationsClient(db), BACKFILL_NOW);
      db.prepare("UPDATE subscriptions SET balance = '99', balance_currency = 'USD' WHERE id = ?").run(SUB_GPT_ID);
      db.prepare("UPDATE carpool_plan SET name = '升级后改名' WHERE id = ?").run(PLAN_OWNER_ID);
      db.close();
      db = null;

      // 阶段 2：用 0040 快照覆盖恢复，验证状态完整退回 0040 且仍可再次干净升级到 0048。
      copyFileSync(snapshotPath, activePath);
      db = new DatabaseSync(activePath);
      db.exec("PRAGMA foreign_keys = ON;");
      const restoredMigrations = db.prepare("SELECT name FROM d1_migrations ORDER BY name").all().map((row) => String(row["name"]));
      expect(restoredMigrations.at(-1)).toBe("0040_exclusive_settings_locale_preference.sql");
      expect(db.prepare("PRAGMA table_info(subscriptions)").all().some((row) => row["name"] === "balance")).toBe(false);
      expect(snapshotCarpoolTables(db)).toEqual(carpoolAt0040);
      expect(plainRows(db.prepare("SELECT * FROM subscriptions ORDER BY id").all())).toEqual(subsAt0040);
      expect(plainRows(db.prepare("SELECT * FROM notification_jobs ORDER BY id").all())).toEqual(jobsAt0040);
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });

      // 恢复后的旧快照再次执行完整升级仍应收敛。
      expect(applyPendingMigrations(db)).toHaveLength(8);
      await runBackfill(new SqliteD1OperationsClient(db), BACKFILL_NOW);
      expect(snapshotCarpoolTables(db)).toEqual(carpoolAt0040);
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });
    } finally {
      db?.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("migrates an empty database from 0001 -> 0048 and initializes carpool tables cleanly", async () => {
    const db = createEmptyD1Database();
    try {
      const applied = applyPendingMigrations(db);
      expect(applied).toEqual(listMigrationNames());

      const opsClient = new SqliteD1OperationsClient(db);
      await runBackfill(opsClient, BACKFILL_NOW);
      await runBackfill(opsClient, BACKFILL_NOW);
      expect(applyPendingMigrations(db)).toEqual([]);
      assertTriggerContracts(db);

      vi.resetModules();
      const store = await import("./store");
      const env = createWorkerEnv(db);

      // 空库首次创建用户、订阅、拼车计划与成员均可正常工作。
      db.prepare("INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'admin', '', ?, ?)")
        .run("usr_fresh", "fresh@example.invalid", "Fresh", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
      db.prepare(`
        INSERT INTO subscriptions (
          id, user_id, name, price, currency, billing_cycle, category, status,
          next_billing_date, auto_calculate_next_billing_date, reminder_days,
          repeat_reminder_enabled, repeat_reminder_interval, repeat_reminder_window,
          created_at, updated_at
        ) VALUES (?, ?, 'Fresh Car', '100', 'CNY', 'monthly', 'tools', 'active', '2026-09-20', 1, 3, 0, '1h', '72h', ?, ?)
      `).run("sub_fresh", "usr_fresh", FIXTURE_TIMESTAMP, FIXTURE_TIMESTAMP);
      // 同步初始化该新用户的订阅派生行，与真实建订阅路径一致。
      db.prepare("DELETE FROM subscription_derived_backfills WHERE name = 'subscription-derived-state-v5'").run();
      await runBackfill(opsClient, BACKFILL_NOW);

      const plan = await store.createCarpoolPlan(env, "usr_fresh", "空库合成计划");
      expect(await store.addSubscriptionToPlan(env, "usr_fresh", plan.id, "sub_fresh")).toEqual({ ok: true });
      const freshBefore = await store.getCarpoolPlanDetail(env, "usr_fresh", plan.id);
      const saved = await store.saveCarpoolMembers(env, "usr_fresh", "sub_fresh", {
        expectedUpdatedAt: freshBefore!.subscriptions[0]!.updatedAt,
        enabled: true,
        splitMode: "equal",
        account: "fresh@example.invalid",
        cardLast4: "1111",
        members: [{ name: "Fresh Member", joinDate: "2026-08-20", billingCycle: "monthly", autoCalcExpiry: true }],
      });
      expect(saved.ok).toBe(true);

      const detail = await store.getCarpoolPlanDetail(env, "usr_fresh", plan.id);
      expect(detail?.stats.activeCars).toBe(1);
      expect(detail?.subscriptions[0]?.members[0]?.effectiveExpiry).toBe("2026-09-20");
      expect(readIntegrityErrors(db)).toEqual({ integrity: [], foreignKeys: [] });
    } finally {
      db.close();
    }
  });
});
