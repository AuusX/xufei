/**
 * 拼车共享数据写入一致性、乐观锁并发、D1 原子事务、收款镜像与家庭共享往返测试。
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { getSubscription, toApiSubscription } from "../../db";
import { rebuildSubscriptionDerivedStateForUser, subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import { renewSubscription, updateSubscription } from "../../subscriptions";
import {
  insertSubscriptionStatement,
  NOW,
  openDerivedStateDatabase,
  readDerivedSnapshot,
  subscriptionRow,
  USER_ID,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { listActiveSubscriptions, renewCarpoolMember, saveCarpoolMembers } from "./store";

vi.mock("../../auth", () => ({
  requireAuth: vi.fn(async () => ({ user: { id: USER_ID }, session: { id: "ses_carpool_test" } })),
}));

function initCarpoolTables(db: DatabaseSync): void {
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
      user_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      webhook_url TEXT,
      webhook_method TEXT,
      webhook_headers TEXT,
      webhook_payload TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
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
}

async function seedSubscription(
  env: Env,
  id: string,
  overrides: Partial<SubscriptionRow> = {},
): Promise<SubscriptionRow> {
  const settings = createDefaultAppSettings();
  const row = subscriptionRow(id, overrides);
  const derived = subscriptionDerivedMutationPlan(env, { before: null, after: row, kind: "create" }, settings, NOW);
  await env.DB.batch([...derived.beforeFact, insertSubscriptionStatement(env, row), ...derived.afterFact]);
  return row;
}

describe("carpool shared subscription write consistency", () => {
  const fixtures: ReturnType<typeof openDerivedStateDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T01:00:00.000Z"));
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  function createFixture(timezone = "Asia/Shanghai") {
    const fixture = openDerivedStateDatabase();
    fixtures.push(fixture);
    initCarpoolTables(fixture.db);
    fixture.db
      .prepare("UPDATE settings SET settings_json = ? WHERE user_id = ?")
      .run(JSON.stringify({ ...createDefaultAppSettings(), timezone, notificationReminderDays: 3 }), USER_ID);
    return fixture;
  }

  it("atomically updates cost_sharing, mirrors, derived index, and carpool tables and matches rebuild oracle", async () => {
    const { db, env } = createFixture();
    const initial = await seedSubscription(env, "sub_atomic", {
      price: "20",
      balance: "120.50",
      balance_currency: "USD",
      start_date: "2026-07-01",
      next_billing_date: "2026-09-01",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 3 },
        members: [
          {
            id: "m1",
            name: "Alice",
            note: "老车友备注",
            joinedDate: "2026-07-10",
            currency: "EUR",
            customAmount: "10",
          },
        ],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-07",
      extra_json: JSON.stringify({ origin: "import-1" }),
    });

    const saved = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      account: "team@example.com",
      cardLast4: "4242",
      members: [
        {
          id: "m1",
          name: "Alice",
          customAmount: 10,
          amountCny: 60,
          joinDate: "2026-07-05",
          expiryDate: "2026-09-05",
          status: "active",
          billingCycle: "monthly",
          autoCalcExpiry: false,
          reminderDays: 5,
          wechat: "alice_wx",
          email: "alice@example.com",
        },
        {
          name: "Bob",
          customAmount: 8,
          amountCny: 50,
          joinDate: "2026-08-01",
          expiryDate: "2026-09-01",
          status: "active",
          billingCycle: "monthly",
          autoCalcExpiry: false,
          reminderDays: 3,
          wechat: "bob_wx",
        },
      ],
    });

    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const after = await getSubscription(env, USER_ID, initial.id);
    expect(after).not.toBeNull();
    expect(after!.updated_at).toBe(saved.updatedAt);
    expect(after!.balance).toBe("120.50");
    expect(after!.balance_currency).toBe("USD");
    expect(after!.extra_json).toBe(JSON.stringify({ origin: "import-1" }));
    // 添加新成员时，既有成员尚未处理的 2026-08-07 待收款镜像日期被保留，不会跳过。
    expect(after!.cost_sharing_collection_reminder_enabled).toBe(1);
    expect(after!.cost_sharing_next_collection_reminder_date).toBe("2026-08-07");

    // 共享字段严格通过上游出站 schema 校验，且成员 ID/币种/备注/家庭 joinedDate 完整保留。
    const apiSub = toApiSubscription(after!);
    expect(apiSub.costSharing?.collectionReminder).toEqual({ enabled: true, reminderDays: 3 });
    expect(apiSub.costSharing?.members).toHaveLength(2);
    expect(apiSub.costSharing?.members[0]).toEqual({
      id: "m1",
      name: "Alice",
      note: "老车友备注",
      joinedDate: "2026-07-10",
      currency: "EUR",
      customAmount: "10",
    });
    // 新成员不混写拼车 joinDate 到家庭 joinedDate。
    expect(apiSub.costSharing?.members[1]?.joinedDate).toBeUndefined();

    const listIndexRow = db
      .prepare("SELECT updated_at FROM subscription_list_index WHERE subscription_id = ?")
      .get(initial.id);
    expect(listIndexRow).toEqual({ updated_at: saved.updatedAt });

    const incrementalSnapshot = readDerivedSnapshot(db);
    await rebuildSubscriptionDerivedStateForUser(env, USER_ID, new Date("2026-08-08T01:00:00.000Z"));
    expect(readDerivedSnapshot(db)).toEqual(incrementalSnapshot);
  });

  it("preserves pending family collection reminder date when only editing contacts or carpool metadata", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_contact_only", {
      start_date: "2026-07-01",
      next_billing_date: "2026-09-01",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 3 },
        members: [{ id: "m1", name: "Alice", joinedDate: "2026-07-10", customAmount: "10" }],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      // 今天是 2026-08-08，2026-08-07 是尚未处理的待收款日期；只改联系方式不能按今天重算把它跳到 2026-09-07。
      cost_sharing_next_collection_reminder_date: "2026-08-07",
    });

    const saved = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      account: "new-account@example.com",
      members: [
        {
          id: "m1",
          name: "Alice",
          customAmount: 10,
          wechat: "updated_wx",
          email: "updated@example.com",
          joinDate: "2026-07-05",
          expiryDate: "2026-09-05",
        },
      ],
    });
    expect(saved.ok).toBe(true);

    const after = await getSubscription(env, USER_ID, initial.id);
    expect(after!.cost_sharing_collection_reminder_enabled).toBe(1);
    expect(after!.cost_sharing_next_collection_reminder_date).toBe("2026-08-07");
  });

  it("recomputes collection reminder mirror on member removal and disables cleanly when toggling carpool off", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_toggle", {
      start_date: "2026-07-01",
      next_billing_date: "2026-09-01",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 3 },
        members: [
          { id: "m1", name: "Alice", joinedDate: "2026-07-10", customAmount: "10" },
          { id: "m2", name: "Bob", joinedDate: "2026-07-20", customAmount: "10" },
        ],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-07",
    });

    // 移除 m1 后，应重新按剩余成员 m2（7/20 -> 8/20，提前3天=8/17）计算收款提醒镜像。
    const removed = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m2", name: "Bob", customAmount: 10, amountCny: 60 }],
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;

    const afterRemoval = await getSubscription(env, USER_ID, initial.id);
    expect(afterRemoval!.cost_sharing_collection_reminder_enabled).toBe(1);
    expect(afterRemoval!.cost_sharing_next_collection_reminder_date).toBe("2026-08-17");

    // 关闭拼车开关：保留成员与 collectionReminder.reminderDays，但将 collectionReminder.enabled 置 false 满足上游契约。
    const disabled = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: removed.updatedAt,
      enabled: false,
      splitMode: "equal",
      members: [{ id: "m2", name: "Bob", customAmount: 10, amountCny: 60 }],
    });
    expect(disabled.ok).toBe(true);

    const afterDisable = await getSubscription(env, USER_ID, initial.id);
    expect(afterDisable!.cost_sharing_collection_reminder_enabled).toBe(0);
    expect(afterDisable!.cost_sharing_next_collection_reminder_date).toBeNull();
    const apiSub = toApiSubscription(afterDisable!);
    expect(apiSub.costSharing).toEqual({
      enabled: false,
      splitMode: "equal",
      collectionReminder: { enabled: false, reminderDays: 3 },
      members: [{ id: "m2", name: "Bob", joinedDate: "2026-07-20", customAmount: "10" }],
    });
  });

  it("does not overwrite Cron reminded_for or created_at when saving members", async () => {
    const { db, env } = createFixture();
    const initial = await seedSubscription(env, "sub_reminded", {
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", customAmount: "10" }],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, join_date, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, wechat, reminded_for, created_at, updated_at)
       VALUES (?, ?, ?, '2026-07-05', '2026-08-10', 'active', 'monthly', 0, 5, 'old_wx', '2026-08-10', '2026-07-05T00:00:00.000Z', '2026-08-05T01:00:00.000Z')`,
    ).run(USER_ID, initial.id, "m1");

    const saved = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [
        {
          id: "m1",
          name: "Alice",
          customAmount: 10,
          joinDate: "2026-07-05",
          expiryDate: "2026-08-10",
          reminderDays: 5,
          wechat: "new_wx",
        },
      ],
    });
    expect(saved.ok).toBe(true);

    const meta = db
      .prepare("SELECT wechat, reminded_for, created_at FROM carpool_member_meta WHERE user_id = ? AND subscription_id = ? AND member_id = ?")
      .get(USER_ID, initial.id, "m1");
    expect(meta).toEqual({
      wechat: "new_wx",
      reminded_for: "2026-08-10",
      created_at: "2026-07-05T00:00:00.000Z",
    });
  });

  it("rejects stale expectedUpdatedAt and serializes concurrent saves so only one commits", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_conflict", {
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", customAmount: "10" }],
      }),
    });

    const stale = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Stale", customAmount: 99 }],
    });
    expect(stale).toMatchObject({ ok: false, reason: "conflict", currentUpdatedAt: initial.updated_at });

    const [first, second] = await Promise.all([
      saveCarpoolMembers(env, USER_ID, initial.id, {
        expectedUpdatedAt: initial.updated_at,
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Winner", customAmount: 11 }],
      }),
      saveCarpoolMembers(env, USER_ID, initial.id, {
        expectedUpdatedAt: initial.updated_at,
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Loser", customAmount: 22 }],
      }),
    ]);

    const successes = [first, second].filter((item) => item.ok);
    const conflicts = [first, second].filter((item) => !item.ok && item.reason === "conflict");
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
  });

  it("rolls back all tables on storage failure without misreporting a conflict", async () => {
    const { db, env } = createFixture();
    const initial = await seedSubscription(env, "sub_rollback", {
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", customAmount: "10" }],
      }),
    });
    const beforeSnapshot = readDerivedSnapshot(db);

    db.exec(`
      CREATE TRIGGER fail_carpool_member_write
      BEFORE INSERT ON carpool_member_meta
      BEGIN
        SELECT RAISE(ABORT, 'injected carpool write failure');
      END;
    `);

    await expect(
      saveCarpoolMembers(env, USER_ID, initial.id, {
        expectedUpdatedAt: initial.updated_at,
        enabled: true,
        splitMode: "custom",
        account: "should-rollback@example.com",
        members: [{ id: "m1", name: "Changed", customAmount: 25 }],
      }),
    ).rejects.toThrow("injected carpool write failure");

    expect(await getSubscription(env, USER_ID, initial.id)).toEqual(initial);
    expect(readDerivedSnapshot(db)).toEqual(beforeSnapshot);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM carpool_subscription_meta WHERE subscription_id = ?").get(initial.id),
    ).toEqual({ count: 0 });
  });

  it("supports family-sharing round-trip including upstream update and restart without losing carpool data", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_roundtrip", {
      start_date: "2026-01-10",
      next_billing_date: "2026-08-10",
      status: "expired",
      balance: "50",
      balance_currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 2 },
        members: [{ id: "m1", name: "Alice", note: "家人", joinedDate: "2026-02-10", currency: "USD", customAmount: "10" }],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-08",
    });

    // 1. 拼车侧编辑联系方式和拼车独立周期
    const saved = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      account: "family@example.com",
      members: [
        {
          id: "m1",
          name: "Alice",
          customAmount: 10,
          amountCny: 70,
          joinDate: "2026-07-05",
          expiryDate: "2026-08-05",
          billingCycle: "monthly",
          wechat: "alice_family",
        },
      ],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // 2. 上游订阅侧重开订阅并显式调整家庭 joinedDate，确认通过上游完整校验且保留余额与拼车数据
    const restartReq = new Request("https://renewlet.test/api/app/subscriptions/sub_roundtrip/renew", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedUpdatedAt: saved.updatedAt,
        expectedNextBillingDate: "2026-08-10",
        mode: "restart",
        price: "20",
        currency: "USD",
        startDate: "2026-08-08",
        nextBillingDate: "2026-09-08",
        autoCalculateNextBillingDate: true,
        costSharingMemberJoinedDates: [{ id: "m1", joinedDate: "2026-08-08" }],
      }),
    });
    const restartRes = await renewSubscription(restartReq, env, initial.id);
    expect(restartRes.status).toBe(200);

    // 3. 上游编辑备注也正常通过，且不丢失拼车元数据与成员余额/分摊
    const afterRestart = await getSubscription(env, USER_ID, initial.id);
    const patchRes = await updateSubscription(
      new Request("https://renewlet.test/api/app/subscriptions/sub_roundtrip", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notes: "Updated via upstream" }),
      }),
      env,
      initial.id,
    );
    expect(patchRes.status).toBe(200);

    const activeViews = await listActiveSubscriptions(env, USER_ID);
    const view = activeViews.find((item) => item.id === initial.id);
    expect(view).toBeDefined();
    expect(view!.updatedAt).not.toBe(afterRestart!.updated_at);
    expect(view!.account).toBe("family@example.com");
    expect(view!.members[0]).toMatchObject({
      id: "m1",
      wechat: "alice_family",
      joinDate: "2026-07-05",
      expiryDate: "2026-08-05",
      joinedDate: "2026-08-08",
    });
    const finalRow = await getSubscription(env, USER_ID, initial.id);
    expect(finalRow!.balance).toBe("50");
    expect(finalRow!.balance_currency).toBe("USD");
  });

  it("rejects adding a member without joinedDate when collectionReminder is active and subscription has no start_date", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_no_start", {
      start_date: null,
      auto_calculate_next_billing_date: 0,
      next_billing_date: "2026-09-01",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 3 },
        members: [{ id: "m1", name: "Alice", joinedDate: "2026-07-10", customAmount: "10" }],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-07",
    });

    const invalid = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m1", name: "Alice", customAmount: 10 },
        { name: "Bob", customAmount: 10 },
      ],
    });
    expect(invalid).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("renews member without advancing main subscription expiry, blocks removed members, and handles save/renew concurrency", async () => {
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
    const { db, env } = createFixture("Asia/Shanghai");
    const initial = await seedSubscription(env, "sub_renew_member", {
      next_billing_date: "2026-09-15",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m1", name: "Alice", customAmount: "10" },
          { id: "m2", name: "Bob", customAmount: "10" },
        ],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, join_date, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, reminded_for, created_at, updated_at)
       VALUES
        (?, ?, 'm1', '2026-07-05', '2026-08-05', 'expired', 'monthly', 0, 5, '2026-08-05', '2026-07-05T00:00:00.000Z', '2026-08-05T00:00:00.000Z'),
        (?, ?, 'm2', '2026-07-05', '2026-08-25', 'active', 'monthly', 0, 5, '2026-08-25', '2026-07-05T00:00:00.000Z', '2026-08-20T00:00:00.000Z'),
        (?, ?, 'removed_orphan', '2026-07-01', '2026-08-01', 'active', 'monthly', 0, 5, NULL, '2026-07-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_ID, initial.id, USER_ID, initial.id, USER_ID, initial.id);

    // 1. 已从 cost_sharing_json 移除的成员即使 carpool_member_meta 仍有残留行也不可续费。
    const orphanResult = await renewCarpoolMember(env, USER_ID, initial.id, "removed_orphan");
    expect(orphanResult).toEqual({ ok: false, reason: "not_found", newExpiry: null });

    // 2. 8/5 到期的月付车友在 8/21 续费后推进到 9/5，主订阅 next_billing_date 保持 2026-09-15 不变。
    const renewed = await renewCarpoolMember(env, USER_ID, initial.id, "m1", {
      expectedUpdatedAt: initial.updated_at,
    });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;
    expect(renewed.newExpiry).toBe("2026-09-05");
    expect(renewed.updatedAt).not.toBe(initial.updated_at);

    const subAfterRenew = await getSubscription(env, USER_ID, initial.id);
    expect(subAfterRenew!.next_billing_date).toBe("2026-09-15");
    expect(subAfterRenew!.updated_at).toBe(renewed.updatedAt);

    const m1Meta = db
      .prepare("SELECT expiry_date, status, auto_calc_expiry, reminded_for FROM carpool_member_meta WHERE member_id = 'm1'")
      .get();
    expect(m1Meta).toEqual({ expiry_date: "2026-09-05", status: "active", auto_calc_expiry: 0, reminded_for: null });
    const m2Meta = db
      .prepare("SELECT reminded_for FROM carpool_member_meta WHERE member_id = 'm2'")
      .get();
    expect(m2Meta).toEqual({ reminded_for: "2026-08-25" });

    // 3. 旧版本草稿在单人续费后再保存 -> 返回 conflict，不能把 m1 的新到期日 2026-09-05 覆盖回旧值 2026-08-05。
    const staleSaveAfterRenew = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m1", name: "Alice", customAmount: 10, expiryDate: "2026-08-05" },
        { id: "m2", name: "Bob", customAmount: 10, expiryDate: "2026-08-25" },
      ],
    });
    expect(staleSaveAfterRenew).toMatchObject({ ok: false, reason: "conflict", currentUpdatedAt: renewed.updatedAt });
    expect(
      db.prepare("SELECT expiry_date FROM carpool_member_meta WHERE member_id = 'm1'").get(),
    ).toEqual({ expiry_date: "2026-09-05" });

    // 4. 并发双击同一成员续费只提交一次，不会连推两期。
    const [r1, r2] = await Promise.all([
      renewCarpoolMember(env, USER_ID, initial.id, "m1", { expectedUpdatedAt: renewed.updatedAt }),
      renewCarpoolMember(env, USER_ID, initial.id, "m1", { expectedUpdatedAt: renewed.updatedAt }),
    ]);
    expect([r1, r2].filter((r) => r.ok)).toHaveLength(1);
    expect([r1, r2].filter((r) => !r.ok && r.reason === "conflict")).toHaveLength(1);
    expect(
      db.prepare("SELECT expiry_date FROM carpool_member_meta WHERE member_id = 'm1'").get(),
    ).toEqual({ expiry_date: "2026-10-05" });
  });

  it("renews family-sharing-only member without prior overlay row and clears members cleanly when saving empty list", async () => {
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
    const { db, env } = createFixture("Asia/Shanghai");
    const initial = await seedSubscription(env, "sub_family_only", {
      next_billing_date: "2026-09-20",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 3 },
        members: [{ id: "fam_1", name: "Family Member", joinedDate: "2026-07-10", customAmount: "10" }],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-09-07",
    });

    // 家庭共享侧建的成员尚未写过 carpool_member_meta，续费时应补建 overlay 行且不推进主订阅到期日。
    const renewed = await renewCarpoolMember(env, USER_ID, initial.id, "fam_1");
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;
    expect(renewed.newExpiry).toBe("2026-09-21");
    expect((await getSubscription(env, USER_ID, initial.id))!.next_billing_date).toBe("2026-09-20");

    // 清空所有成员时写回空对象 `{}`、清空收款提醒镜像并删除全部 carpool_member_meta 行。
    const cleared = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: renewed.updatedAt,
      enabled: false,
      splitMode: "equal",
      account: "empty-car@example.com",
      members: [],
    });
    expect(cleared.ok).toBe(true);
    const afterClear = await getSubscription(env, USER_ID, initial.id);
    expect(afterClear!.cost_sharing_json).toBe("{}");
    expect(afterClear!.cost_sharing_collection_reminder_enabled).toBe(0);
    expect(afterClear!.cost_sharing_next_collection_reminder_date).toBeNull();
    expect(toApiSubscription(afterClear!).costSharing).toBeUndefined();
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM carpool_member_meta WHERE subscription_id = ?").get(initial.id),
    ).toEqual({ count: 0 });
    expect(
      db.prepare("SELECT account FROM carpool_subscription_meta WHERE subscription_id = ?").get(initial.id),
    ).toEqual({ account: "empty-car@example.com" });
  });
});
