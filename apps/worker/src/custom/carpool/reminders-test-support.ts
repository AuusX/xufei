import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { createDefaultAppSettings } from "@renewlet/shared/settings-defaults";
import { subscriptionDerivedBulkMutationPlan } from "../../subscription-derived-state";
import { subscriptionRow, TransactionalD1Database } from "../../subscription-d1-test-support";
import type { Env, SubscriptionRow } from "../../types";
import { ensureCarpoolSchema } from "./schema";

export interface RecordedWebhookRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export interface MockFetchController {
  requests: RecordedWebhookRequest[];
  dnsRequests: number;
  setWebhookHandler: (handler: (req: RecordedWebhookRequest) => Response | Promise<Response>) => void;
  restore: () => void;
}

/**
 * 拦截全部外发 `fetch`：放行本地模拟 DoH（返回公网 IP `93.184.216.34`）与测试 webhook，
 * 拒绝任何未预期的外部请求，保证测试绝不产生真实网络外发。
 */
export function installLocalWebhookFetchMock(
  initialHandler?: (req: RecordedWebhookRequest) => Response | Promise<Response>,
): MockFetchController {
  const requests: RecordedWebhookRequest[] = [];
  let dnsRequests = 0;
  let webhookHandler: (req: RecordedWebhookRequest) => Response | Promise<Response> =
    initialHandler ?? (() => new Response("ok", { status: 200 }));

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "cloudflare-dns.com" && url.pathname === "/dns-query") {
      dnsRequests += 1;
      const type = url.searchParams.get("type");
      const answer = type === "A" ? [{ data: "93.184.216.34" }] : [];
      return new Response(JSON.stringify({ Status: 0, Answer: answer }), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });
    }
    if (url.hostname.endsWith(".example") || url.hostname.endsWith(".test")) {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      const recorded: RecordedWebhookRequest = { url: req.url, method: req.method, headers, body };
      requests.push(recorded);
      return await webhookHandler(recorded);
    }
    throw new Error(`Unexpected outbound fetch in test: ${req.url}`);
  });

  return {
    requests,
    get dnsRequests() {
      return dnsRequests;
    },
    setWebhookHandler(handler) {
      webhookHandler = handler;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

export interface CarpoolReminderFixture {
  db: DatabaseSync;
  env: Env;
}

/** 建立应用全量上游迁移（0001..0048）的真实本地 SQLite 测试库；可选是否预建拼车表。 */
export async function createCarpoolReminderFixture(options: { initCarpoolSchema?: boolean } = {}): Promise<CarpoolReminderFixture> {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(new URL("../../../migrations/", import.meta.url)).filter((item) => item.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }
  const env: Env = {
    DB: new TransactionalD1Database(db) as unknown as D1Database,
    ASSETS: {} as Fetcher,
    ASSETS_BUCKET: {} as R2Bucket,
  };
  if (options.initCarpoolSchema !== false) {
    await ensureCarpoolSchema(env);
  }
  return { db, env };
}

export interface SeedUserOptions {
  id: string;
  timezone?: string;
  banned?: boolean;
  /** 上游普通日常通知下一次到期时间（设在遥远未来即模拟「仅开拼车用户」）。 */
  nextDailyNotificationDueAtUtc?: string;
  settingsOverrides?: Record<string, unknown>;
  carpoolWebhook?: {
    enabled: boolean;
    url?: string;
    method?: "GET" | "POST";
    headers?: string;
    payload?: string;
    updatedAt?: string;
  };
}

export function seedUser(db: DatabaseSync, options: SeedUserOptions): void {
  const now = "2026-09-01T00:00:00.000Z";
  const settings = {
    ...createDefaultAppSettings(),
    timezone: options.timezone ?? "UTC",
    ...(options.settingsOverrides ?? {}),
  };
  db.prepare(
    `INSERT INTO users (id, email, name, role, banned, password_hash, created_at, updated_at)
     VALUES (?, ?, ?, 'user', ?, '', ?, ?)`,
  ).run(options.id, `${options.id}@example.test`, options.id, options.banned ? 1 : 0, now, now);
  db.prepare(`INSERT INTO settings (user_id, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(options.id, JSON.stringify(settings), now, now);
  db.prepare(
    `INSERT INTO subscription_scheduler_state (user_id, next_daily_notification_due_at_utc, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(options.id, options.nextDailyNotificationDueAtUtc ?? "2099-01-01T00:00:00Z", now, now);
  db.prepare(`INSERT INTO subscription_user_stats (user_id, created_at, updated_at) VALUES (?, ?, ?)`)
    .run(options.id, now, now);

  if (options.carpoolWebhook) {
    const wh = options.carpoolWebhook;
    const updatedAt = wh.updatedAt ?? now;
    db.prepare(
      `INSERT INTO carpool_notification (user_id, enabled, webhook_url, webhook_method, webhook_headers, webhook_payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      options.id,
      wh.enabled ? 1 : 0,
      wh.url ?? "https://hooks.example/carpool",
      wh.method ?? "POST",
      wh.headers ?? "",
      wh.payload ?? "",
      updatedAt,
      updatedAt,
    );
  }
}

export interface SeedCarpoolMemberInput {
  id: string;
  name: string;
  status?: "active" | "paused" | "expired";
  joinDate?: string | null;
  expiryDate?: string | null;
  billingCycle?: "monthly" | "quarterly" | "yearly" | "custom";
  customDays?: number | null;
  autoCalcExpiry?: boolean;
  reminderDays?: number;
  wechat?: string | null;
  email?: string | null;
  remindedFor?: string | null;
  updatedAt?: string;
}

export async function seedCarpoolSubscription(
  fixture: CarpoolReminderFixture,
  input: {
    userId: string;
    subId: string;
    name?: string;
    planId?: string | null;
    subStatus?: SubscriptionRow["status"];
    costSharingEnabled?: boolean;
    members: SeedCarpoolMemberInput[];
    subOverrides?: Partial<SubscriptionRow>;
    now?: Date;
  },
): Promise<void> {
  const { db, env } = fixture;
  const stamp = (input.now ?? new Date("2026-09-01T00:00:00.000Z")).toISOString();
  const costSharingJson = input.members.length > 0
    ? JSON.stringify({
        enabled: input.costSharingEnabled ?? true,
        splitMode: "equal",
        members: input.members.map((m) => ({ id: m.id, name: m.name })),
      })
    : "{}";
  const row = subscriptionRow(input.subId, {
    user_id: input.userId,
    name: input.name ?? `Car ${input.subId}`,
    status: input.subStatus ?? "active",
    cost_sharing_json: costSharingJson,
    created_at: stamp,
    updated_at: stamp,
    ...(input.subOverrides ?? {}),
  });
  const settingsRow = db.prepare(`SELECT settings_json FROM settings WHERE user_id = ?`).get(input.userId) as { settings_json?: string } | undefined;
  const settings = settingsRow?.settings_json
    ? { ...createDefaultAppSettings(), ...(JSON.parse(settingsRow.settings_json) as Record<string, unknown>) }
    : createDefaultAppSettings();
  const plan = subscriptionDerivedBulkMutationPlan(env, [{ before: null, after: row, kind: "create" }], settings, input.now ?? new Date(stamp));
  await env.DB.batch([...plan.beforeFact, plan.fact, ...plan.afterFact]);

  if (input.planId !== null) {
    const planId = input.planId ?? `plan-${input.userId}`;
    db.prepare(`INSERT OR IGNORE INTO carpool_plan (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(planId, input.userId, `Plan ${planId}`, stamp, stamp);
    db.prepare(`INSERT OR IGNORE INTO carpool_plan_subscription (user_id, plan_id, subscription_id, created_at) VALUES (?, ?, ?, ?)`)
      .run(input.userId, planId, input.subId, stamp);
  }

  for (const member of input.members) {
    const updatedAt = member.updatedAt ?? stamp;
    db.prepare(
      `INSERT INTO carpool_member_meta
         (user_id, subscription_id, member_id, join_date, expiry_date, status, billing_cycle, custom_days, auto_calc_expiry, reminder_days, wechat, email, amount_cny, reminded_for, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      input.userId,
      input.subId,
      member.id,
      member.joinDate ?? null,
      member.expiryDate ?? null,
      member.status ?? "active",
      member.billingCycle ?? "monthly",
      member.customDays ?? null,
      member.autoCalcExpiry ? 1 : 0,
      member.reminderDays ?? 3,
      member.wechat ?? null,
      member.email ?? null,
      member.remindedFor ?? null,
      updatedAt,
      updatedAt,
    );
  }
}

export interface SqlCounterHandle {
  db: D1Database;
  getCount: () => number;
  reset: () => void;
}

/** 统计底层 D1Database 实际执行的 SQL 条数（batch 按语句数逐条计入，用于校验预算日志不漏报、不双计）。 */
export function createCountingD1(database: D1Database): SqlCounterHandle {
  let count = 0;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (property === "all" || property === "first" || property === "run" || property === "raw") {
          return (...args: unknown[]) => {
            count += 1;
            return Reflect.apply(target[property], target, args) as unknown;
          };
        }
        return Reflect.get(target, property) as unknown;
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  const db = new Proxy(database, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          count += statements.length;
          return target.batch(statements.map((statement) => originals.get(statement) ?? statement));
        };
      }
      return Reflect.get(target, property) as unknown;
    },
  });
  return {
    db,
    getCount: () => count,
    reset: () => {
      count = 0;
    },
  };
}

export function readRemindedMap(db: DatabaseSync, userId: string): Map<string, string | null> {
  const rows = db.prepare(`SELECT subscription_id, member_id, reminded_for FROM carpool_member_meta WHERE user_id = ?`).all(userId) as Array<{
    subscription_id: string;
    member_id: string;
    reminded_for: string | null;
  }>;
  return new Map(rows.map((row) => [`${row.subscription_id}:${row.member_id}`, row.reminded_for ?? null]));
}
