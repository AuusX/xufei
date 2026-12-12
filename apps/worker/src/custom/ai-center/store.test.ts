/**
 * AI 中心 D1/SQLite 存储层测试：
 * 懒建表、初始状态、全状态/多计划订阅只读聚合（无重复计费）、隐私脱敏、
 * 批量 >100 关联（验证不触碰 D1 100 绑定参数上限）、删除订阅无残留、并发乐观锁回滚与只读隔离。
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import {
  insertSubscriptionStatement,
  NOW,
  openDerivedStateDatabase,
  subscriptionRow,
  USER_ID as USER_A,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { addSubscriptionToPlan, createCarpoolPlan } from "../carpool/store";
import { DEFAULT_AI_CENTER_PLATFORMS } from "./contract";
import { getAiCenterState, saveAiCenterState } from "./store";

const USER_B = "usr_ai_center_second";

function addUser(db: DatabaseSync, userId: string): void {
  const iso = NOW.toISOString();
  db.prepare("INSERT INTO users (id) VALUES (?)").run(userId);
  db.prepare(
    `INSERT INTO subscription_user_stats
      (user_id, total_count, trial_count, active_count, expired_count, paused_count, cancelled_count, created_at, updated_at)
     VALUES (?, 0, 0, 0, 0, 0, 0, ?, ?)`,
  ).run(userId, iso, iso);
  db.prepare(
    `INSERT INTO subscription_scheduler_state
      (user_id, auto_renew_count, repeat_reminder_count, last_auto_renew_local_date,
       next_auto_renew_check_at_utc, next_daily_notification_due_at_utc, next_repeat_notification_due_at_utc,
       created_at, updated_at)
     VALUES (?, 0, 0, '', NULL, NULL, NULL, ?, ?)`,
  ).run(userId, iso, iso);
  db.prepare("INSERT INTO settings (user_id, settings_json) VALUES (?, ?)").run(
    userId,
    JSON.stringify(createDefaultAppSettings()),
  );
}

async function seedSubscription(
  env: Env,
  userId: string,
  id: string,
  overrides: Partial<SubscriptionRow> = {},
): Promise<SubscriptionRow> {
  const settings = createDefaultAppSettings();
  const row = subscriptionRow(id, { user_id: userId, ...overrides });
  const derived = subscriptionDerivedMutationPlan(env, { before: null, after: row, kind: "create" }, settings, NOW);
  await env.DB.batch([...derived.beforeFact, insertSubscriptionStatement(env, row), ...derived.afterFact]);
  return row;
}

describe("ai-center store", () => {
  const fixtures: ReturnType<typeof openDerivedStateDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  function setup() {
    const fixture = openDerivedStateDatabase();
    fixtures.push(fixture);
    addUser(fixture.db, USER_B);
    return fixture;
  }

  it("lazily creates tables and returns default platforms, revision 0, and empty links on fresh DB", async () => {
    const { env } = setup();
    const state = await getAiCenterState(env, USER_A);
    expect(state.revision).toBe(0);
    expect(state.platforms).toEqual(DEFAULT_AI_CENTER_PLATFORMS);
    expect(state.links).toEqual([]);
    expect(state.subscriptions).toEqual([]);
  });

  it("aggregates all subscription statuses, deduplicates multi-plan subs, computes monthly price, strips privacy, and omits raw notes", async () => {
    const { db, env } = setup();

    // 1. 活跃年付拼车订阅：同时属于两个真实计划 + 一个已删计划的孤儿映射
    const activeAnnual = await seedSubscription(env, USER_A, "sub_claude", {
      name: "Claude Max 20x",
      price: "240",
      currency: "USD",
      billing_cycle: "annual",
      status: "active",
      payment_method: "招行 Visa 尾号 8848",
      website: "https://claude.ai",
      notes: "内部敏感备注：登录密码不要泄露，联系邮箱 secret@example.com",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [
          { id: "m1", name: "Alice", note: "私密微信备注", customAmount: "10" },
          { id: "m2", name: "Bob", note: "别透传", currency: "EUR", customAmount: "5" },
        ],
      }),
    });
    // 2. 暂停的自用固定服务期一次性订阅（未加入任何计划）
    await seedSubscription(env, USER_A, "sub_paused", {
      name: "DeepSeek API 套餐",
      price: "120",
      currency: "CNY",
      billing_cycle: "one-time",
      one_time_term_count: 12,
      one_time_term_unit: "month",
      status: "paused",
      payment_method: "Visa 4111 1111 1111 4242",
      website: "https://platform.deepseek.com",
      notes: "2026年续费",
    });
    // 3. 已过期未关联订阅
    await seedSubscription(env, USER_A, "sub_expired", {
      name: "OpenCode Zen",
      price: "20",
      currency: "USD",
      billing_cycle: "monthly",
      status: "expired",
      website: "https://opencode.ai",
    });
    // 4. 用户 B 的订阅不能出现在用户 A 视图中
    await seedSubscription(env, USER_B, "sub_user_b", { name: "ChatGPT Pro B" });

    const plan1 = await createCarpoolPlan(env, USER_A, "AI 主力车队");
    vi.advanceTimersByTime(1000);
    const plan2 = await createCarpoolPlan(env, USER_A, "备用车队");
    await addSubscriptionToPlan(env, USER_A, plan1.id, activeAnnual.id);
    await addSubscriptionToPlan(env, USER_A, plan2.id, activeAnnual.id);

    // 写入孤儿计划映射（计划不存在）与拼车 overlay/车辆 meta
    db.prepare(
      `INSERT INTO carpool_plan_subscription (user_id, plan_id, subscription_id, created_at)
       VALUES (?, 'ghost_plan_id', ?, '2026-08-01T00:00:00.000Z')`,
    ).run(USER_A, activeAnnual.id);
    db.prepare(
      `INSERT INTO carpool_subscription_meta (user_id, subscription_id, account, card_last4, created_at, updated_at)
       VALUES (?, ?, 'claude-car@example.com', '0042', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_A, activeAnnual.id);
    db.prepare(
      `INSERT INTO carpool_member_meta
         (user_id, subscription_id, member_id, status, billing_cycle, wechat, email, amount_cny, created_at, updated_at)
       VALUES (?, ?, 'm1', 'active', 'monthly', 'wx_private_alice', 'alice@private.com', 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_A, activeAnnual.id);

    const state = await getAiCenterState(env, USER_A);
    // 每个订阅只出现一次，包含 active / paused / expired，不含 User B
    expect(state.subscriptions.map((s) => s.id).sort()).toEqual(["sub_claude", "sub_expired", "sub_paused"]);

    const claude = state.subscriptions.find((s) => s.id === "sub_claude")!;
    expect(claude.price).toBe(20); // 240 / 12 月均
    expect(claude.billingCycle).toBe("annual");
    expect(claude.oneTimeTermCount).toBeNull();
    expect(claude.oneTimeTermUnit).toBeNull();
    expect(claude.account).toBe("claude-car@example.com");
    expect(claude.cardLast4).toBe("0042");
    expect(claude.paymentMethod).toBe("招行 Visa 尾号 8848");
    expect(claude.website).toBe("https://claude.ai");
    expect(claude.yourShare).toBeNull(); // USD 订阅含 CNY 与 EUR 成员应收，按拼车口径返回 null
    // 仅包含真实存在的两个计划，不含 ghost_plan_id
    expect(claude.plans).toEqual([
      { id: plan1.id, name: "AI 主力车队" },
      { id: plan2.id, name: "备用车队" },
    ]);
    // 原始 notes 不返回
    expect("notes" in claude).toBe(false);
    // 成员微信、邮箱、备注被脱敏，金额字段保留
    expect(claude.members).toHaveLength(2);
    expect(claude.members[0]).toMatchObject({
      id: "m1",
      name: "Alice",
      amount: 10,
      amountCny: 72,
      monthlyAmountCny: 72,
      collectible: true,
      wechat: null,
      email: null,
    });
    expect("note" in claude.members[0]!).toBe(false);
    expect(JSON.stringify(claude)).not.toContain("wx_private_alice");
    expect(JSON.stringify(claude)).not.toContain("alice@private.com");
    expect(JSON.stringify(claude)).not.toContain("私密微信备注");
    expect(JSON.stringify(claude)).not.toContain("内部敏感备注");

    expect(claude.hints).toEqual({
      email: "claude-car@example.com",
      cardName: "招行 Visa",
      cardLast4: "0042",
      platformId: "claude",
      plan: "Max 20x",
    });

    const paused = state.subscriptions.find((s) => s.id === "sub_paused")!;
    expect(paused.status).toBe("paused");
    expect(paused.price).toBe(10); // 120 / 12 月均
    expect(paused.oneTimeTermCount).toBe(12);
    expect(paused.oneTimeTermUnit).toBe("month");
    expect(paused.plans).toEqual([]);
    // 完整卡号在出站时被脱敏，不返回完整卡号
    expect(paused.paymentMethod).toBe("Visa ••••4242");
    expect(paused.hints.cardLast4).toBeNull();
    expect(paused.hints.platformId).toBe("deepseek");
    expect(paused.hints.plan).toBe("API");

    const expired = state.subscriptions.find((s) => s.id === "sub_expired")!;
    expect(expired.status).toBe("expired");
    expect(expired.plans).toEqual([]);
    expect(expired.hints.platformId).toBe("opencode");
    expect(expired.hints.plan).toBe("Zen");
  });

  it("round-trips platforms order, UUID ids, links metadata, hides deleted subscriptions, and never mutates subscriptions or carpool", async () => {
    const { db, env } = setup();
    const sub1 = await seedSubscription(env, USER_A, "sub_1", { name: "Claude Pro" });
    const sub2 = await seedSubscription(env, USER_A, "sub_2", { name: "ChatGPT Plus" });
    const plan = await createCarpoolPlan(env, USER_A, "保留计划");
    await addSubscriptionToPlan(env, USER_A, plan.id, sub1.id);

    const customPlatformId = "550e8400-e29b-41d4-a716-446655440000";
    const saved = await saveAiCenterState(env, USER_A, {
      revision: 0,
      platforms: [
        { id: customPlatformId, name: "自建聚合", pinned: true },
        { id: "claude", name: "Claude", pinned: false },
      ],
      links: [
        {
          subscriptionId: sub1.id,
          platformId: "claude",
          alias: "主力号",
          email: "main@example.com",
          cardName: "招行 Visa",
          cardLast4: "0042",
          plan: "Pro",
          loginMethod: "邮箱密码",
          usage: "日常编码",
          accountStatus: "normal",
        },
        {
          subscriptionId: sub2.id,
          platformId: customPlatformId,
          alias: "",
          cardLast4: "",
          accountStatus: undefined,
        },
      ],
    });
    expect(saved).toEqual({ ok: true, revision: 1 });

    const state1 = await getAiCenterState(env, USER_A);
    expect(state1.revision).toBe(1);
    expect(state1.platforms).toEqual([
      { id: customPlatformId, name: "自建聚合", pinned: true },
      { id: "claude", name: "Claude", pinned: false },
    ]);
    expect(state1.links).toEqual([
      {
        subscriptionId: sub1.id,
        platformId: "claude",
        alias: "主力号",
        email: "main@example.com",
        cardName: "招行 Visa",
        cardLast4: "0042",
        plan: "Pro",
        loginMethod: "邮箱密码",
        usage: "日常编码",
        accountStatus: "normal",
      },
      {
        subscriptionId: sub2.id,
        platformId: customPlatformId,
      },
    ]);

    // 订阅在上游被删除后，GET 不再残留该订阅及其关联
    db.prepare("DELETE FROM subscriptions WHERE id = ?").run(sub2.id);
    const stateAfterDelete = await getAiCenterState(env, USER_A);
    expect(stateAfterDelete.subscriptions.map((s) => s.id)).toEqual([sub1.id]);
    expect(stateAfterDelete.links.map((l) => l.subscriptionId)).toEqual([sub1.id]);

    // 清空全部关联与平台：不回退为默认平台，也绝不删原订阅或拼车计划
    const cleared = await saveAiCenterState(env, USER_A, {
      revision: 1,
      platforms: [],
      links: [],
    });
    expect(cleared).toEqual({ ok: true, revision: 2 });

    const stateCleared = await getAiCenterState(env, USER_A);
    expect(stateCleared.revision).toBe(2);
    expect(stateCleared.platforms).toEqual([]);
    expect(stateCleared.links).toEqual([]);
    expect(stateCleared.subscriptions.map((s) => s.id)).toEqual([sub1.id]);
    expect(stateCleared.subscriptions[0]?.plans).toEqual([{ id: plan.id, name: "保留计划" }]);
  });

  it("supports >100 subscriptions and links without hitting D1 100-bound-parameter limit or truncation", async () => {
    const { env } = setup();
    const total = 135;
    const subIds: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const id = `sub_bulk_${String(i).padStart(3, "0")}`;
      subIds.push(id);
      await seedSubscription(env, USER_A, id, {
        name: `Claude Pro #${i}`,
        next_billing_date: "2026-09-15",
      });
    }

    const saved = await saveAiCenterState(env, USER_A, {
      revision: 0,
      platforms: [...DEFAULT_AI_CENTER_PLATFORMS],
      links: subIds.map((subscriptionId, idx) => ({
        subscriptionId,
        platformId: "claude",
        alias: `账号 ${idx}`,
        cardLast4: String(1000 + idx),
        accountStatus: idx % 2 === 0 ? "normal" : "backup",
      })),
    });
    expect(saved).toEqual({ ok: true, revision: 1 });

    const state = await getAiCenterState(env, USER_A);
    expect(state.subscriptions).toHaveLength(total);
    expect(state.links).toHaveLength(total);
    expect(state.links[0]).toMatchObject({ subscriptionId: "sub_bulk_000", alias: "账号 0", cardLast4: "1000" });
    expect(state.links[total - 1]).toMatchObject({
      subscriptionId: "sub_bulk_134",
      alias: "账号 134",
      cardLast4: "1134",
    });
  });

  it("rolls back atomically on concurrent revision conflict and concurrent subscription deletion", async () => {
    const { db, env } = setup();
    const sub1 = await seedSubscription(env, USER_A, "sub_race_1", { name: "Claude Pro" });
    const sub2 = await seedSubscription(env, USER_A, "sub_race_2", { name: "ChatGPT Plus" });

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [{ subscriptionId: sub1.id, platformId: "claude", alias: "v1" }],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 场景 1：预检查通过后、batch 执行前发生并发更新（revision 被抢先推到 2）-> batch 整体回滚，返回 conflict
    const originalBatch = env.DB.batch.bind(env.DB);
    let injectedConflict = false;
    const racingEnv: Env = {
      ...env,
      DB: {
        prepare: env.DB.prepare.bind(env.DB),
        batch: async (statements: D1PreparedStatement[]) => {
          if (!injectedConflict) {
            injectedConflict = true;
            db.prepare(`UPDATE ai_center_state SET revision = 2 WHERE user_id = ?`).run(USER_A);
          }
          return originalBatch(statements);
        },
      } as unknown as D1Database,
    };

    const conflictResult = await saveAiCenterState(racingEnv, USER_A, {
      revision: 1,
      platforms: [{ id: "chatgpt", name: "ChatGPT", pinned: true }],
      links: [{ subscriptionId: sub2.id, platformId: "chatgpt", alias: "should-rollback" }],
    });
    expect(conflictResult).toEqual({ ok: false, reason: "conflict", currentRevision: 2 });

    // 验证无任何部分写入：原平台与关联仍为 v1
    const afterConflict = await getAiCenterState(env, USER_A);
    expect(afterConflict.revision).toBe(2);
    expect(afterConflict.platforms).toEqual([{ id: "claude", name: "Claude", pinned: false }]);
    expect(afterConflict.links).toEqual([{ subscriptionId: sub1.id, platformId: "claude", alias: "v1" }]);

    // 场景 2：预检查通过后、batch 执行前订阅被并发删除 -> ownership guard 回滚，返回 subscription_not_found
    let injectedDelete = false;
    const deletingEnv: Env = {
      ...env,
      DB: {
        prepare: env.DB.prepare.bind(env.DB),
        batch: async (statements: D1PreparedStatement[]) => {
          if (!injectedDelete) {
            injectedDelete = true;
            db.prepare(`DELETE FROM subscriptions WHERE id = ?`).run(sub2.id);
          }
          return originalBatch(statements);
        },
      } as unknown as D1Database,
    };

    const deleteRaceResult = await saveAiCenterState(deletingEnv, USER_A, {
      revision: 2,
      platforms: [{ id: "chatgpt", name: "ChatGPT", pinned: true }],
      links: [{ subscriptionId: sub2.id, platformId: "chatgpt", alias: "should-rollback" }],
    });
    expect(deleteRaceResult).toEqual({ ok: false, reason: "subscription_not_found" });

    // revision 与原平台/关联保持原样（无部分写）
    const afterDeleteRace = await getAiCenterState(env, USER_A);
    expect(afterDeleteRace.revision).toBe(2);
    expect(afterDeleteRace.platforms).toEqual([{ id: "claude", name: "Claude", pinned: false }]);
    expect(afterDeleteRace.links).toEqual([{ subscriptionId: sub1.id, platformId: "claude", alias: "v1" }]);
  });
});
