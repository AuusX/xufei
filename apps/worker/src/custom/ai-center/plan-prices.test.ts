/**
 * AI 中心共享套餐美元标价存储层专项测试：
 * - 兼容已有生产三表增量升级（只执行 CREATE IF NOT EXISTS，保留旧数据）
 * - 多用户隔离、同用户跨平台同名套餐隔离、同平台规范化 key 唯一性
 * - 旧客户端省略 planPrices 时的保留与已删平台清理、重命名平台保留、显式 [] 清空
 * - GET 单 batch 一致性快照、并发冲突/删除订阅原子回滚、用户注销级联清理、>100 批量写入与只读边界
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

const USER_B = "usr_ai_plan_price_second";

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

describe("ai-center planPrices store", () => {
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

  it("upgrades an existing 3-table production database additively without touching existing rows", async () => {
    const { db, env } = setup();
    const subA = await seedSubscription(env, USER_A, "sub_legacy_prod", { name: "Claude Max 20x" });

    // 模拟生产库已存在旧版三张表与真实业务数据（尚无 ai_center_plan_price）
    db.exec(`
      CREATE TABLE ai_center_state (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ai_center_platform (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL,
        PRIMARY KEY (user_id, id)
      );
      CREATE TABLE ai_center_link (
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
      );
      CREATE INDEX idx_ai_center_platform_user_order ON ai_center_platform (user_id, sort_order);
      CREATE INDEX idx_ai_center_link_user_order ON ai_center_link (user_id, sort_order);
      CREATE INDEX idx_ai_center_link_subscription ON ai_center_link (subscription_id);
    `);

    db.prepare(
      `INSERT INTO ai_center_state (user_id, revision, created_at, updated_at)
       VALUES (?, 3, '2026-08-01T00:00:00.000Z', '2026-08-10T00:00:00.000Z')`,
    ).run(USER_A);
    db.prepare(
      `INSERT INTO ai_center_platform (user_id, id, name, pinned, sort_order)
       VALUES (?, 'claude', 'Claude', 1, 0), (?, 'chatgpt', 'ChatGPT', 0, 1)`,
    ).run(USER_A, USER_A);
    db.prepare(
      `INSERT INTO ai_center_link (user_id, subscription_id, platform_id, alias, plan, sort_order)
       VALUES (?, ?, 'claude', '生产主力', 'Max 20x', 0)`,
    ).run(USER_A, subA.id);

    const preparedSql: string[] = [];
    const backing = new BatchSelectD1Database(db);
    const upgradeEnv: Env = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          preparedSql.push(sql);
          return backing.prepare(sql);
        },
        batch: (statements: Parameters<BatchSelectD1Database["batch"]>[0]) => backing.batch(statements),
      } as unknown as D1Database,
    };

    await ensureAiCenterSchema(upgradeEnv);
    expect(preparedSql).toHaveLength(8);
    for (const sql of preparedSql) {
      expect(sql).toMatch(/^\s*CREATE\s+(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i);
      expect(sql).not.toMatch(/\b(?:DROP|ALTER|RENAME)\b/i);
    }

    const beforeSave = await getAiCenterState(upgradeEnv, USER_A);
    expect(beforeSave.revision).toBe(3);
    expect(beforeSave.platforms).toEqual([
      { id: "claude", name: "Claude", pinned: true },
      { id: "chatgpt", name: "ChatGPT", pinned: false },
    ]);
    expect(beforeSave.links).toEqual([
      { subscriptionId: subA.id, platformId: "claude", alias: "生产主力", plan: "Max 20x" },
    ]);
    expect(beforeSave.planPrices).toEqual([]);

    // 增量表就绪后可写入并读取标价，不破坏原有数据与外键完整性
    expect(
      await saveAiCenterState(upgradeEnv, USER_A, {
        revision: 3,
        platforms: beforeSave.platforms,
        links: beforeSave.links,
        planPrices: [{ platformId: "claude", plan: "Max 20x", usdCents: 20000 }],
      }),
    ).toEqual({ ok: true, revision: 4 });

    const afterSave = await getAiCenterState(upgradeEnv, USER_A);
    expect(afterSave.revision).toBe(4);
    expect(afterSave.planPrices).toEqual([{ platformId: "claude", plan: "Max 20x", usdCents: 20000 }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("preserves prices on legacy PUT / platform rename, cleans up deleted platforms, and supports explicit empty clear", async () => {
    const { db, env } = setup();
    const subA = await seedSubscription(env, USER_A, "sub_keep_sub", { name: "Claude Max 20x", price: "100" });
    const plan = await createCarpoolPlan(env, USER_A, "保留车队");
    await addSubscriptionToPlan(env, USER_A, plan.id, subA.id);

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [
          { id: "claude", name: "Claude", pinned: false },
          { id: "chatgpt", name: "ChatGPT", pinned: false },
          { id: "gemini", name: "Gemini", pinned: false },
        ],
        links: [{ subscriptionId: subA.id, platformId: "claude", plan: "Max 20x" }],
        planPrices: [
          { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
          { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
          { platformId: "gemini", plan: "Ultra 20x", usdCents: 24999 },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 1. 旧客户端/无关保存（不传 planPrices）：重命名平台、改 pin、改关联，保留全部仍存在平台标价
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 1,
        platforms: [
          { id: "claude", name: "Anthropic Claude", pinned: true },
          { id: "chatgpt", name: "OpenAI ChatGPT", pinned: false },
          { id: "gemini", name: "Google Gemini", pinned: false },
        ],
        links: [{ subscriptionId: subA.id, platformId: "claude", alias: "主力更新", plan: "Max 20x" }],
      }),
    ).toEqual({ ok: true, revision: 2 });

    const afterRename = await getAiCenterState(env, USER_A);
    expect(afterRename.planPrices).toEqual([
      { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
      { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
      { platformId: "gemini", plan: "Ultra 20x", usdCents: 24999 },
    ]);

    // 2. 旧客户端删除 chatgpt 平台（不传 planPrices）：保留 claude 与 gemini，物理清除 chatgpt 标价
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 2,
        platforms: [
          { id: "claude", name: "Anthropic Claude", pinned: true },
          { id: "gemini", name: "Google Gemini", pinned: false },
        ],
        links: [{ subscriptionId: subA.id, platformId: "claude", alias: "主力更新", plan: "Max 20x" }],
      }),
    ).toEqual({ ok: true, revision: 3 });

    expect(
      db.prepare("SELECT COUNT(*) AS c FROM ai_center_plan_price WHERE user_id = ? AND platform_id = 'chatgpt'").get(USER_A),
    ).toEqual({ c: 0 });
    const afterDeleteOne = await getAiCenterState(env, USER_A);
    expect(afterDeleteOne.planPrices).toEqual([
      { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
      { platformId: "gemini", plan: "Ultra 20x", usdCents: 24999 },
    ]);

    // 3. 重新加回同 ID 平台 chatgpt（不传 planPrices）：已删除的旧标价不会复活
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 3,
        platforms: [
          { id: "claude", name: "Anthropic Claude", pinned: true },
          { id: "gemini", name: "Google Gemini", pinned: false },
          { id: "chatgpt", name: "ChatGPT", pinned: false },
        ],
        links: [{ subscriptionId: subA.id, platformId: "claude", plan: "Max 20x" }],
      }),
    ).toEqual({ ok: true, revision: 4 });
    expect((await getAiCenterState(env, USER_A)).planPrices).toEqual([
      { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
      { platformId: "gemini", plan: "Ultra 20x", usdCents: 24999 },
    ]);

    // 4. 显式传 planPrices: [] 清空全部覆盖，且绝不触碰原订阅或拼车计划
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 4,
        platforms: [{ id: "claude", name: "Anthropic Claude", pinned: true }],
        links: [{ subscriptionId: subA.id, platformId: "claude", plan: "Max 20x" }],
        planPrices: [],
      }),
    ).toEqual({ ok: true, revision: 5 });

    const afterClear = await getAiCenterState(env, USER_A);
    expect(afterClear.planPrices).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_plan_price WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect(afterClear.subscriptions.find((s) => s.id === subA.id)?.price).toBe(100);
    expect(afterClear.subscriptions.find((s) => s.id === subA.id)?.plans).toEqual([{ id: plan.id, name: "保留车队" }]);

    // 5. 旧客户端删除全部平台（platforms: [] 且不传 planPrices）也应清理所有标价
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 5,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [],
        planPrices: [{ platformId: "claude", plan: "Pro", usdCents: 2000 }],
      }),
    ).toEqual({ ok: true, revision: 6 });

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 6,
        platforms: [],
        links: [],
      }),
    ).toEqual({ ok: true, revision: 7 });

    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_plan_price WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect((await getAiCenterState(env, USER_A)).planPrices).toEqual([]);
  });

  it("isolates planPrices across users and platforms, replaces normalized keys cleanly, and cascades on user delete", async () => {
    const { db, env } = setup();

    // 同用户不同平台同名套餐共存，且不同用户同平台同名套餐独立
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [
          { id: "claude", name: "Claude", pinned: false },
          { id: "gemini", name: "Gemini", pinned: false },
        ],
        links: [],
        planPrices: [
          { platformId: "claude", plan: "Pro", usdCents: 2000 },
          { platformId: "gemini", plan: "Pro", usdCents: 1999 },
          { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    expect(
      await saveAiCenterState(env, USER_B, {
        revision: 0,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [],
        planPrices: [
          { platformId: "claude", plan: "Pro", usdCents: 1800 },
          { platformId: "claude", plan: "Max 20x", usdCents: 18500 },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 用户 A 用不同大小写/空格覆盖同一规范化 key，应干净替换为单行
    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 1,
        platforms: [
          { id: "claude", name: "Claude", pinned: false },
          { id: "gemini", name: "Gemini", pinned: false },
        ],
        links: [],
        planPrices: [
          { platformId: "claude", plan: "pro", usdCents: 2500 },
          { platformId: "gemini", plan: "Pro", usdCents: 1999 },
        ],
      }),
    ).toEqual({ ok: true, revision: 2 });

    expect((await getAiCenterState(env, USER_A)).planPrices).toEqual([
      { platformId: "claude", plan: "pro", usdCents: 2500 },
      { platformId: "gemini", plan: "Pro", usdCents: 1999 },
    ]);
    expect((await getAiCenterState(env, USER_B)).planPrices).toEqual([
      { platformId: "claude", plan: "Pro", usdCents: 1800 },
      { platformId: "claude", plan: "Max 20x", usdCents: 18500 },
    ]);

    // 注销用户 A 物理级联删除其 ai_center_plan_price，用户 B 完整保留
    db.prepare("DELETE FROM users WHERE id = ?").run(USER_A);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_plan_price WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect((await getAiCenterState(env, USER_B)).planPrices).toEqual([
      { platformId: "claude", plan: "Pro", usdCents: 1800 },
      { platformId: "claude", plan: "Max 20x", usdCents: 18500 },
    ]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("rolls back planPrices atomically on revision conflict and subscription deletion race, and keeps GET snapshots consistent", async () => {
    const { db, env } = setup();
    const sub1 = await seedSubscription(env, USER_A, "sub_pp_race_1", { name: "Claude Max 20x" });
    const sub2 = await seedSubscription(env, USER_A, "sub_pp_race_2", { name: "ChatGPT Pro 200" });

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [
          { id: "claude", name: "Claude", pinned: false },
          { id: "chatgpt", name: "ChatGPT", pinned: false },
        ],
        links: [{ subscriptionId: sub1.id, platformId: "claude", plan: "Max 20x" }],
        planPrices: [
          { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
          { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
        ],
      }),
    ).toEqual({ ok: true, revision: 1 });

    // 1. 并发 revision 冲突（显式替换 planPrices）-> 整批回滚，标价保持 v1
    const originalBatch = env.DB.batch.bind(env.DB);
    let injectedConflict = false;
    const racingConflictEnv: Env = {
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

    expect(
      await saveAiCenterState(racingConflictEnv, USER_A, {
        revision: 1,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [],
        planPrices: [{ platformId: "claude", plan: "Max 20x", usdCents: 99999 }],
      }),
    ).toEqual({ ok: false, reason: "conflict", currentRevision: 2 });

    expect((await getAiCenterState(env, USER_A)).planPrices).toEqual([
      { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
      { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
    ]);

    // 2. 并发订阅删除（旧客户端省略 planPrices 且删除 chatgpt）-> 整批回滚，chatgpt 标价不被误删
    let injectedDelete = false;
    const racingDeleteEnv: Env = {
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

    expect(
      await saveAiCenterState(racingDeleteEnv, USER_A, {
        revision: 2,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [{ subscriptionId: sub2.id, platformId: "claude" }],
      }),
    ).toEqual({ ok: false, reason: "subscription_not_found" });

    expect((await getAiCenterState(env, USER_A)).planPrices).toEqual([
      { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
      { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
    ]);

    // 3. 并发 GET 与 PUT：读取结果要么是完整 v2，要么是完整 v3，不混合 planPrices 与 revision
    const [concurrentRead, concurrentWrite] = await Promise.all([
      getAiCenterState(env, USER_A),
      saveAiCenterState(env, USER_A, {
        revision: 2,
        platforms: [{ id: "claude", name: "Claude", pinned: true }],
        links: [],
        planPrices: [{ platformId: "claude", plan: "Max 5x", usdCents: 10000 }],
      }),
    ]);
    expect(concurrentWrite).toEqual({ ok: true, revision: 3 });
    if (concurrentRead.revision === 2) {
      expect(concurrentRead.planPrices).toEqual([
        { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
        { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
      ]);
    } else {
      expect(concurrentRead.revision).toBe(3);
      expect(concurrentRead.planPrices).toEqual([{ platformId: "claude", plan: "Max 5x", usdCents: 10000 }]);
    }
  });

  it("supports >100 planPrices without exceeding D1 100-bound-parameter limit", async () => {
    const { env } = setup();
    const total = 135;
    const planPrices = Array.from({ length: total }, (_, idx) => ({
      platformId: idx % 2 === 0 ? "claude" : "chatgpt",
      plan: `Tier ${String(idx).padStart(3, "0")}`,
      usdCents: idx * 100,
    }));

    expect(
      await saveAiCenterState(env, USER_A, {
        revision: 0,
        platforms: [...DEFAULT_AI_CENTER_PLATFORMS],
        links: [],
        planPrices,
      }),
    ).toEqual({ ok: true, revision: 1 });

    const state = await getAiCenterState(env, USER_A);
    expect(state.planPrices).toHaveLength(total);
    expect(state.planPrices[0]).toEqual({ platformId: "claude", plan: "Tier 000", usdCents: 0 });
    expect(state.planPrices[total - 1]).toEqual({
      platformId: "claude",
      plan: "Tier 134",
      usdCents: 13400,
    });
  });
});
