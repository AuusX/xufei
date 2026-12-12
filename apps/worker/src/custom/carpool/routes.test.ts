/**
 * 拼车 14 条路由的认证隔离、双账号归属隔离、版本并发冲突与计划生命周期测试。
 */
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { HttpError, requestLocale, toResponse, type AppLocale } from "../../http";
import { subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import {
  insertSubscriptionStatement,
  NOW,
  openDerivedStateDatabase,
  subscriptionRow,
  USER_ID as USER_A,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { registerCarpoolRoutes } from "./routes";

const USER_B = "usr_second_account";

const authState = vi.hoisted(() => ({
  currentUserId: null as string | null,
}));

vi.mock("../../auth", () => ({
  requireAuth: vi.fn(async () => {
    if (!authState.currentUserId) throw new HttpError(401, "Unauthorized", "UNAUTHORIZED");
    return { user: { id: authState.currentUserId }, session: { id: `ses_${authState.currentUserId}` } };
  }),
}));

vi.mock("./reminders", () => ({
  sendCarpoolTestNotification: vi.fn(async () => undefined),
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

function addSecondUser(db: DatabaseSync, userId: string): void {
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

function buildApp() {
  const app = new Hono<{ Bindings: Env; Variables: { locale: AppLocale } }>();
  app.use("*", async (c, next) => {
    c.set("locale", requestLocale(c.req.raw));
    await next();
  });
  app.onError((error, c) => toResponse(error, c.get("locale") ?? requestLocale(c.req.raw)));
  registerCarpoolRoutes(app);
  return app;
}

describe("carpool routes auth, isolation, and optimistic locking", () => {
  const fixtures: ReturnType<typeof openDerivedStateDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
    authState.currentUserId = USER_A;
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  function setup() {
    const fixture = openDerivedStateDatabase();
    fixtures.push(fixture);
    initCarpoolTables(fixture.db);
    addSecondUser(fixture.db, USER_B);
    const app = buildApp();
    const request = async (method: string, path: string, body?: unknown) => {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      return app.fetch(new Request(`https://xufei.test${path}`, init), fixture.env);
    };
    return { ...fixture, app, request };
  }

  it("enforces authentication on all 14 carpool API endpoints", async () => {
    const { request } = setup();
    authState.currentUserId = null;

    const endpoints: Array<[string, string, unknown?]> = [
      ["GET", "/api/custom/carpool/plans"],
      ["POST", "/api/custom/carpool/plans", { name: "TEAM" }],
      ["GET", "/api/custom/carpool/plans/p1"],
      ["PATCH", "/api/custom/carpool/plans/p1", { name: "TEAM 2" }],
      ["DELETE", "/api/custom/carpool/plans/p1"],
      ["POST", "/api/custom/carpool/plans/p1/subscriptions", { subscriptionId: "s1" }],
      ["DELETE", "/api/custom/carpool/plans/p1/subscriptions/s1"],
      ["GET", "/api/custom/carpool/subscriptions"],
      ["PUT", "/api/custom/carpool/subscriptions/s1/members", { expectedUpdatedAt: "2026-08-17T00:00:00.000Z", enabled: true, splitMode: "equal", members: [] }],
      ["POST", "/api/custom/carpool/subscriptions/s1/members/m1/renew"],
      ["GET", "/api/custom/carpool/notification"],
      ["PUT", "/api/custom/carpool/notification", { enabled: false, webhookUrl: "", webhookMethod: "POST", webhookHeaders: "", webhookPayload: "" }],
      ["POST", "/api/custom/carpool/notification/test", { enabled: true, webhookUrl: "https://example.com/hook", webhookMethod: "POST", webhookHeaders: "", webhookPayload: "" }],
      ["GET", "/api/custom/carpool/notification/log"],
    ];

    expect(endpoints).toHaveLength(14);
    for (const [method, path, body] of endpoints) {
      const res = await request(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("isolates plans, subscriptions, members, renewals, and notifications between two accounts", async () => {
    const { db, env, request } = setup();
    const subA = await seedSubscription(env, USER_A, "sub_a", {
      name: "ChatGPT A",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "ma1", name: "Alice", customAmount: "10" }],
      }),
    });
    const subB = await seedSubscription(env, USER_B, "sub_b", {
      name: "ChatGPT B",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "mb1", name: "Bob", customAmount: "10" }],
      }),
    });

    // User A 创建计划、加入 subA、保存通知并写入日志
    authState.currentUserId = USER_A;
    const createRes = await request("POST", "/api/custom/carpool/plans", { name: "A 计划" });
    expect(createRes.status).toBe(200);
    const planAId = ((await createRes.json()) as { data: { plan: { id: string } } }).data.plan.id;

    expect((await request("POST", `/api/custom/carpool/plans/${planAId}/subscriptions`, { subscriptionId: subA.id })).status).toBe(200);
    // User A 不能把 User B 的订阅加入自己的计划
    expect((await request("POST", `/api/custom/carpool/plans/${planAId}/subscriptions`, { subscriptionId: subB.id })).status).toBe(404);
    expect(
      (await request("PUT", "/api/custom/carpool/notification", {
        enabled: true,
        webhookUrl: "https://hooks.example.com/user-a",
        webhookMethod: "POST",
        webhookHeaders: "",
        webhookPayload: "",
      })).status,
    ).toBe(200);
    db.prepare(
      `INSERT INTO carpool_notification_log (id, user_id, created_at, ok, error, context) VALUES ('log_a', ?, '2026-08-21T01:00:00.000Z', 1, NULL, 'A log')`,
    ).run(USER_A);

    // 切换 User B：无法看到或操作 User A 的任何数据
    authState.currentUserId = USER_B;
    const plansB = (await (await request("GET", "/api/custom/carpool/plans")).json()) as { data: { plans: unknown[] } };
    expect(plansB.data.plans).toEqual([]);
    const subsB = (await (await request("GET", "/api/custom/carpool/subscriptions")).json()) as { data: { subscriptions: Array<{ id: string }> } };
    expect(subsB.data.subscriptions.map((s) => s.id)).toEqual([subB.id]);

    expect((await request("GET", `/api/custom/carpool/plans/${planAId}`)).status).toBe(404);
    expect((await request("PATCH", `/api/custom/carpool/plans/${planAId}`, { name: "Hacked" })).status).toBe(404);
    expect((await request("DELETE", `/api/custom/carpool/plans/${planAId}`)).status).toBe(404);
    expect((await request("POST", `/api/custom/carpool/plans/${planAId}/subscriptions`, { subscriptionId: subB.id })).status).toBe(404);
    expect((await request("DELETE", `/api/custom/carpool/plans/${planAId}/subscriptions/${subA.id}`)).status).toBe(404);
    expect(
      (await request("PUT", `/api/custom/carpool/subscriptions/${subA.id}/members`, {
        expectedUpdatedAt: subA.updated_at,
        enabled: false,
        splitMode: "equal",
        members: [],
      })).status,
    ).toBe(404);
    expect((await request("POST", `/api/custom/carpool/subscriptions/${subA.id}/members/ma1/renew`)).status).toBe(404);

    const notifB = (await (await request("GET", "/api/custom/carpool/notification")).json()) as {
      data: { notification: { enabled: boolean; webhookUrl: string } };
    };
    expect(notifB.data.notification).toMatchObject({ enabled: false, webhookUrl: "" });
    const logB = (await (await request("GET", "/api/custom/carpool/notification/log")).json()) as {
      data: { log: unknown[] };
    };
    expect(logB.data.log).toEqual([]);
  });

  it("returns updatedAt on plan detail and active subscriptions, requires expectedUpdatedAt on save, and returns 409 on stale version", async () => {
    const { env, request } = setup();
    const sub = await seedSubscription(env, USER_A, "sub_ver", {
      name: "Claude Team",
      next_billing_date: "2026-09-15",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        members: [{ id: "m1", name: "Alice", customAmount: "10" }],
      }),
    });

    const planRes = await request("POST", "/api/custom/carpool/plans", { name: "AI 车队" });
    const planId = ((await planRes.json()) as { data: { plan: { id: string } } }).data.plan.id;
    await request("POST", `/api/custom/carpool/plans/${planId}/subscriptions`, { subscriptionId: sub.id });

    // active 订阅接口和计划详情接口均返回 updatedAt
    const activeJson = (await (await request("GET", "/api/custom/carpool/subscriptions")).json()) as {
      data: { subscriptions: Array<{ id: string; updatedAt: string }> };
    };
    expect(activeJson.data.subscriptions[0]).toMatchObject({ id: sub.id, updatedAt: sub.updated_at });

    const detailJson = (await (await request("GET", `/api/custom/carpool/plans/${planId}`)).json()) as {
      data: { plan: { subscriptions: Array<{ id: string; updatedAt: string }> } };
    };
    expect(detailJson.data.plan.subscriptions[0]).toMatchObject({ id: sub.id, updatedAt: sub.updated_at });

    // 缺少 expectedUpdatedAt 返回 400
    const missingVersion = await request("PUT", `/api/custom/carpool/subscriptions/${sub.id}/members`, {
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Alice", customAmount: 10 }],
    });
    expect(missingVersion.status).toBe(400);

    // 正常保存推进 updatedAt
    const okSave = await request("PUT", `/api/custom/carpool/subscriptions/${sub.id}/members`, {
      expectedUpdatedAt: sub.updated_at,
      enabled: true,
      splitMode: "custom",
      account: "claude@example.com",
      members: [{ id: "m1", name: "Alice", customAmount: 12, expiryDate: "2026-08-05", billingCycle: "monthly" }],
    });
    expect(okSave.status).toBe(200);
    const savedBody = (await okSave.json()) as { data: { ok: boolean; updatedAt: string } };
    expect(savedBody.data.ok).toBe(true);
    expect(savedBody.data.updatedAt).not.toBe(sub.updated_at);

    // 使用旧版本再次保存 -> 409 CARPOOL_EDIT_CONFLICT
    const staleSave = await request("PUT", `/api/custom/carpool/subscriptions/${sub.id}/members`, {
      expectedUpdatedAt: sub.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [{ id: "m1", name: "Stale Overwrite", customAmount: 99 }],
    });
    expect(staleSave.status).toBe(409);
    const staleError = (await staleSave.json()) as {
      error: { code: string; details: { currentUpdatedAt: string } };
    };
    expect(staleError.error.code).toBe("CARPOOL_EDIT_CONFLICT");
    expect(staleError.error.details.currentUpdatedAt).toBe(savedBody.data.updatedAt);

    // 单人续费带旧版本 -> 409
    const staleRenew = await request("POST", `/api/custom/carpool/subscriptions/${sub.id}/members/m1/renew`, {
      expectedUpdatedAt: sub.updated_at,
    });
    expect(staleRenew.status).toBe(409);

    // 单人续费带新版本 -> 200 并返回新到期日和 updatedAt，主订阅 nextBillingDate 不动
    const okRenew = await request("POST", `/api/custom/carpool/subscriptions/${sub.id}/members/m1/renew`, {
      expectedUpdatedAt: savedBody.data.updatedAt,
    });
    expect(okRenew.status).toBe(200);
    const renewBody = (await okRenew.json()) as { data: { ok: boolean; newExpiry: string; updatedAt: string } };
    expect(renewBody.data.newExpiry).toBe("2026-09-05");
    expect(renewBody.data.updatedAt).not.toBe(savedBody.data.updatedAt);

    // 计划内可见新版本、续费后到期日及不变的主订阅到期日
    const afterDetail = (await (await request("GET", `/api/custom/carpool/plans/${planId}`)).json()) as {
      data: { plan: { subscriptions: Array<{ updatedAt: string; nextBillingDate: string; members: Array<{ effectiveExpiry: string }> }> } };
    };
    expect(afterDetail.data.plan.subscriptions[0]).toMatchObject({
      updatedAt: renewBody.data.updatedAt,
      nextBillingDate: "2026-09-15",
    });
    expect(afterDetail.data.plan.subscriptions[0]?.members[0]?.effectiveExpiry).toBe("2026-09-05");
  });

  it("preserves 6-decimal customAmount/currency/amount_cny when omitted over HTTP and supports explicit zero or null amountCny", async () => {
    const { db, env, request } = setup();
    const sub = await seedSubscription(env, USER_A, "sub_http_precision", {
      name: "Pro USD",
      price: "30",
      currency: "USD",
      cost_sharing_json: JSON.stringify({
        enabled: true,
        splitMode: "custom",
        collectionReminder: { enabled: true, reminderDays: 4 },
        members: [
          { id: "m1", name: "Alice", currency: "EUR", customAmount: "10.123456" },
          { id: "m2", name: "Bob", currency: "EUR", customAmount: "5.5" },
        ],
      }),
      cost_sharing_collection_reminder_enabled: 1,
      cost_sharing_next_collection_reminder_date: "2026-08-25",
    });

    db.prepare(
      `INSERT INTO carpool_member_meta
        (user_id, subscription_id, member_id, wechat, amount_cny, created_at, updated_at)
       VALUES (?, ?, 'm1', 'old_wx', 72, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')`,
    ).run(USER_A, sub.id);

    const planRes = await request("POST", "/api/custom/carpool/plans", { name: "精度测试计划" });
    const planId = ((await planRes.json()) as { data: { plan: { id: string } } }).data.plan.id;
    await request("POST", `/api/custom/carpool/plans/${planId}/subscriptions`, { subscriptionId: sub.id });

    // 省略 customAmount 与 amountCny 只改微信号：保留六位精度、EUR 币种、72 与 null
    const saveUntouched = await request("PUT", `/api/custom/carpool/subscriptions/${sub.id}/members`, {
      expectedUpdatedAt: sub.updated_at,
      enabled: true,
      splitMode: "custom",
      members: [
        { id: "m1", name: "Alice", wechat: "new_wx" },
        { id: "m2", name: "Bob", wechat: "bob_wx" },
      ],
    });
    expect(saveUntouched.status).toBe(200);
    const v2 = ((await saveUntouched.json()) as { data: { updatedAt: string } }).data.updatedAt;

    const detailAfterUntouched = (await (await request("GET", `/api/custom/carpool/plans/${planId}`)).json()) as {
      data: {
        plan: {
          stats: { receivableByCurrency: Record<string, number> };
          subscriptions: Array<{
            yourShare: number | null;
            collectionReminderEnabled?: boolean;
            members: Array<{ id: string; currency?: string; customAmount?: number; amountCny: number | null; wechat: string | null }>;
          }>;
        };
      };
    };
    const subView = detailAfterUntouched.data.plan.subscriptions[0]!;
    expect(detailAfterUntouched.data.plan.stats.receivableByCurrency).toEqual({ CNY: 72, EUR: 5.5 });
    // USD 订阅含 CNY 实付与 EUR 成员应收，Worker 返回 null 交由前端折算，不能直接错减
    expect(subView.yourShare).toBeNull();
    expect(subView.collectionReminderEnabled).toBe(true);
    expect(subView.members).toEqual([
      expect.objectContaining({ id: "m1", currency: "EUR", customAmount: 10.123456, amountCny: 72, wechat: "new_wx" }),
      expect.objectContaining({ id: "m2", currency: "EUR", customAmount: 5.5, amountCny: null, wechat: "bob_wx" }),
    ]);

    const activeAfterUntouched = (await (await request("GET", "/api/custom/carpool/subscriptions")).json()) as {
      data: { subscriptions: Array<{ id: string; yourShare: number | null }> };
    };
    expect(activeAfterUntouched.data.subscriptions.find((item) => item.id === sub.id)?.yourShare).toBeNull();

    // 显式清零（0）与显式清空 amountCny（null）
    const saveExplicit = await request("PUT", `/api/custom/carpool/subscriptions/${sub.id}/members`, {
      expectedUpdatedAt: v2,
      enabled: true,
      splitMode: "equal",
      members: [
        { id: "m1", name: "Alice", customAmount: 0, amountCny: 0 },
        { id: "m2", name: "Bob", amountCny: null },
      ],
    });
    expect(saveExplicit.status).toBe(200);

    const detailAfterExplicit = (await (await request("GET", `/api/custom/carpool/plans/${planId}`)).json()) as {
      data: {
        plan: {
          stats: { receivableByCurrency: Record<string, number> };
          subscriptions: Array<{
            yourShare: number | null;
            members: Array<{ id: string; customAmount?: number; amountCny: number | null; monthlyAmountCny: number | null; amount: number }>;
          }>;
        };
      };
    };
    expect(detailAfterExplicit.data.plan.stats.receivableByCurrency).toEqual({ USD: 20 });
    expect(detailAfterExplicit.data.plan.subscriptions[0]?.yourShare).toBe(10);
    expect(detailAfterExplicit.data.plan.subscriptions[0]?.members[0]).toMatchObject({
      id: "m1",
      customAmount: 0,
      amountCny: 0,
      monthlyAmountCny: null,
      amount: 10,
    });
  });
});
