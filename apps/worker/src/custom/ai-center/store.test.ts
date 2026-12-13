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
  subscriptionRow,
  USER_ID as USER_A,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { addSubscriptionToPlan, createCarpoolPlan } from "../carpool/store";
import { DEFAULT_AI_CENTER_PLATFORMS } from "./contract";
import { ensureAiCenterSchema } from "./schema";
import { getAiCenterState, saveAiCenterState } from "./store";
import { BatchSelectD1Database, openAiCenterTestDatabase } from "./test-support";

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
  const fixtures: ReturnType<typeof openAiCenterTestDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  function setup() {
    const fixture = openAiCenterTestDatabase();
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
    expect(state.planPrices).toEqual([]);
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

  it("reads revision, platforms, links, and subscriptions in one D1 batch snapshot without mixing concurrent writes", async () => {
    const { db, env } = setup();
    const sub1 = await seedSubscription(env, USER_A, "sub_snap_1", { name: "Claude Pro" });
    const sub2 = await seedSubscription(env, USER_A, "sub_snap_2", { name: "ChatGPT Plus" });

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [{ subscriptionId: sub1.id, platformId: "claude", alias: "v1" }],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 若 GET 仍拆成多次独立 prepare().first()/all()，并发写会插入两次读之间导致混合新旧状态；
    // 改为单次 D1 batch 后，整批在同一事务内原子读取，写入只能发生在 batch 之前或之后。
    const originalBatch = env.DB.batch.bind(env.DB);
    const readBatchSizes: number[] = [];
    let standaloneReadQueries = 0;
    let countingReads = false;
    let triggerConcurrentWrite = false;

    const observedEnv: Env = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          const stmt = env.DB.prepare(sql);
          const isSnapshotTable = /\b(?:ai_center_(?:state|platform|link|plan_price)|subscriptions)\b/i.test(sql);
          if (!isSnapshotTable) return stmt;
          const wrap = (target: D1PreparedStatement) => ({
            __raw: target,
            bind: (...values: unknown[]) => wrap(target.bind(...values)),
            all: (...args: unknown[]) => {
              if (countingReads) standaloneReadQueries += 1;
              return (target.all as (...a: unknown[]) => Promise<D1Result>)(...args);
            },
            first: (...args: unknown[]) => {
              if (countingReads) standaloneReadQueries += 1;
              return (target.first as (...a: unknown[]) => Promise<unknown>)(...args);
            },
            run: (...args: unknown[]) => (target.run as (...a: unknown[]) => Promise<D1Result>)(...args),
          });
          return wrap(stmt);
        },
        batch: async (statements: Array<{ __raw?: D1PreparedStatement } & D1PreparedStatement>) => {
          const rawStatements = statements.map((s) => s.__raw ?? s);
          if (countingReads) readBatchSizes.push(rawStatements.length);
          const results = await originalBatch(rawStatements);
          if (triggerConcurrentWrite) {
            triggerConcurrentWrite = false;
            // 紧随读 batch 之后立刻发生并发写入推到 v2，不得污染本次已读取的 v1 快照
            await saveAiCenterState(env, USER_A, {
              revision: 1,
              platforms: [{ id: "chatgpt", name: "ChatGPT", pinned: true }],
              links: [{ subscriptionId: sub2.id, platformId: "chatgpt", alias: "v2" }],
            });
          }
          return results;
        },
      } as unknown as D1Database,
    };

    // 先完成 observedEnv 实例的建表缓存预热，确保接下来统计的 batch 调用仅对应 GET 快照读
    await getAiCenterState(observedEnv, USER_A);
    countingReads = true;
    triggerConcurrentWrite = true;

    const snapshotV1 = await getAiCenterState(observedEnv, USER_A);
    countingReads = false;
    expect(standaloneReadQueries).toBe(0);
    expect(readBatchSizes).toEqual([6]);
    expect(snapshotV1.revision).toBe(1);
    expect(snapshotV1.platforms).toEqual([{ id: "claude", name: "Claude", pinned: false }]);
    expect(snapshotV1.links).toEqual([{ subscriptionId: sub1.id, platformId: "claude", alias: "v1" }]);

    // 并发读写验证：GET 与 PUT 同时发起时，读取结果要么是完整 v2，要么是完整 v3，绝不混合
    const [concurrentRead, concurrentWrite] = await Promise.all([
      getAiCenterState(env, USER_A),
      saveAiCenterState(env, USER_A, {
        revision: 2,
        platforms: [{ id: "deepseek", name: "DeepSeek", pinned: false }],
        links: [{ subscriptionId: sub1.id, platformId: "deepseek", alias: "v3" }],
      }),
    ]);
    expect(concurrentWrite).toEqual({ ok: true, revision: 3 });
    if (concurrentRead.revision === 2) {
      expect(concurrentRead.platforms).toEqual([{ id: "chatgpt", name: "ChatGPT", pinned: true }]);
      expect(concurrentRead.links).toEqual([{ subscriptionId: sub2.id, platformId: "chatgpt", alias: "v2" }]);
    } else {
      expect(concurrentRead.revision).toBe(3);
      expect(concurrentRead.platforms).toEqual([{ id: "deepseek", name: "DeepSeek", pinned: false }]);
      expect(concurrentRead.links).toEqual([{ subscriptionId: sub1.id, platformId: "deepseek", alias: "v3" }]);
    }

    const snapshotV3 = await getAiCenterState(env, USER_A);
    expect(snapshotV3.revision).toBe(3);
    expect(snapshotV3.platforms).toEqual([{ id: "deepseek", name: "DeepSeek", pinned: false }]);
    expect(snapshotV3.links).toEqual([{ subscriptionId: sub1.id, platformId: "deepseek", alias: "v3" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("physically cascades deletes on subscription and user removal while preserving isolation and FK integrity", async () => {
    const { db, env } = setup();
    const subA1 = await seedSubscription(env, USER_A, "sub_fk_a1", { name: "Claude Pro A1" });
    const subA2 = await seedSubscription(env, USER_A, "sub_fk_a2", { name: "ChatGPT Plus A2" });
    const subB1 = await seedSubscription(env, USER_B, "sub_fk_b1", { name: "Gemini Pro B1" });

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [
          { id: "claude", name: "Claude", pinned: false },
          { id: "chatgpt", name: "ChatGPT", pinned: false },
        ],
        links: [
          { subscriptionId: subA1.id, platformId: "claude", email: "user-a1@example.invalid" },
          { subscriptionId: subA2.id, platformId: "chatgpt", email: "user-a2@example.invalid" },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    expect(
      await saveAiCenterState(env, USER_B, {
        revision: 0,
        platforms: [{ id: "gemini", name: "Gemini", pinned: true }],
        links: [{ subscriptionId: subB1.id, platformId: "gemini", email: "user-b1@example.invalid" }],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 1. 删除单个订阅：物理级联删除该订阅的 ai_center_link（含邮箱），不波及同用户其他订阅与 User B
    db.prepare("DELETE FROM subscriptions WHERE id = ?").run(subA1.id);
    expect(
      db.prepare("SELECT COUNT(*) AS c FROM ai_center_link WHERE subscription_id = ?").get(subA1.id),
    ).toEqual({ c: 0 });
    expect(
      db.prepare("SELECT email FROM ai_center_link WHERE user_id = ? ORDER BY subscription_id").all(USER_A),
    ).toEqual([{ email: "user-a2@example.invalid" }]);
    expect(
      db.prepare("SELECT email FROM ai_center_link WHERE user_id = ?").all(USER_B),
    ).toEqual([{ email: "user-b1@example.invalid" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // 2. 注销用户 A：物理级联删除用户 A 的 state / platform / link，用户 B 完整保留
    db.prepare("DELETE FROM users WHERE id = ?").run(USER_A);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_state WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_platform WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_link WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });

    const stateB = await getAiCenterState(env, USER_B);
    expect(stateB.revision).toBe(1);
    expect(stateB.platforms).toEqual([{ id: "gemini", name: "Gemini", pinned: true }]);
    expect(stateB.links).toEqual([
      { subscriptionId: subB1.id, platformId: "gemini", email: "user-b1@example.invalid" },
    ]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("runs only additive idempotent DDL on first and repeated initialization, preserves existing data, caches per DB, and retries after failure", async () => {
    const { db, env } = setup();
    const subA = await seedSubscription(env, USER_A, "sub_init_a", { name: "Claude Pro" });

    const createObservedEnv = (options?: { failFirstBatch?: boolean }) => {
      const backing = new BatchSelectD1Database(db);
      const preparedSql: string[] = [];
      let batchCalls = 0;
      let shouldFail = options?.failFirstBatch ?? false;
      const observedEnv: Env = {
        ...env,
        DB: {
          prepare: (sql: string) => {
            preparedSql.push(sql);
            return backing.prepare(sql);
          },
          batch: async (statements: Parameters<BatchSelectD1Database["batch"]>[0]) => {
            batchCalls += 1;
            if (shouldFail) {
              shouldFail = false;
              throw new Error("transient D1 schema init failure");
            }
            return backing.batch(statements);
          },
        } as unknown as D1Database,
      };
      return {
        observedEnv,
        preparedSql,
        getBatchCalls: () => batchCalls,
      };
    };

    const assertAdditiveOnlyDdl = (sqlList: readonly string[]) => {
      expect(sqlList).toHaveLength(8);
      for (const sql of sqlList) {
        expect(sql).toMatch(/^\s*CREATE\s+(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i);
        expect(sql).not.toMatch(/\b(?:DROP|ALTER|RENAME|sqlite_master)\b/i);
      }
    };

    // 1. 首次初始化失败时清除 WeakMap 缓存，后续调用可重试且仅执行纯增量 DDL
    const first = createObservedEnv({ failFirstBatch: true });
    await expect(ensureAiCenterSchema(first.observedEnv)).rejects.toThrow("transient D1 schema init failure");
    expect(first.getBatchCalls()).toBe(1);
    assertAdditiveOnlyDdl(first.preparedSql);

    first.preparedSql.length = 0;
    await ensureAiCenterSchema(first.observedEnv);
    expect(first.getBatchCalls()).toBe(2);
    assertAdditiveOnlyDdl(first.preparedSql);

    // 2. 同 D1Database 实例重复初始化命中 WeakMap 缓存，0 额外 SQL
    first.preparedSql.length = 0;
    await ensureAiCenterSchema(first.observedEnv);
    expect(first.getBatchCalls()).toBe(2);
    expect(first.preparedSql).toEqual([]);

    // 3. 写入真实业务数据并验证所有索引与外键已就位
    expect(
      await saveAiCenterState(first.observedEnv, USER_A, {
        revision: 0,
        platforms: [
          { id: "claude", name: "Claude", pinned: true },
          { id: "chatgpt", name: "ChatGPT", pinned: false },
        ],
        links: [
          {
            subscriptionId: subA.id,
            platformId: "claude",
            alias: "主力",
            email: "keep@example.invalid",
            cardLast4: "8821",
            accountStatus: "normal",
          },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 4. 模拟冷启动 / 新的 D1Database 实例再次初始化：仅执行幂等 CREATE IF NOT EXISTS，不删表、不覆盖已有数据
    const coldStart = createObservedEnv();
    await ensureAiCenterSchema(coldStart.observedEnv);
    expect(coldStart.getBatchCalls()).toBe(1);
    assertAdditiveOnlyDdl(coldStart.preparedSql);

    const preserved = await getAiCenterState(coldStart.observedEnv, USER_A);
    expect(preserved.revision).toBe(1);
    expect(preserved.platforms).toEqual([
      { id: "claude", name: "Claude", pinned: true },
      { id: "chatgpt", name: "ChatGPT", pinned: false },
    ]);
    expect(preserved.links).toEqual([
      {
        subscriptionId: subA.id,
        platformId: "claude",
        alias: "主力",
        email: "keep@example.invalid",
        cardLast4: "8821",
        accountStatus: "normal",
      },
    ]);

    const indexNames = (
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name LIKE 'idx_ai_center_%'
           ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexNames).toEqual([
      "idx_ai_center_link_subscription",
      "idx_ai_center_link_user_order",
      "idx_ai_center_plan_price_user_order",
      "idx_ai_center_platform_user_order",
    ]);

    // 平台外键 ON DELETE CASCADE 有效且外键完整性正常
    db.prepare("DELETE FROM ai_center_platform WHERE user_id = ? AND id = 'claude'").run(USER_A);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_link WHERE subscription_id = ?").get(subA.id)).toEqual({
      c: 0,
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("masks full card numbers in historical subscription/member/plan names and restricts source cardLast4 to 4 digits or null", async () => {
    const { db, env } = setup();
    const subDirty = await seedSubscription(env, USER_A, "sub_dirty_pan", {
      name: "desk@example.invalid 招商银行信用卡 4111 1111 1111 4242",
      payment_method: "credit_card",
      notes: "尾号8821",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "equal",
        members: [{ id: "m_pan", name: "Alice 4111-1111-1111-9876" }],
      }),
    });
    const subNon4 = await seedSubscription(env, USER_A, "sub_dirty_last4", {
      name: "Claude Pro",
    });

    const plan = await createCarpoolPlan(env, USER_A, "车队 378282246310005");
    await addSubscriptionToPlan(env, USER_A, plan.id, subDirty.id);

    db.prepare(
      `INSERT INTO carpool_subscription_meta (user_id, subscription_id, account, card_last4, created_at, updated_at)
       VALUES (?, ?, 'card 4111 1111 1111 4242', '尾号 8821', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'),
              (?, ?, 'valid@example.invalid', '12345', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_A, subDirty.id, USER_A, subNon4.id);

    const state = await getAiCenterState(env, USER_A);
    const dirtyView = state.subscriptions.find((s) => s.id === subDirty.id)!;
    const non4View = state.subscriptions.find((s) => s.id === subNon4.id)!;

    expect(dirtyView.name).toBe("desk@example.invalid 招商银行信用卡 ••••4242");
    expect(dirtyView.account).toBe("card ••••4242");
    expect(dirtyView.members[0]?.name).toBe("Alice ••••9876");
    expect(dirtyView.plans).toEqual([{ id: plan.id, name: "车队 ••••0005" }]);
    // 源 cardLast4 严格只透传 4 位数字或 null；hints 仍能从专有字段/备注识别有效尾号与卡名
    expect(dirtyView.cardLast4).toBeNull();
    expect(non4View.cardLast4).toBeNull();
    expect(dirtyView.hints).toEqual({
      email: "desk@example.invalid",
      cardName: "招商银行信用卡",
      cardLast4: "8821",
      platformId: null,
      plan: null,
    });

    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain("4111 1111 1111 4242");
    expect(serialized).not.toContain("4111-1111-1111-9876");
    expect(serialized).not.toContain("378282246310005");
  });
});
