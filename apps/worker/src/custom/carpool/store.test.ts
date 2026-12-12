/**
 * 拼车读模型统计、金额精度保留、家庭共享并发防覆盖与关闭拼车收款提醒语义回归测试。
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { getSubscription, toApiSubscription } from "../../db";
import { subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import { updateSubscription } from "../../subscriptions";
import {
  insertSubscriptionStatement,
  NOW,
  openDerivedStateDatabase,
  subscriptionRow,
  USER_ID,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import {
  addSubscriptionToPlan,
  createCarpoolPlan,
  getCarpoolPlanDetail,
  listActiveSubscriptions,
  listCarpoolPlans,
  renewCarpoolMember,
  saveCarpoolMembers,
} from "./store";

vi.mock("../../auth", () => ({
  requireAuth: vi.fn(async () => ({ user: { id: USER_ID }, session: { id: "ses_carpool_store_test" } })),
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

describe("carpool store stats, precision preservation, and family-sharing guardrails", () => {
  const fixtures: ReturnType<typeof openDerivedStateDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T02:00:00.000Z"));
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  function createFixture() {
    const fixture = openDerivedStateDatabase();
    fixtures.push(fixture);
    initCarpoolTables(fixture.db);
    fixture.db
      .prepare("UPDATE settings SET settings_json = ? WHERE user_id = ?")
      .run(JSON.stringify({ ...createDefaultAppSettings(), timezone: "Asia/Shanghai", notificationReminderDays: 3 }), USER_ID);
    return fixture;
  }

  it("excludes disabled carpool members from collectible, yourShare deductions, and plan receivables", async () => {
    const { db, env } = createFixture();
    const subCustom = await seedSubscription(env, "sub_disabled_custom", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: false,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", currency: "EUR", customAmount: "10" }],
      }),
    });
    const subEqual = await seedSubscription(env, "sub_disabled_equal", {
      price: "24",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: false,
        splitMode: "equal",
        members: [{ id: "m2", name: "Bob" }],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, amount_cny, created_at, updated_at)
       VALUES
        (?, ?, 'm1', '2026-10-01', 'active', 'monthly', 0, 5, 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm2', '2026-10-01', 'active', 'monthly', 0, 5, 50, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_ID, subCustom.id, USER_ID, subEqual.id);

    const plan = await createCarpoolPlan(env, USER_ID, "停用测试计划");
    await addSubscriptionToPlan(env, USER_ID, plan.id, subCustom.id);
    await addSubscriptionToPlan(env, USER_ID, plan.id, subEqual.id);

    const detail = await getCarpoolPlanDetail(env, USER_ID, plan.id);
    expect(detail).not.toBeNull();
    expect(detail!.stats).toEqual({
      totalCars: 2,
      activeCars: 0,
      emptyCars: 2,
      receivableByCurrency: {},
    });

    const viewCustom = detail!.subscriptions.find((item) => item.id === subCustom.id)!;
    expect(viewCustom.yourShare).toBe(30);
    expect(viewCustom.members[0]?.collectible).toBe(false);

    const viewEqual = detail!.subscriptions.find((item) => item.id === subEqual.id)!;
    expect(viewEqual.yourShare).toBe(24);
    expect(viewEqual.members[0]?.collectible).toBe(false);

    const plans = await listCarpoolPlans(env, USER_ID);
    expect(plans[0]?.stats).toEqual(detail!.stats);
  });

  it("computes equal split from current subscription price without historical amountCny, and restores old values when switching back to custom", async () => {
    const { db, env } = createFixture();
    const sub = await seedSubscription(env, "sub_equal_switch", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m1", name: "Alice", currency: "EUR", customAmount: "10.123456" },
          { id: "m2", name: "Bob", customAmount: "8" },
        ],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, amount_cny, created_at, updated_at)
       VALUES
        (?, ?, 'm1', '2026-10-01', 'active', 'yearly', 0, 5, 720, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm2', '2026-10-01', 'active', 'monthly', 0, 5, 58, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_ID, sub.id, USER_ID, sub.id);

    const plan = await createCarpoolPlan(env, USER_ID, "均摊切换计划");
    await addSubscriptionToPlan(env, USER_ID, plan.id, sub.id);

    // 切到均摊（未编辑金额，不传 customAmount/amountCny）
    const toEqual = await saveCarpoolMembers(env, USER_ID, sub.id, {
      expectedUpdatedAt: sub.updated_at,
      enabled: true,
      splitMode: "equal",
      members: [
        { id: "m1", name: "Alice", expiryDate: "2026-10-01", status: "active", billingCycle: "yearly" },
        { id: "m2", name: "Bob", expiryDate: "2026-10-01", status: "active", billingCycle: "monthly" },
      ],
    });
    expect(toEqual.ok).toBe(true);
    if (!toEqual.ok) return;

    const equalDetail = await getCarpoolPlanDetail(env, USER_ID, plan.id);
    expect(equalDetail!.stats).toEqual({
      totalCars: 1,
      activeCars: 1,
      emptyCars: 0,
      // 30 USD / (2 + 1) = 10 USD * 2 = 20 USD，不套用历史 720/12=60 CNY 或 58 CNY，也不用 EUR 桶
      receivableByCurrency: { USD: 20 },
    });
    const equalView = equalDetail!.subscriptions[0]!;
    expect(equalView.yourShare).toBe(10);
    expect(equalView.members[0]).toMatchObject({
      id: "m1",
      currency: "EUR",
      customAmount: 10.123456,
      amountCny: 720,
      amount: 10,
      monthlyAmountCny: null,
      collectible: true,
    });
    expect(equalView.members[1]).toMatchObject({
      id: "m2",
      customAmount: 8,
      amountCny: 58,
      amount: 10,
      monthlyAmountCny: null,
      collectible: true,
    });

    // 切回自定义（仍不传 customAmount/amountCny），原六位精度与历史 amountCny 完好找回
    const backToCustom = await saveCarpoolMembers(env, USER_ID, sub.id, {
      expectedUpdatedAt: toEqual.updatedAt,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m1", name: "Alice", expiryDate: "2026-10-01", status: "active", billingCycle: "yearly" },
        { id: "m2", name: "Bob", expiryDate: "2026-10-01", status: "active", billingCycle: "monthly" },
      ],
    });
    expect(backToCustom.ok).toBe(true);

    const customDetail = await getCarpoolPlanDetail(env, USER_ID, plan.id);
    expect(customDetail!.stats.receivableByCurrency).toEqual({ CNY: 118 });
    // USD 订阅下含人民币实付（跨币种应收），Worker 无汇率源必须返回 null，不能错减 customAmount
    expect(customDetail!.subscriptions[0]!.yourShare).toBeNull();
    expect(customDetail!.subscriptions[0]!.members[0]).toMatchObject({
      id: "m1",
      currency: "EUR",
      customAmount: 10.123456,
      amountCny: 720,
      monthlyAmountCny: 60,
    });
    const storedApi = toApiSubscription((await getSubscription(env, USER_ID, sub.id))!);
    expect(storedApi.costSharing?.members[0]).toMatchObject({
      id: "m1",
      currency: "EUR",
      customAmount: "10.123456",
    });
  });

  it("preserves 6-decimal customAmount, currency, and original amount_cny or null across contact edits, toggles, and renew-then-save", async () => {
    const { db, env } = createFixture();
    const initial = await seedSubscription(env, "sub_precision", {
      price: "40",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m_with_cny", name: "Alice", currency: "EUR", customAmount: "10.123456" },
          { id: "m_null_cny", name: "Bob", currency: "EUR", customAmount: "8.654321" },
        ],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, wechat, amount_cny, created_at, updated_at)
       VALUES
        (?, ?, 'm_with_cny', '2026-08-05', 'expired', 'monthly', 0, 5, 'old_alice', 72, '2026-07-05T00:00:00.000Z', '2026-07-05T00:00:00.000Z')`,
    ).run(USER_ID, initial.id);

    // 1. 只改微信号，不传 customAmount/amountCny
    const step1 = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m_with_cny", name: "Alice", expiryDate: "2026-08-05", status: "expired", billingCycle: "monthly", wechat: "new_alice" },
        { id: "m_null_cny", name: "Bob", expiryDate: "2026-09-05", status: "active", billingCycle: "monthly", wechat: "new_bob" },
      ],
    });
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;

    // 2. 续费 m_with_cny 后再保存停用开关（仍不传金额）
    const renewed = await renewCarpoolMember(env, USER_ID, initial.id, "m_with_cny", {
      expectedUpdatedAt: step1.updatedAt,
    });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;

    const step2 = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: renewed.updatedAt,
      enabled: false,
      splitMode: "custom",
      members: [
        { id: "m_with_cny", name: "Alice", expiryDate: renewed.newExpiry, status: "active", billingCycle: "monthly", wechat: "new_alice" },
        { id: "m_null_cny", name: "Bob", expiryDate: "2026-09-05", status: "active", billingCycle: "monthly", wechat: "new_bob" },
      ],
    });
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;

    const after = toApiSubscription((await getSubscription(env, USER_ID, initial.id))!);
    expect(after.costSharing?.members).toEqual([
      { id: "m_with_cny", name: "Alice", currency: "EUR", customAmount: "10.123456" },
      { id: "m_null_cny", name: "Bob", currency: "EUR", customAmount: "8.654321" },
    ]);

    const metas = db
      .prepare("SELECT member_id, wechat, amount_cny FROM carpool_member_meta WHERE subscription_id = ? ORDER BY member_id ASC")
      .all(initial.id);
    expect(metas).toEqual([
      { member_id: "m_null_cny", wechat: "new_bob", amount_cny: null },
      { member_id: "m_with_cny", wechat: "new_alice", amount_cny: 72 },
    ]);

    // 3. 显式清零与新增成员，以及显式 amountCny: null 清除原值
    const step3 = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: step2.updatedAt,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m_with_cny", name: "Alice", customAmount: 0, amountCny: 0 },
        { id: "m_null_cny", name: "Bob", customAmount: 10, amountCny: 76 },
        { name: "Charlie", customAmount: 5, amountCny: 36 },
      ],
    });
    expect(step3.ok).toBe(true);
    if (!step3.ok) return;

    const afterExplicit = toApiSubscription((await getSubscription(env, USER_ID, initial.id))!);
    expect(afterExplicit.costSharing?.members).toHaveLength(3);
    expect(afterExplicit.costSharing?.members[0]).toMatchObject({ id: "m_with_cny", currency: "EUR", customAmount: "0" });
    expect(afterExplicit.costSharing?.members[1]).toMatchObject({ id: "m_null_cny", currency: "EUR", customAmount: "10" });
    expect(afterExplicit.costSharing?.members[2]).toMatchObject({ name: "Charlie", customAmount: "5" });

    const metasAfter = db
      .prepare("SELECT member_id, amount_cny FROM carpool_member_meta WHERE subscription_id = ? ORDER BY member_id ASC")
      .all(initial.id) as Array<{ member_id: string; amount_cny: number | null }>;
    expect(metasAfter.find((m) => m.member_id === "m_with_cny")?.amount_cny).toBe(0);
    expect(metasAfter.find((m) => m.member_id === "m_null_cny")?.amount_cny).toBe(76);
    expect(metasAfter.find((m) => m.member_id !== "m_with_cny" && m.member_id !== "m_null_cny")?.amount_cny).toBe(36);
  });

  it("prevents a stale carpool draft from overwriting family-sharing amount edits and preserves them after reload", async () => {
    const { db, env } = createFixture();
    const initial = await seedSubscription(env, "sub_family_edit", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", currency: "EUR", customAmount: "10" }],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, wechat, amount_cny, created_at, updated_at)
       VALUES (?, ?, 'm1', 'wx_1', 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_ID, initial.id);

    const draftVersion = initial.updated_at;

    // 家庭共享侧修改成员金额为 15.654321 EUR
    const patchRes = await updateSubscription(
      new Request(`https://renewlet.test/api/app/subscriptions/${initial.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          costSharing: {
            enabled: true,
            splitMode: "custom",
            members: [{ id: "m1", name: "Alice", currency: "EUR", customAmount: "15.654321" }],
          },
        }),
      }),
      env,
      initial.id,
    );
    expect(patchRes.status).toBe(200);

    // 旧拼车草稿（携旧版本）保存或续费均返回 conflict，不能覆盖家庭共享新金额
    const staleSave = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: draftVersion,
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Alice", customAmount: 9.47, amountCny: 72, wechat: "wx_stale" }],
    });
    expect(staleSave).toMatchObject({ ok: false, reason: "conflict" });

    const staleRenew = await renewCarpoolMember(env, USER_ID, initial.id, "m1", {
      expectedUpdatedAt: draftVersion,
    });
    expect(staleRenew).toMatchObject({ ok: false, reason: "conflict" });

    // 重新加载最新视图后，仅改微信号保存（省略金额），家庭共享 15.654321 EUR 原样保留
    const latestView = (await listActiveSubscriptions(env, USER_ID)).find((item) => item.id === initial.id)!;
    const freshSave = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: latestView.updatedAt,
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Alice", wechat: "wx_fresh" }],
    });
    expect(freshSave.ok).toBe(true);

    const finalSub = toApiSubscription((await getSubscription(env, USER_ID, initial.id))!);
    expect(finalSub.costSharing?.members[0]).toEqual({
      id: "m1",
      name: "Alice",
      currency: "EUR",
      customAmount: "15.654321",
    });
  });

  it("disables family collectionReminder while keeping reminderDays on carpool disable, and does not auto-reopen it on re-enable", async () => {
    const { env } = createFixture();
    const initial = await seedSubscription(env, "sub_reminder_toggle", {
      start_date: "2026-07-01",
      next_billing_date: "2026-09-01",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 5 },
        members: [{ id: "m1", name: "Alice", joinedDate: "2026-07-10", customAmount: "10" }],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-05",
    });

    const initialViews = await listActiveSubscriptions(env, USER_ID);
    expect(initialViews.find((item) => item.id === initial.id)?.collectionReminderEnabled).toBe(true);

    // 关闭拼车 -> 家庭收款提醒置 false，保留 reminderDays=5，清镜像
    const disabled = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: initial.updated_at,
      enabled: false,
      splitMode: "custom",
      members: [{ id: "m1", name: "Alice" }],
    });
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;

    const afterDisable = await getSubscription(env, USER_ID, initial.id);
    expect(afterDisable!.cost_sharing_collection_reminder_enabled).toBe(0);
    expect(afterDisable!.cost_sharing_next_collection_reminder_date).toBeNull();
    expect(toApiSubscription(afterDisable!).costSharing?.collectionReminder).toEqual({
      enabled: false,
      reminderDays: 5,
    });

    // 重新启用拼车 -> 不擅自重开家庭收款提醒，仍保持 enabled=false 且保留 reminderDays=5
    const reEnabled = await saveCarpoolMembers(env, USER_ID, initial.id, {
      expectedUpdatedAt: disabled.updatedAt,
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Alice" }],
    });
    expect(reEnabled.ok).toBe(true);

    const afterReEnable = await getSubscription(env, USER_ID, initial.id);
    expect(afterReEnable!.cost_sharing_collection_reminder_enabled).toBe(0);
    expect(afterReEnable!.cost_sharing_next_collection_reminder_date).toBeNull();
    expect(toApiSubscription(afterReEnable!).costSharing?.collectionReminder).toEqual({
      enabled: false,
      reminderDays: 5,
    });
    const reEnabledViews = await listActiveSubscriptions(env, USER_ID);
    expect(reEnabledViews.find((item) => item.id === initial.id)?.collectionReminderEnabled).toBe(false);
  });

  it("returns null yourShare for cross-currency and CNY-paid foreign subscriptions while preserving exact same-currency and zero-CNY yourShare", async () => {
    const { db, env } = createFixture();
    // 1. 30 USD 订阅 - 10 EUR 车友（无实付人民币）：跨币种不能直接算成 20 USD，返回 null
    const subCrossEur = await seedSubscription(env, "sub_cross_eur", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m_eur", name: "Alice", currency: "EUR", customAmount: "10" }],
      }),
    });

    // 2. 30 USD 订阅 - 实付 72 CNY（即使成员币种为 USD/未设置，自定义模式仍以人民币实付口径为准 -> 跨币种 null）
    const subUsdWithCny = await seedSubscription(env, "sub_usd_with_cny", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m_cny", name: "Bob", currency: "USD", customAmount: "10" }],
      }),
    });

    // 3. 30 USD 订阅 - 实付 0 CNY（优先 monthlyAmountCny=0，不回落扣 customAmount=10 -> yourShare=30）
    const subUsdZeroCny = await seedSubscription(env, "sub_usd_zero_cny", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m_zero", name: "Charlie", currency: "EUR", customAmount: "10" }],
      }),
    });

    // 4. 100 CNY 订阅 - 两位成员均有实付人民币（72 与 0，覆盖历史 EUR customAmount）：同币种 CNY，直接算得 28 CNY
    const subCnyPaid = await seedSubscription(env, "sub_cny_paid", {
      price: "100",
      currency: "CNY",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m_cny_72", name: "Dave", currency: "EUR", customAmount: "10" },
          { id: "m_cny_0", name: "Eve", currency: "EUR", customAmount: "10" },
        ],
      }),
    });

    // 5. 30 USD 订阅 - 同币种 USD 应收 + 暂停/过期的 EUR 车友（非 collectible 不触发跨币种）-> 30 - 12 - 8 = 10 USD
    const subSameUsd = await seedSubscription(env, "sub_same_usd", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m_usd_1", name: "Frank", customAmount: "12" },
          { id: "m_usd_2", name: "Grace", currency: "USD", customAmount: "8" },
          { id: "m_eur_paused", name: "Heidi", currency: "EUR", customAmount: "10" },
          { id: "m_eur_expired", name: "Ivan", currency: "EUR", customAmount: "10" },
        ],
      }),
    });

    // 6. 30 USD 订阅 - 同币种超额分摊（40 USD），下限为 0
    const subOverCovered = await seedSubscription(env, "sub_same_over", {
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m_over", name: "Judy", currency: "USD", customAmount: "40" }],
      }),
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, expiry_date, status, billing_cycle, auto_calc_expiry, reminder_days, amount_cny, created_at, updated_at)
       VALUES
        (?, ?, 'm_eur', '2026-10-01', 'active', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_cny', '2026-10-01', 'active', 'monthly', 0, 5, 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_zero', '2026-10-01', 'active', 'monthly', 0, 5, 0, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_cny_72', '2026-10-01', 'active', 'monthly', 0, 5, 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_cny_0', '2026-10-01', 'active', 'monthly', 0, 5, 0, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_usd_1', '2026-10-01', 'active', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_usd_2', '2026-10-01', 'active', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_eur_paused', '2026-10-01', 'paused', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_eur_expired', '2026-08-01', 'active', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
        (?, ?, 'm_over', '2026-10-01', 'active', 'monthly', 0, 5, NULL, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(
      USER_ID, subCrossEur.id,
      USER_ID, subUsdWithCny.id,
      USER_ID, subUsdZeroCny.id,
      USER_ID, subCnyPaid.id,
      USER_ID, subCnyPaid.id,
      USER_ID, subSameUsd.id,
      USER_ID, subSameUsd.id,
      USER_ID, subSameUsd.id,
      USER_ID, subSameUsd.id,
      USER_ID, subOverCovered.id,
    );

    const plan = await createCarpoolPlan(env, USER_ID, "跨币种份额回归计划");
    for (const sub of [subCrossEur, subUsdWithCny, subUsdZeroCny, subCnyPaid, subSameUsd, subOverCovered]) {
      await addSubscriptionToPlan(env, USER_ID, plan.id, sub.id);
    }

    const detail = await getCarpoolPlanDetail(env, USER_ID, plan.id);
    expect(detail).not.toBeNull();
    expect(detail!.stats).toEqual({
      totalCars: 6,
      activeCars: 6,
      emptyCars: 0,
      receivableByCurrency: {
        EUR: 10,
        CNY: 144,
        USD: 60,
      },
    });

    const byId = new Map(detail!.subscriptions.map((item) => [item.id, item]));
    expect(byId.get(subCrossEur.id)?.yourShare).toBeNull();
    expect(byId.get(subUsdWithCny.id)?.yourShare).toBeNull();
    expect(byId.get(subUsdZeroCny.id)?.yourShare).toBe(30);
    expect(byId.get(subCnyPaid.id)?.yourShare).toBe(28);
    expect(byId.get(subSameUsd.id)?.yourShare).toBe(10);
    expect(byId.get(subOverCovered.id)?.yourShare).toBe(0);

    // listActiveSubscriptions 与计划详情保持一致口径
    const activeList = new Map((await listActiveSubscriptions(env, USER_ID)).map((item) => [item.id, item.yourShare]));
    expect(activeList.get(subCrossEur.id)).toBeNull();
    expect(activeList.get(subUsdWithCny.id)).toBeNull();
    expect(activeList.get(subUsdZeroCny.id)).toBe(30);
    expect(activeList.get(subCnyPaid.id)).toBe(28);
    expect(activeList.get(subSameUsd.id)).toBe(10);
    expect(activeList.get(subOverCovered.id)).toBe(0);
  });
});
