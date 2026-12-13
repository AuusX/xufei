/**
 * AI 中心完整 Worker API 集成测试（直连真实 `worker.fetch` 与 `requireAuth`）：
 * 覆盖认证 401、CSRF 同源与 header 403、维护模式 503、405 方法不允许、
 * 双账号隔离与越权拒绝、契约校验 400（重复/悬空/长度/卡号/凭据）、乐观锁 409 与路由清单豁免。
 */
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { sha256 } from "../../crypto";
import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "../../http";

// 隔离通知模块以防 Node 测试进程加载 cloudflare:sockets；认证、CSRF、维护模式与 Hono 路由均为真实执行。
vi.mock("../../notifications", () => ({
  notificationHistory: vi.fn(),
  notificationOverview: vi.fn(),
  notificationRun: vi.fn(),
  notificationTest: vi.fn(),
}));

import worker, { workerProductRouteManifest } from "../../index";
import { subscriptionDerivedMutationPlan } from "../../subscription-derived-state";
import {
  insertSubscriptionStatement,
  NOW,
  subscriptionRow,
  USER_ID as USER_A,
} from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { DEFAULT_AI_CENTER_PLATFORMS } from "./contract";
import { openAiCenterTestDatabase } from "./test-support";

const USER_B = "usr_ai_routes_b";
const ORIGIN = "https://xufei.test";
const STATE_PATH = "/api/custom/ai-center/state";

interface SessionCreds {
  userId: string;
  sessionToken: string;
  csrfToken: string;
}

function initAuthSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE users;
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      banned INTEGER NOT NULL DEFAULT 0,
      ban_reason TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL DEFAULT 'hash',
      reset_token_hash TEXT,
      reset_token_expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-08-17T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-08-17T00:00:00.000Z'
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      csrf_token_hash TEXT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    PRAGMA foreign_keys = ON;
  `);
}

async function seedUserWithSession(db: DatabaseSync, userId: string, email: string): Promise<SessionCreds> {
  const iso = NOW.toISOString();
  db.prepare(
    `INSERT INTO users (id, email, name, role, banned, ban_reason, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, 'user', 0, '', 'hash', ?, ?)`,
  ).run(userId, email, userId, iso, iso);

  const hasStats = db.prepare(`SELECT 1 FROM subscription_user_stats WHERE user_id = ?`).get(userId);
  if (!hasStats) {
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

  const sessionToken = `tok_${userId}`;
  const csrfToken = `csrf_${userId}`;
  db.prepare(
    `INSERT INTO sessions (id, token_hash, csrf_token_hash, user_id, expires_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, '2027-01-01T00:00:00.000Z', ?, ?)`,
  ).run(`ses_${userId}`, await sha256(sessionToken), await sha256(csrfToken), userId, iso, iso);

  return { userId, sessionToken, csrfToken };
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

async function callWorker(request: Request, env: Env): Promise<Response> {
  if (!worker.fetch) throw new Error("Expected worker.fetch");
  return worker.fetch(
    request as Parameters<NonNullable<typeof worker.fetch>>[0],
    env,
    {} as ExecutionContext,
  );
}

describe("ai-center worker routes", () => {
  const fixtures: ReturnType<typeof openAiCenterTestDatabase>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-21T02:00:00.000Z"));
  });

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) fixture.db.close();
    vi.useRealTimers();
  });

  async function setup() {
    const fixture = openAiCenterTestDatabase();
    fixtures.push(fixture);
    initAuthSchema(fixture.db);
    const credsA = await seedUserWithSession(fixture.db, USER_A, "a@example.com");
    const credsB = await seedUserWithSession(fixture.db, USER_B, "b@example.com");

    const authedRequest = (
      creds: SessionCreds | null,
      method: string,
      options: {
        body?: unknown;
        origin?: string | null;
        referer?: string | null;
        csrf?: string | null;
        envOverrides?: Partial<Env>;
      } = {},
    ) => {
      const headers = new Headers();
      if (creds) {
        headers.set("cookie", `${SESSION_COOKIE_NAME}=${encodeURIComponent(creds.sessionToken)}`);
      }
      if (options.origin !== undefined) {
        if (options.origin !== null) headers.set("origin", options.origin);
      } else if (method !== "GET") {
        headers.set("origin", ORIGIN);
      }
      if (options.referer) headers.set("referer", options.referer);
      if (options.csrf !== undefined) {
        if (options.csrf !== null) headers.set(CSRF_HEADER_NAME, options.csrf);
      } else if (creds && method !== "GET") {
        headers.set(CSRF_HEADER_NAME, creds.csrfToken);
      }
      let body: string | undefined;
      if (options.body !== undefined) {
        headers.set("content-type", "application/json");
        body = JSON.stringify(options.body);
      }
      const req = new Request(`${ORIGIN}${STATE_PATH}`, { method, headers, ...(body !== undefined ? { body } : {}) });
      return callWorker(req, { ...fixture.env, ...options.envOverrides });
    };

    return { ...fixture, credsA, credsB, authedRequest };
  }

  it("exempts /api/custom/ai-center/* from workerProductRouteManifest", () => {
    const paths = workerProductRouteManifest().map((entry) => entry.path);
    expect(paths.some((path) => path.startsWith("/api/custom/ai-center/"))).toBe(false);
    expect(paths.some((path) => path.startsWith("/api/custom/carpool/"))).toBe(false);
  });

  it("enforces maintenance mode (503), auth (401), CSRF origin/token (403), and method-not-allowed (405)", async () => {
    const { credsA, authedRequest } = await setup();

    // 维护模式短路
    const maint = await authedRequest(credsA, "GET", { envOverrides: { RENEWLET_MAINTENANCE_MODE: "true" } });
    expect(maint.status).toBe(503);
    await expect(maint.json()).resolves.toMatchObject({ error: { code: "MAINTENANCE_MODE" } });

    // 未登录 GET / PUT -> 401
    const unauthGet = await authedRequest(null, "GET");
    expect(unauthGet.status).toBe(401);
    await expect(unauthGet.json()).resolves.toMatchObject({ error: { code: "UNAUTHORIZED" } });

    const unauthPut = await authedRequest(null, "PUT", {
      body: { revision: 0, platforms: [], links: [] },
    });
    expect(unauthPut.status).toBe(401);

    // 缺少 Origin/Referer -> 403 CSRF_ORIGIN_REQUIRED
    const noOrigin = await authedRequest(credsA, "PUT", {
      origin: null,
      body: { revision: 0, platforms: [], links: [] },
    });
    expect(noOrigin.status).toBe(403);
    await expect(noOrigin.json()).resolves.toMatchObject({ error: { code: "CSRF_ORIGIN_REQUIRED" } });

    // 跨站 Origin -> 403 CSRF_ORIGIN_MISMATCH
    const evilOrigin = await authedRequest(credsA, "PUT", {
      origin: "https://evil.example",
      body: { revision: 0, platforms: [], links: [] },
    });
    expect(evilOrigin.status).toBe(403);
    await expect(evilOrigin.json()).resolves.toMatchObject({ error: { code: "CSRF_ORIGIN_MISMATCH" } });

    // 同源但缺失 X-Renewlet-CSRF -> 403 CSRF_TOKEN_INVALID
    const badCsrf = await authedRequest(credsA, "PUT", {
      csrf: null,
      body: { revision: 0, platforms: [], links: [] },
    });
    expect(badCsrf.status).toBe(403);
    await expect(badCsrf.json()).resolves.toMatchObject({ error: { code: "CSRF_TOKEN_INVALID" } });

    // 不允许的 HTTP 方法 -> 405
    const postRes = await authedRequest(credsA, "POST", { body: {} });
    expect(postRes.status).toBe(405);
    await expect(postRes.json()).resolves.toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });
  });

  it("isolates state per user and rejects cross-user subscription linking", async () => {
    const { env, credsA, credsB, authedRequest } = await setup();
    const subA = await seedSubscription(env, USER_A, "sub_a_claude", { name: "Claude Pro A" });
    const subB = await seedSubscription(env, USER_B, "sub_b_gpt", { name: "ChatGPT Plus B" });

    // User A 正常保存
    const saveA = await authedRequest(credsA, "PUT", {
      body: {
        revision: 0,
        platforms: [...DEFAULT_AI_CENTER_PLATFORMS],
        links: [{ subscriptionId: subA.id, platformId: "claude", alias: "A的主力" }],
      },
    });
    expect(saveA.status).toBe(200);
    await expect(saveA.json()).resolves.toMatchObject({ ok: true, data: { revision: 1 } });

    // User B 读取时看到自己的初始状态和自己的订阅
    const getB = await authedRequest(credsB, "GET");
    expect(getB.status).toBe(200);
    const bodyB = (await getB.json()) as {
      ok: boolean;
      data: { revision: number; links: unknown[]; subscriptions: Array<{ id: string }> };
    };
    expect(bodyB.ok).toBe(true);
    expect(bodyB.data.revision).toBe(0);
    expect(bodyB.data.links).toEqual([]);
    expect(bodyB.data.subscriptions.map((s) => s.id)).toEqual([subB.id]);

    // User B 尝试关联 User A 的订阅 -> 404 且不写入任何数据
    const hijack = await authedRequest(credsB, "PUT", {
      body: {
        revision: 0,
        platforms: [...DEFAULT_AI_CENTER_PLATFORMS],
        links: [{ subscriptionId: subA.id, platformId: "claude" }],
      },
    });
    expect(hijack.status).toBe(404);
    await expect(hijack.json()).resolves.toMatchObject({ error: { code: "NOT_FOUND" } });

    const getBAfter = (await (await authedRequest(credsB, "GET")).json()) as { data: { revision: number; links: unknown[] } };
    expect(getBAfter.data.revision).toBe(0);
    expect(getBAfter.data.links).toEqual([]);
  });

  it("validates duplicates, dangling references, length/format bounds, full card/credentials, and stale revision 409", async () => {
    const { env, credsA, authedRequest } = await setup();
    const subA = await seedSubscription(env, USER_A, "sub_val", { name: "Claude Pro" });

    const invalidPayloads: Array<[label: string, payload: unknown]> = [
      [
        "duplicate platform id",
        {
          revision: 0,
          platforms: [
            { id: "claude", name: "Claude", pinned: false },
            { id: "claude", name: "Claude 2", pinned: true },
          ],
          links: [],
        },
      ],
      [
        "duplicate link subscriptionId",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [
            { subscriptionId: subA.id, platformId: "claude" },
            { subscriptionId: subA.id, platformId: "claude" },
          ],
        },
      ],
      [
        "dangling platformId",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "nonexistent" }],
        },
      ],
      [
        "invalid cardLast4",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", cardLast4: "12345" }],
        },
      ],
      [
        "full card number in cardName",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", cardName: "4111 1111 1111 1111" }],
        },
      ],
      [
        "credential secret in usage",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", usage: "password: superSecret123" }],
        },
      ],
      [
        "API key in alias",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", alias: "sk-proj-1234567890abcdef1234567890" }],
        },
      ],
      [
        "platform name too long",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "a".repeat(61), pinned: false }],
          links: [],
        },
      ],
      [
        "usage too long",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", usage: "u".repeat(201) }],
        },
      ],
      [
        "invalid accountStatus",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [{ subscriptionId: subA.id, platformId: "claude", accountStatus: "unknown" }],
        },
      ],
    ];

    for (const [label, payload] of invalidPayloads) {
      const res = await authedRequest(credsA, "PUT", { body: payload });
      expect(res.status, label).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ error: { code: "INVALID_PAYLOAD" } });
    }

    // 正常保存 rev 0 -> 1
    const okSave = await authedRequest(credsA, "PUT", {
      body: {
        revision: 0,
        platforms: [{ id: "claude", name: "Claude", pinned: true }],
        links: [{ subscriptionId: subA.id, platformId: "claude", accountStatus: "backup" }],
      },
    });
    expect(okSave.status).toBe(200);
    await expect(okSave.json()).resolves.toMatchObject({ ok: true, data: { revision: 1 } });

    // 陈旧版本 rev 0 -> 409 AI_CENTER_CONFLICT
    const stale = await authedRequest(credsA, "PUT", {
      body: {
        revision: 0,
        platforms: [{ id: "claude", name: "Stale", pinned: false }],
        links: [],
      },
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({
      error: {
        code: "AI_CENTER_CONFLICT",
        details: { currentRevision: 1 },
      },
    });
  });

  it("extracts card hints from subscription name over built-in/custom payment IDs and cascades deletes cleanly", async () => {
    const { db, env, credsA, credsB, authedRequest } = await setup();
    const subA = await seedSubscription(env, USER_A, "sub_wrangler_repro", {
      name: "desk@example.invalid 招商银行信用卡",
      notes: "尾号8821",
      payment_method: null,
    });
    const subA2 = await seedSubscription(env, USER_A, "sub_builtin_pm", {
      name: "desk@example.invalid 汇丰银行",
      notes: "尾号 6688",
      payment_method: "credit_card",
    });
    const subB = await seedSubscription(env, USER_B, "sub_b_keep", {
      name: "Claude Pro",
      payment_method: "pm_custom_01",
      notes: "招行Visa 尾号 1122",
    });

    const getRes = await authedRequest(credsA, "GET");
    expect(getRes.status).toBe(200);
    const bodyA = (await getRes.json()) as {
      ok: boolean;
      data: {
        subscriptions: Array<{
          id: string;
          hints: {
            email: string | null;
            cardName: string | null;
            cardLast4: string | null;
            platformId: string | null;
            plan: string | null;
          };
        }>;
      };
    };
    expect(bodyA.ok).toBe(true);
    expect(bodyA.data.subscriptions.find((s) => s.id === subA.id)?.hints).toEqual({
      email: "desk@example.invalid",
      cardName: "招商银行信用卡",
      cardLast4: "8821",
      platformId: null,
      plan: null,
    });
    expect(bodyA.data.subscriptions.find((s) => s.id === subA2.id)?.hints).toEqual({
      email: "desk@example.invalid",
      cardName: "汇丰银行",
      cardLast4: "6688",
      platformId: null,
      plan: null,
    });

    // 保存双方关联后删除 User A 的订阅与账号，验证物理级联与用户隔离
    expect(
      (
        await authedRequest(credsA, "PUT", {
          body: {
            revision: 0,
            platforms: [{ id: "claude", name: "Claude", pinned: false }],
            links: [{ subscriptionId: subA.id, platformId: "claude", email: "desk@example.invalid" }],
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await authedRequest(credsB, "PUT", {
          body: {
            revision: 0,
            platforms: [{ id: "claude", name: "Claude", pinned: false }],
            links: [{ subscriptionId: subB.id, platformId: "claude", email: "b@example.invalid" }],
          },
        })
      ).status,
    ).toBe(200);

    db.prepare("DELETE FROM subscriptions WHERE id = ?").run(subA.id);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_link WHERE subscription_id = ?").get(subA.id)).toEqual({ c: 0 });

    db.prepare("DELETE FROM users WHERE id = ?").run(USER_A);
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_state WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_platform WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM ai_center_link WHERE user_id = ?").get(USER_A)).toEqual({ c: 0 });

    const getB = await authedRequest(credsB, "GET");
    expect(getB.status).toBe(200);
    const bodyB = (await getB.json()) as {
      data: {
        links: Array<{ subscriptionId: string }>;
        subscriptions: Array<{ id: string; hints: { cardName: string | null; cardLast4: string | null } }>;
      };
    };
    expect(bodyB.data.links.map((l) => l.subscriptionId)).toEqual([subB.id]);
    expect(bodyB.data.subscriptions[0]?.hints.cardName).toBe("招行Visa");
    expect(bodyB.data.subscriptions[0]?.hints.cardLast4).toBe("1122");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("persists planPrices via HTTP, enforces validation bounds, preserves on legacy PUT, and isolates users", async () => {
    const { env, credsA, credsB, authedRequest } = await setup();
    await seedSubscription(env, USER_A, "sub_pp_a", { name: "Claude Max 20x" });

    // 初始 GET 返回空 planPrices
    const initialA = (await (await authedRequest(credsA, "GET")).json()) as {
      ok: boolean;
      data: { revision: number; planPrices: unknown[] };
    };
    expect(initialA.ok).toBe(true);
    expect(initialA.data.revision).toBe(0);
    expect(initialA.data.planPrices).toEqual([]);

    const basePlatforms = [
      { id: "claude", name: "Claude", pinned: false },
      { id: "chatgpt", name: "ChatGPT", pinned: false },
    ];

    const invalidPlanPricePayloads: Array<[label: string, payload: unknown]> = [
      [
        "dangling platformId in planPrices",
        {
          revision: 0,
          platforms: [{ id: "claude", name: "Claude", pinned: false }],
          links: [],
          planPrices: [{ platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 }],
        },
      ],
      [
        "duplicate exact plan in same platform",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [
            { platformId: "claude", plan: "Max 20x", usdCents: 20000 },
            { platformId: "claude", plan: "Max 20x", usdCents: 21000 },
          ],
        },
      ],
      [
        "duplicate normalized plan key (case + whitespace + NFKC)",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [
            { platformId: "chatgpt", plan: "Pro 200", usdCents: 20000 },
            { platformId: "chatgpt", plan: "  ｐｒｏ\u3000２００  ", usdCents: 25000 },
          ],
        },
      ],
      [
        "negative usdCents",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "Pro", usdCents: -1 }],
        },
      ],
      [
        "usdCents over max 99999999",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "Pro", usdCents: 100_000_000 }],
        },
      ],
      [
        "non-integer usdCents",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "Pro", usdCents: 19.99 }],
        },
      ],
      [
        "empty plan after trim",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "   ", usdCents: 2000 }],
        },
      ],
      [
        "plan exceeds 80 chars after trim",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "p".repeat(81), usdCents: 2000 }],
        },
      ],
      [
        "control char in plan",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "Max\n20x", usdCents: 20000 }],
        },
      ],
      [
        "leading tab control char in plan",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "\tMax 20x", usdCents: 20000 }],
        },
      ],
      [
        "control char in platformId",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude\u0000", plan: "Pro", usdCents: 2000 }],
        },
      ],
      [
        "full card number in plan",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "4111 1111 1111 1111", usdCents: 2000 }],
        },
      ],
      [
        "credential secret in plan",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "password: mySecret123", usdCents: 2000 }],
        },
      ],
      [
        "API key in plan",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "sk-proj-1234567890abcdef1234567890", usdCents: 2000 }],
        },
      ],
      [
        "unknown extra property on planPrice item",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: [{ platformId: "claude", plan: "Pro", usdCents: 2000, extra: true }],
        },
      ],
      [
        "null planPrices instead of array",
        {
          revision: 0,
          platforms: basePlatforms,
          links: [],
          planPrices: null,
        },
      ],
    ];

    for (const [label, payload] of invalidPlanPricePayloads) {
      const res = await authedRequest(credsA, "PUT", { body: payload });
      expect(res.status, label).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ error: { code: "INVALID_PAYLOAD" } });
    }

    // 正常保存边界值（0 与 99999999，trim 后恰好 80 字符，不同平台同名套餐共存）
    const maxLenPlan = "P".repeat(80);
    const saveA = await authedRequest(credsA, "PUT", {
      body: {
        revision: 0,
        platforms: basePlatforms,
        links: [],
        planPrices: [
          { platformId: " claude ", plan: "  Pro  ", usdCents: 0 },
          { platformId: "chatgpt", plan: "Pro", usdCents: 99_999_999 },
          { platformId: "claude", plan: `  ${maxLenPlan}  `, usdCents: 20000 },
        ],
      },
    });
    expect(saveA.status).toBe(200);
    await expect(saveA.json()).resolves.toMatchObject({ ok: true, data: { revision: 1 } });

    const getA1 = (await (await authedRequest(credsA, "GET")).json()) as {
      data: { revision: number; planPrices: Array<{ platformId: string; plan: string; usdCents: number }> };
    };
    expect(getA1.data.planPrices).toEqual([
      { platformId: "claude", plan: "Pro", usdCents: 0 },
      { platformId: "chatgpt", plan: "Pro", usdCents: 99_999_999 },
      { platformId: "claude", plan: maxLenPlan, usdCents: 20000 },
    ]);

    // 用户 B 隔离：看不到用户 A 的标价，独立写入不影响用户 A
    const saveB = await authedRequest(credsB, "PUT", {
      body: {
        revision: 0,
        platforms: [{ id: "claude", name: "Claude", pinned: false }],
        links: [],
        planPrices: [{ platformId: "claude", plan: "Pro", usdCents: 1800 }],
      },
    });
    expect(saveB.status).toBe(200);

    // 旧客户端 PUT（不传 planPrices）同时删除 chatgpt 并重命名 claude -> 保留 claude，清除 chatgpt
    const legacyPutA = await authedRequest(credsA, "PUT", {
      body: {
        revision: 1,
        platforms: [{ id: "claude", name: "Anthropic Claude", pinned: true }],
        links: [],
      },
    });
    expect(legacyPutA.status).toBe(200);

    const getA2 = (await (await authedRequest(credsA, "GET")).json()) as {
      data: { planPrices: Array<{ platformId: string; plan: string; usdCents: number }> };
    };
    expect(getA2.data.planPrices).toEqual([
      { platformId: "claude", plan: "Pro", usdCents: 0 },
      { platformId: "claude", plan: maxLenPlan, usdCents: 20000 },
    ]);

    // 显式传 planPrices: [] 清空用户 A，但不影响用户 B
    const clearA = await authedRequest(credsA, "PUT", {
      body: {
        revision: 2,
        platforms: [{ id: "claude", name: "Anthropic Claude", pinned: true }],
        links: [],
        planPrices: [],
      },
    });
    expect(clearA.status).toBe(200);

    const getA3 = (await (await authedRequest(credsA, "GET")).json()) as {
      data: { planPrices: unknown[] };
    };
    expect(getA3.data.planPrices).toEqual([]);

    const getB = (await (await authedRequest(credsB, "GET")).json()) as {
      data: { planPrices: Array<{ platformId: string; plan: string; usdCents: number }> };
    };
    expect(getB.data.planPrices).toEqual([{ platformId: "claude", plan: "Pro", usdCents: 1800 }]);
  });
});
