import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../index";
import { runCronTick } from "../../cron";
import { CronBudget } from "../../cron-budget";
import { notificationSenders } from "../../notification-channel-send";
import {
  carpoolCheckpointStatement,
  carpoolClaimGuard,
  claimCarpoolReminderAccount,
  enqueueCarpoolReminderAccounts,
} from "./reminder-progress";
import { runCarpoolReminders } from "./reminders";
import {
  createCarpoolReminderFixture,
  createCountingD1,
  installLocalWebhookFetchMock,
  readRemindedMap,
  seedCarpoolSubscription,
  seedUser,
} from "./reminders-test-support";

vi.mock("../../smtp", () => ({ notificationSmtpConfig: vi.fn(), sendSmtpEmail: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("carpool reminders concurrency, batching, fairness, budget breakpoints, and coexistence", () => {
  it("prevents duplicate delivery on concurrent triggers and fences stale lease commits", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-concurrent", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-concurrent",
        subId: "sub-c",
        members: [{ id: "m1", name: "Concurrent", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      const t0 = new Date("2026-09-08T09:00:00.000Z");
      await Promise.all([runCronTick(fixture.env, t0), runCronTick(fixture.env, t0), runCronTick(fixture.env, t0)]);
      expect(mockFetch.requests).toHaveLength(1);

      // 显式验证租约过期接管与迟到提交回滚
      seedUser(fixture.db, { id: "usr-lease", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await enqueueCarpoolReminderAccounts(fixture.env, t0);
      const firstClaim = await claimCarpoolReminderAccount(fixture.env, t0);
      expect(firstClaim?.user_id).toBe("usr-lease");
      expect(await claimCarpoolReminderAccount(fixture.env, new Date(t0.getTime() + 60_000))).toBeNull();

      const takeover = await claimCarpoolReminderAccount(fixture.env, new Date(t0.getTime() + 16 * 60_000));
      expect(takeover?.user_id).toBe("usr-lease");
      expect(takeover?.claim_token).not.toBe(firstClaim?.claim_token);

      await expect(
        fixture.env.DB.batch([
          carpoolClaimGuard(fixture.env, firstClaim!),
          carpoolCheckpointStatement(fixture.env, firstClaim!, {
            state: "settled",
            localDate: "2026-09-08",
            timeZone: "UTC",
            cursorSubId: "",
            cursorMemberId: "",
            cooldownUntilUtc: null,
            nextCheckAtUtc: "2026-09-09T09:00:00.000Z",
            windowEndUtc: "2026-09-08T10:00:00.000Z",
            updatedAt: t0.toISOString(),
          }),
        ]),
      ).rejects.toThrow();
      expect(fixture.db.prepare("SELECT claim_token, state FROM carpool_reminder_progress WHERE user_id = 'usr-lease'").get()).toMatchObject({
        claim_token: takeover?.claim_token,
        state: "idle",
      });
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("caps each message at 20 members, commits successful batches immediately, and resumes partial failures after cooldown", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-batch", timezone: "UTC", carpoolWebhook: { enabled: true } });
      const batch1Members = Array.from({ length: 18 }, (_, i) => ({
        id: `m-${String(i + 1).padStart(2, "0")}`,
        name: `Member ${String(i + 1).padStart(2, "0")}`,
        expiryDate: "2026-09-10",
        reminderDays: 3,
      }));
      const batch2Members = Array.from({ length: 17 }, (_, i) => ({
        id: `m-${String(i + 19).padStart(2, "0")}`,
        name: `Member ${String(i + 19).padStart(2, "0")}`,
        expiryDate: "2026-09-10",
        reminderDays: 3,
      }));
      await seedCarpoolSubscription(fixture, { userId: "usr-batch", subId: "sub-01", members: batch1Members });
      await seedCarpoolSubscription(fixture, { userId: "usr-batch", subId: "sub-02", members: batch2Members });

      // Tick 1: 发出前 20 人（sub-01 的 18 人 + sub-02 的 2 人），立即标记这 20 人
      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));
      expect(mockFetch.requests).toHaveLength(1);
      expect(mockFetch.requests[0]!.body.match(/车友：/g)).toHaveLength(20);
      const afterFirst = readRemindedMap(fixture.db, "usr-batch");
      expect([...afterFirst.values()].filter((v) => v === "2026-09-10")).toHaveLength(20);

      // Tick 2: 第 2 批（剩余 15 人）失败 -> 前 20 人保持已标记，后 15 人不标记并进入 30 分钟冷却
      mockFetch.setWebhookHandler(() => new Response("temporary error", { status: 503 }));
      await runCronTick(fixture.env, new Date("2026-09-08T09:01:00.000Z"));
      expect(mockFetch.requests).toHaveLength(2);
      expect(mockFetch.requests[1]!.body.match(/车友：/g)).toHaveLength(15);
      expect([...readRemindedMap(fixture.db, "usr-batch").values()].filter((v) => v === "2026-09-10")).toHaveLength(20);

      // 冷却中不重发
      mockFetch.setWebhookHandler(() => new Response("ok", { status: 200 }));
      await runCronTick(fixture.env, new Date("2026-09-08T09:20:00.000Z"));
      expect(mockFetch.requests).toHaveLength(2);

      // 冷却后仅续发剩余 15 人，绝不重发前 20 人
      await runCronTick(fixture.env, new Date("2026-09-08T09:31:00.000Z"));
      expect(mockFetch.requests).toHaveLength(3);
      expect(mockFetch.requests[2]!.body.match(/车友：/g)).toHaveLength(15);
      expect(mockFetch.requests[2]!.body).not.toContain("Member 01");
      expect(mockFetch.requests[2]!.body).toContain("Member 35");
      expect([...readRemindedMap(fixture.db, "usr-batch").values()].filter((v) => v === "2026-09-10")).toHaveLength(35);
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("rotates fairly across users so a large account never starves another user", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-a", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/a" } });
      seedUser(fixture.db, { id: "usr-b", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/b" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-a",
        subId: "sub-a1",
        members: Array.from({ length: 20 }, (_, i) => ({ id: `a1-${String(i).padStart(2, "0")}`, name: `A1-${i}`, expiryDate: "2026-09-10", reminderDays: 3 })),
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-a",
        subId: "sub-a2",
        members: Array.from({ length: 10 }, (_, i) => ({ id: `a2-${String(i).padStart(2, "0")}`, name: `A2-${i}`, expiryDate: "2026-09-10", reminderDays: 3 })),
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-b",
        subId: "sub-b1",
        members: [{ id: "b1", name: "B-Only", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-08T09:01:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-08T09:02:00.000Z"));

      // Tick 1: usr-a (第 1 批 20 人) -> Tick 2: 轮转到 usr-b (1 人) -> Tick 3: 回到 usr-a (第 2 批 10 人)
      expect(mockFetch.requests.map((r) => r.url)).toEqual([
        "https://hooks.example/a",
        "https://hooks.example/b",
        "https://hooks.example/a",
      ]);
      expect(mockFetch.requests[0]!.body.match(/车友：/g)).toHaveLength(20);
      expect(mockFetch.requests[1]!.body.match(/车友：/g)).toHaveLength(1);
      expect(mockFetch.requests[2]!.body.match(/车友：/g)).toHaveLength(10);
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("defers cleanly at low SQL or external budget breakpoints without sending, then resumes on fresh budget", async () => {
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-budget", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-budget",
        subId: "sub-budget",
        members: [{ id: "m1", name: "BudgetUser", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      const now = new Date("2026-09-08T09:00:00.000Z");

      // 断点 1：剩余 SQL 不足启动阈值（已用 46，仅剩 4）
      const tightStart = new CronBudget();
      tightStart.consumeSql(46);
      const r1 = await runCarpoolReminders(fixture.env, now, tightStart);
      expect(r1.outcome).toBe("deferred");
      expect(mockFetch.requests).toHaveLength(0);

      // 断点 2：够读候选但不足外发前提交预留（已用 40，读完候选后剩余 < 6）-> 绝不外发并释放租约
      const tightCommit = new CronBudget();
      tightCommit.consumeSql(40);
      const r2 = await runCarpoolReminders(fixture.env, now, tightCommit);
      expect(r2.outcome).toBe("deferred");
      expect(mockFetch.requests).toHaveLength(0);
      expect(tightCommit.used.sql).toBeLessThanOrEqual(50);
      expect(fixture.db.prepare("SELECT claim_token FROM carpool_reminder_progress WHERE user_id = 'usr-budget'").get()?.["claim_token"]).toBeNull();

      // 断点 3：外发额度不足 3 次（已用 48，剩 2）-> 连 DoH 都不发，干净延后
      const tightExt = new CronBudget();
      tightExt.consumeExternal(48);
      const dnsBefore = mockFetch.dnsRequests;
      const r3 = await runCarpoolReminders(fixture.env, now, tightExt);
      expect(r3.outcome).toBe("deferred");
      expect(mockFetch.dnsRequests).toBe(dnsBefore);
      expect(mockFetch.requests).toHaveLength(0);

      // 正常额度续跑：一次成功送达并记去重
      const fresh = new CronBudget();
      const r4 = await runCarpoolReminders(fixture.env, now, fresh);
      expect(r4.outcome).toBe("processed");
      expect(mockFetch.requests).toHaveLength(1);
      expect(fresh.used.sql).toBeLessThanOrEqual(50);
      expect(readRemindedMap(fixture.db, "usr-budget").get("sub-budget:m1")).toBe("2026-09-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("prevents carpool starvation on odd minutes when upstream notifications exhaust the even-minute budget", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-09-08T09:00:00.000Z");
    vi.setSystemTime(start);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // 模拟上游通知渠道在偶数分钟耗尽全部 50 次外发预算
    const ordinarySender = vi.spyOn(notificationSenders, "webhook").mockImplementation(async (ctx) => {
      const budget = ctx.budget;
      if (budget) {
        const remaining = 50 - budget.used.externalReserved - budget.used.externalRequests;
        if (remaining > 0) budget.consumeExternal(remaining);
      }
    });
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-heavy-upstream",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2026-09-08T09:00:00Z",
        settingsOverrides: {
          notificationTimeLocal: "09:00",
          enabledChannels: ["webhook"],
          webhookUrl: "https://ordinary.example/heavy",
        },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-heavy-upstream",
        subId: "sub-heavy",
        planId: null,
        subOverrides: { auto_renew: 0, start_date: "2026-08-11", next_billing_date: "2026-09-11", reminder_days: 3 },
        members: [],
        now: start,
      });
      // 把 usr-heavy-upstream 直接放在 notification 阶段，让偶数分钟 09:00 立即耗尽外发额度
      fixture.db.prepare(
        `INSERT INTO cron_progress (user_id, phase, scheduled_at_utc, time_zone, notification_time_local)
         VALUES ('usr-heavy-upstream', 'notification', '2026-09-08T09:00:00Z', 'UTC', '09:00')`,
      ).run();

      seedUser(fixture.db, {
        id: "usr-carpool-starve",
        timezone: "UTC",
        carpoolWebhook: { enabled: true, url: "https://hooks.example/no-starve" },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-carpool-starve",
        subId: "sub-carpool-starve",
        members: [{ id: "m1", name: "NoStarve", expiryDate: "2026-09-10", reminderDays: 3 }],
        now: start,
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z' WHERE user_id = 'usr-carpool-starve'`,
      ).run();

      // 偶数分钟 09:00：上游先跑并耗尽 50 外发预算，拼车检测到外发额度不足干净延后（不外发、不报错）
      await runCronTick(fixture.env, start);
      expect(ordinarySender).toHaveBeenCalledTimes(1);
      expect(mockFetch.requests).toHaveLength(0);
      expect(readRemindedMap(fixture.db, "usr-carpool-starve").get("sub-carpool-starve:m1")).toBeNull();

      // 奇数分钟 09:01：拼车优先拿满预算，顺利发送且不会被上游饿死
      const t0901 = new Date("2026-09-08T09:01:00.000Z");
      vi.setSystemTime(t0901);
      await runCronTick(fixture.env, t0901);
      expect(error).not.toHaveBeenCalled();
      expect(mockFetch.requests).toHaveLength(1);
      expect(readRemindedMap(fixture.db, "usr-carpool-starve").get("sub-carpool-starve:m1")).toBe("2026-09-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("coexists with ordinary auto-renewal and notifications without starvation or budget overflow, and isolates failures", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-09-08T09:00:00.000Z");
    vi.setSystemTime(start);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ordinarySender = vi.spyOn(notificationSenders, "webhook").mockResolvedValue(undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-both",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2026-09-08T09:00:00Z",
        settingsOverrides: {
          notificationTimeLocal: "09:00",
          enabledChannels: ["webhook"],
          webhookUrl: "https://ordinary.example/notify",
        },
        carpoolWebhook: { enabled: true, url: "https://hooks.example/carpool-both" },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-both",
        subId: "sub-auto-renew",
        name: "AutoRenew Car",
        subOverrides: { auto_renew: 1, start_date: "2026-08-01", next_billing_date: "2026-08-01" },
        members: [{ id: "m1", name: "CoexistMember", expiryDate: "2026-09-10", reminderDays: 3 }],
        now: start,
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-both",
        subId: "sub-due-ordinary",
        name: "Ordinary Due Sub",
        planId: null,
        subOverrides: { auto_renew: 0, start_date: "2026-08-11", next_billing_date: "2026-09-11", reminder_days: 3 },
        members: [],
        now: start,
      });

      for (let tick = 0; tick < 8; tick++) {
        const now = new Date(start.getTime() + tick * 60_000);
        vi.setSystemTime(now);
        await runCronTick(fixture.env, now);
      }

      expect(error).not.toHaveBeenCalled();
      expect(ordinarySender).toHaveBeenCalledTimes(1);
      expect(mockFetch.requests).toHaveLength(1);
      expect(fixture.db.prepare("SELECT next_billing_date FROM subscriptions WHERE id = 'sub-auto-renew'").get()?.["next_billing_date"]).toBe("2026-10-01");
      expect(readRemindedMap(fixture.db, "usr-both").get("sub-auto-renew:m1")).toBe("2026-09-10");
      const resources = info.mock.calls.filter(([event]) => event === "cron_resources").map(([, payload]) => payload as { sql: number; externalRequests: number });
      const tickResources = info.mock.calls.filter(([event]) => event === "cron_tick_resources").map(([, payload]) => payload as { sql: number; externalRequests: number; externalReserved: number });
      expect(resources).toHaveLength(8);
      expect(tickResources).toHaveLength(8);
      expect(Math.max(...tickResources.map((r) => r.sql))).toBeLessThanOrEqual(50);
      expect(Math.max(...tickResources.map((r) => r.externalRequests + r.externalReserved))).toBeLessThanOrEqual(50);

      // 验证拼车故障与上游隔离：破坏 carpool_reminder_progress 写入不影响另一账号上游续订
      seedUser(fixture.db, {
        id: "usr-upstream-isolated",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2026-09-08T09:10:00Z",
        carpoolWebhook: { enabled: true },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-upstream-isolated",
        subId: "sub-iso",
        subOverrides: { auto_renew: 1, start_date: "2026-08-01", next_billing_date: "2026-08-01" },
        members: [{ id: "m-iso", name: "Iso", expiryDate: "2026-09-10", reminderDays: 3 }],
        now: start,
      });
      fixture.db.exec(
        `CREATE TRIGGER break_carpool_progress BEFORE INSERT ON carpool_reminder_progress
         BEGIN SELECT RAISE(ABORT, 'carpool boom'); END`,
      );
      const tIso = new Date("2026-09-08T09:10:00.000Z");
      vi.setSystemTime(tIso);
      await runCronTick(fixture.env, tIso);
      expect(fixture.db.prepare("SELECT next_billing_date FROM subscriptions WHERE id = 'sub-iso'").get()?.["next_billing_date"]).toBe("2026-10-01");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("does not schedule, send, or write D1 during maintenance mode", async () => {
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-maint", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-maint",
        subId: "sub-maint",
        members: [{ id: "m1", name: "Maint", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      const maintEnv = { ...fixture.env, RENEWLET_MAINTENANCE_MODE: "true" };
      await worker.scheduled?.(
        { scheduledTime: Date.parse("2026-09-08T09:00:00.000Z"), cron: "* * * * *", noRetry: vi.fn() },
        maintEnv,
        {} as ExecutionContext,
      );
      const direct = await runCarpoolReminders(maintEnv, new Date("2026-09-08T09:00:00.000Z"));
      expect(direct.outcome).toBe("maintenance");
      expect(mockFetch.requests).toHaveLength(0);
      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM carpool_reminder_progress").get()?.["n"]).toBe(0);
      expect(readRemindedMap(fixture.db, "usr-maint").get("sub-maint:m1")).toBeNull();
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("purges orphan carpool rows in bounded batches (<=50 per tick) without touching live rows", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-orphan", timezone: "UTC" });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-orphan",
        subId: "sub-live",
        members: [{ id: "m-live", name: "Live", expiryDate: "2026-09-20", reminderDays: 3 }],
      });
      const now = "2026-09-01T00:00:00.000Z";
      for (let i = 0; i < 120; i++) {
        fixture.db.prepare(
          `INSERT INTO carpool_member_meta (user_id, subscription_id, member_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        ).run("usr-orphan", `deleted-sub-${i}`, `m-${i}`, now, now);
      }

      const orphanCount = () =>
        Number(fixture.db.prepare("SELECT COUNT(*) AS n FROM carpool_member_meta WHERE subscription_id LIKE 'deleted-sub-%'").get()?.["n"]);

      await runCronTick(fixture.env, new Date("2026-09-08T07:00:00.000Z"));
      expect(orphanCount()).toBe(70);
      await runCronTick(fixture.env, new Date("2026-09-08T07:01:00.000Z"));
      expect(orphanCount()).toBe(20);
      await runCronTick(fixture.env, new Date("2026-09-08T07:02:00.000Z"));
      expect(orphanCount()).toBe(0);
      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM carpool_member_meta WHERE subscription_id = 'sub-live'").get()?.["n"]).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  it("lazily upgrades a legacy 6-table carpool database on first cron tick while preserving existing rows", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture({ initCarpoolSchema: false });
    try {
      // 模拟 0040 旧库中仅存在的 6 张拼车表（缺少 carpool_reminder_progress 和 carpool_notification_log.kind）
      fixture.db.exec(`
        CREATE TABLE carpool_member_meta (
          user_id TEXT NOT NULL, subscription_id TEXT NOT NULL, member_id TEXT NOT NULL,
          join_date TEXT, expiry_date TEXT, status TEXT, billing_cycle TEXT, custom_days INTEGER,
          auto_calc_expiry INTEGER, reminder_days INTEGER, wechat TEXT, email TEXT, amount_cny REAL,
          reminded_for TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, subscription_id, member_id)
        );
        CREATE TABLE carpool_subscription_meta (
          user_id TEXT NOT NULL, subscription_id TEXT NOT NULL, account TEXT, card_last4 TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, subscription_id)
        );
        CREATE TABLE carpool_plan (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE carpool_plan_subscription (
          user_id TEXT NOT NULL, plan_id TEXT NOT NULL, subscription_id TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (plan_id, subscription_id)
        );
        CREATE TABLE carpool_notification (
          user_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, webhook_url TEXT, webhook_method TEXT,
          webhook_headers TEXT, webhook_payload TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id)
        );
        CREATE TABLE carpool_notification_log (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT, context TEXT
        );
      `);
      seedUser(fixture.db, { id: "usr-legacy", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-legacy",
        subId: "sub-legacy",
        members: [{ id: "m-legacy", name: "LegacyMember", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      // 插入一条旧格式的测试失败日志（无 kind 列，仅 context='测试发送'），不得阻塞定时提醒
      fixture.db.prepare(
        `INSERT INTO carpool_notification_log (id, user_id, created_at, ok, error, context) VALUES ('old-test', 'usr-legacy', '2026-09-08T08:55:00.000Z', 0, 'old err', '测试发送')`,
      ).run();

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));

      expect(mockFetch.requests).toHaveLength(1);
      expect(readRemindedMap(fixture.db, "usr-legacy").get("sub-legacy:m-legacy")).toBe("2026-09-10");
      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM carpool_notification_log WHERE id = 'old-test'").get()?.["n"]).toBe(1);
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("resumes directly at the failed cursor after cooldown even with >3 pages of non-due subscriptions ahead", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-cooldown-cursor", timezone: "UTC", carpoolWebhook: { enabled: true } });
      // 在待提醒批次之前造 65 条无关订阅（> 3 页空扫描，每页 20 条）
      for (let i = 1; i <= 65; i++) {
        const id = `sub-${String(i).padStart(3, "0")}`;
        await seedCarpoolSubscription(fixture, {
          userId: "usr-cooldown-cursor",
          subId: id,
          members: [{ id: `m-${id}`, name: `Future-${i}`, expiryDate: "2026-09-25", reminderDays: 3 }],
        });
      }
      // 第 66 条含 25 位到期成员（第 1 批 20 人成功，第 2 批余下 5 人 + 第 67 条 3 人 = 8 人失败）
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cooldown-cursor",
        subId: "sub-066",
        members: Array.from({ length: 25 }, (_, i) => ({
          id: `m-${String(i + 1).padStart(2, "0")}`,
          name: `Due-${String(i + 1).padStart(2, "0")}`,
          expiryDate: "2026-09-10",
          reminderDays: 3,
        })),
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cooldown-cursor",
        subId: "sub-067",
        members: Array.from({ length: 3 }, (_, i) => ({
          id: `m-${String(i + 26).padStart(2, "0")}`,
          name: `Due-${String(i + 26).padStart(2, "0")}`,
          expiryDate: "2026-09-10",
          reminderDays: 3,
        })),
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state
         SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z'
         WHERE user_id = 'usr-cooldown-cursor'`,
      ).run();

      // Tick 1 (09:00): 扫过前 3 页（sub-001..sub-060）空页后落游标 active@sub-060
      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));
      expect(mockFetch.requests).toHaveLength(0);
      expect(
        fixture.db.prepare("SELECT state, cursor_sub_id, cursor_member_id FROM carpool_reminder_progress WHERE user_id = ?").get("usr-cooldown-cursor"),
      ).toMatchObject({ state: "active", cursor_sub_id: "sub-060", cursor_member_id: "" });

      // Tick 2 (09:01): 接着 sub-060 发送第 1 批 20 人成功，游标推进到 (sub-066, m-20)
      await runCronTick(fixture.env, new Date("2026-09-08T09:01:00.000Z"));
      expect(mockFetch.requests).toHaveLength(1);
      expect(mockFetch.requests[0]!.body.match(/车友：/g)).toHaveLength(20);
      expect(
        fixture.db.prepare("SELECT state, cursor_sub_id, cursor_member_id FROM carpool_reminder_progress WHERE user_id = ?").get("usr-cooldown-cursor"),
      ).toMatchObject({ state: "active", cursor_sub_id: "sub-066", cursor_member_id: "m-20" });

      // Tick 3 (09:02): 第 2 批（剩余 8 人）失败 -> 存 state='cooldown' 且保留游标 (sub-066, m-20)
      mockFetch.setWebhookHandler(() => new Response("upstream 503", { status: 503 }));
      await runCronTick(fixture.env, new Date("2026-09-08T09:02:00.000Z"));
      expect(mockFetch.requests).toHaveLength(2);
      expect(mockFetch.requests[1]!.body.match(/车友：/g)).toHaveLength(8);
      expect(
        fixture.db.prepare("SELECT state, local_date, cursor_sub_id, cursor_member_id FROM carpool_reminder_progress WHERE user_id = ?").get("usr-cooldown-cursor"),
      ).toMatchObject({ state: "cooldown", local_date: "2026-09-08", cursor_sub_id: "sub-066", cursor_member_id: "m-20" });

      // 冷却结束后的第一轮（09:32）：必须直接接着 (sub-066, m-20) 续发这 8 人，而不是从头再扫 3 页空订阅
      mockFetch.setWebhookHandler(() => new Response("ok", { status: 200 }));
      await runCronTick(fixture.env, new Date("2026-09-08T09:32:00.000Z"));
      expect(mockFetch.requests).toHaveLength(3);
      expect(mockFetch.requests[2]!.body.match(/车友：/g)).toHaveLength(8);
      expect(mockFetch.requests[2]!.body).toContain("Due-21");
      expect(mockFetch.requests[2]!.body).toContain("Due-28");
      expect(mockFetch.requests[2]!.body).not.toContain("Due-01");
      expect(mockFetch.requests[2]!.body).not.toContain("Due-20");

      const reminded = readRemindedMap(fixture.db, "usr-cooldown-cursor");
      expect([...reminded.values()].filter((v) => v === "2026-09-10")).toHaveLength(28);
      expect(
        fixture.db.prepare("SELECT state, cursor_sub_id, cursor_member_id FROM carpool_reminder_progress WHERE user_id = ?").get("usr-cooldown-cursor"),
      ).toMatchObject({ state: "settled", cursor_sub_id: "", cursor_member_id: "" });
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("resets cooldown cursor safely across local date and timezone boundaries", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      // 场景 A：跨日期边界——昨日留下 cooldown + 游标 sub-050，次日 09:00 恢复时必须从头扫描，不能遗漏 sub-001
      seedUser(fixture.db, { id: "usr-cross-date", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/date" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-date",
        subId: "sub-001",
        members: [{ id: "m-early", name: "EarlyNextDay", expiryDate: "2026-09-12", reminderDays: 3 }],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-date",
        subId: "sub-060",
        members: [{ id: "m-late", name: "LateNextDay", expiryDate: "2026-09-12", reminderDays: 3 }],
      });
      fixture.db.prepare(
        `INSERT INTO carpool_reminder_progress
           (user_id, state, local_date, time_zone, cursor_sub_id, cursor_member_id, served_at_utc, cooldown_until_utc, next_check_at_utc, window_end_utc, updated_at)
         VALUES ('usr-cross-date', 'cooldown', '2026-09-08', 'UTC', 'sub-050', 'm-x', '2026-09-08T09:02:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T10:00:00.000Z', '2026-09-08T09:02:00.000Z')`,
      ).run();

      await runCronTick(fixture.env, new Date("2026-09-09T09:00:00.000Z"));
      expect(mockFetch.requests).toHaveLength(1);
      expect(mockFetch.requests[0]!.body).toContain("EarlyNextDay");
      expect(mockFetch.requests[0]!.body).toContain("LateNextDay");

      // 场景 B：跨时区边界——同一本地日期、同一 09:00 窗口下时区从 UTC 改为 Atlantic/Reykjavik
      seedUser(fixture.db, { id: "usr-cross-tz", timezone: "Atlantic/Reykjavik", carpoolWebhook: { enabled: true, url: "https://hooks.example/tz" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-tz",
        subId: "sub-tz-001",
        members: [{ id: "m-tz-early", name: "TzEarly", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-tz",
        subId: "sub-tz-060",
        members: [{ id: "m-tz-late", name: "TzLate", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state
         SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z'
         WHERE user_id IN ('usr-cross-date', 'usr-cross-tz')`,
      ).run();
      // 仍在冷却期内因时区变更被唤醒：必须清空旧时区游标，不得把旧游标带进新时区
      fixture.db.prepare(
        `INSERT INTO carpool_reminder_progress
           (user_id, state, local_date, time_zone, cursor_sub_id, cursor_member_id, served_at_utc, cooldown_until_utc, next_check_at_utc, window_end_utc, updated_at)
         VALUES ('usr-cross-tz', 'cooldown', '2026-09-08', 'UTC', 'sub-tz-050', 'm-x', '2026-09-08T09:02:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T10:00:00.000Z', '2026-09-08T09:02:00.000Z')`,
      ).run();

      await runCronTick(fixture.env, new Date("2026-09-08T09:15:00.000Z"));
      expect(mockFetch.requests).toHaveLength(1); // 仍在冷却，不外发
      expect(
        fixture.db.prepare("SELECT state, time_zone, cursor_sub_id, cursor_member_id FROM carpool_reminder_progress WHERE user_id = ?").get("usr-cross-tz"),
      ).toMatchObject({ state: "cooldown", time_zone: "Atlantic/Reykjavik", cursor_sub_id: "", cursor_member_id: "" });

      // 冷却后从头扫描，命中 sub-tz-001 与 sub-tz-060
      await runCronTick(fixture.env, new Date("2026-09-08T09:32:00.000Z"));
      expect(mockFetch.requests).toHaveLength(2);
      expect(mockFetch.requests[1]!.body).toContain("TzEarly");
      expect(mockFetch.requests[1]!.body).toContain("TzLate");

      // 场景 C：冷却已过期后才遇到时区变更（无中间冷却 tick），samePass 也必须因 time_zone 不一致重置游标
      seedUser(fixture.db, { id: "usr-cross-tz-post", timezone: "Atlantic/Reykjavik", carpoolWebhook: { enabled: true, url: "https://hooks.example/tz-post" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-tz-post",
        subId: "sub-tzp-001",
        members: [{ id: "m-tzp-early", name: "TzPostEarly", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cross-tz-post",
        subId: "sub-tzp-060",
        members: [{ id: "m-tzp-late", name: "TzPostLate", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state
         SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z'
         WHERE user_id = 'usr-cross-tz-post'`,
      ).run();
      fixture.db.prepare(
        `INSERT INTO carpool_reminder_progress
           (user_id, state, local_date, time_zone, cursor_sub_id, cursor_member_id, served_at_utc, cooldown_until_utc, next_check_at_utc, window_end_utc, updated_at)
         VALUES ('usr-cross-tz-post', 'cooldown', '2026-09-08', 'UTC', 'sub-tzp-050', 'm-x', '2026-09-08T09:02:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T09:32:00.000Z', '2026-09-08T10:00:00.000Z', '2026-09-08T09:02:00.000Z')`,
      ).run();

      await runCronTick(fixture.env, new Date("2026-09-08T09:33:00.000Z"));
      expect(mockFetch.requests).toHaveLength(3);
      expect(mockFetch.requests[2]!.body).toContain("TzPostEarly");
      expect(mockFetch.requests[2]!.body).toContain("TzPostLate");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("reports accurate full-tick budgets via cron_tick_resources across idle, carpool-only, mixed, odd, and even minutes without double-counting or omission", async () => {
    type TickResourceLog = {
      event: string;
      order: "carpool_first" | "upstream_first";
      upstreamPhase: string;
      carpoolOutcome: string;
      sql: number;
      externalReserved: number;
      externalRequests: number;
      storageReserved: number;
    };
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ordinarySender = vi.spyOn(notificationSenders, "webhook").mockResolvedValue(undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture({ initCarpoolSchema: false });
    const sqlCounter = createCountingD1(fixture.env.DB);
    const countedEnv = { ...fixture.env, DB: sqlCounter.db };

    const runMeasuredTick = async (now: Date) => {
      info.mockClear();
      sqlCounter.reset();
      const extBefore = mockFetch.dnsRequests + mockFetch.requests.length;
      await runCronTick(countedEnv, now);
      const actualSql = sqlCounter.getCount();
      const actualExternal = mockFetch.dnsRequests + mockFetch.requests.length - extBefore;
      const upstreamEvents = info.mock.calls.filter(([event]) => event === "cron_resources").map(([, payload]) => payload as { phase: string; sql: number; externalReserved: number; externalRequests: number; storageReserved: number });
      const tickEvents = info.mock.calls.filter(([event]) => event === "cron_tick_resources").map(([, payload]) => payload as TickResourceLog);
      expect(upstreamEvents).toHaveLength(1);
      expect(tickEvents).toHaveLength(1);
      const tick = tickEvents[0]!;
      expect(tick.sql).toBe(actualSql);
      expect(tick.externalRequests).toBe(actualExternal);
      expect(tick.sql).toBeLessThanOrEqual(50);
      expect(tick.externalReserved + tick.externalRequests).toBeLessThanOrEqual(50);
      return { upstream: upstreamEvents[0]!, tick, actualSql, actualExternal };
    };

    try {
      // 1. 未初始化拼车表 + 偶数分钟空闲：保留上游 cron_resources(sql=3)，全 tick 总计包含拼车 1 次 sqlite_master 探测(sql=4)
      seedUser(fixture.db, { id: "usr-idle", timezone: "UTC", nextDailyNotificationDueAtUtc: "2099-01-01T00:00:00Z" });
      const uninitEvenIdle = await runMeasuredTick(new Date("2026-09-08T07:00:00.000Z"));
      expect(uninitEvenIdle.upstream).toMatchObject({ phase: "idle", sql: 3, externalRequests: 0 });
      expect(uninitEvenIdle.tick).toMatchObject({ order: "upstream_first", upstreamPhase: "idle", carpoolOutcome: "uninitialized", sql: 4, externalRequests: 0 });

      // 2. 初始化拼车表后，分别检查偶数分钟空闲与奇数分钟空闲（均含拼车扫描 + 4 条孤儿清理，不得漏报也不得双计）
      const { ensureCarpoolSchema } = await import("./schema");
      await ensureCarpoolSchema(countedEnv);

      const initEvenIdle = await runMeasuredTick(new Date("2026-09-08T07:02:00.000Z"));
      expect(initEvenIdle.upstream).toMatchObject({ phase: "idle", sql: 3, externalRequests: 0 });
      expect(initEvenIdle.tick).toMatchObject({ order: "upstream_first", upstreamPhase: "idle", carpoolOutcome: "idle", sql: 9, externalRequests: 0 });

      const initOddIdle = await runMeasuredTick(new Date("2026-09-08T07:03:00.000Z"));
      expect(initOddIdle.upstream).toMatchObject({ phase: "idle", sql: 5, externalRequests: 0 });
      expect(initOddIdle.tick).toMatchObject({ order: "carpool_first", upstreamPhase: "idle", carpoolOutcome: "idle", sql: 9, externalRequests: 0 });

      // 3. 偶数分钟仅拼车：cron_resources 先发 idle(sql=3, ext=0)，cron_tick_resources 精确包含拼车全部 SQL、3 次外发与孤儿清理
      seedUser(fixture.db, { id: "usr-even-carpool", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/even" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-even-carpool",
        subId: "sub-even",
        members: [{ id: "m1", name: "EvenCarpool", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z' WHERE user_id = 'usr-even-carpool'`,
      ).run();

      const evenCarpoolOnly = await runMeasuredTick(new Date("2026-09-08T09:00:00.000Z"));
      expect(evenCarpoolOnly.upstream).toMatchObject({ phase: "idle", sql: 3, externalRequests: 0 });
      expect(evenCarpoolOnly.tick).toMatchObject({ order: "upstream_first", upstreamPhase: "idle", carpoolOutcome: "processed", externalRequests: 3 });
      expect(evenCarpoolOnly.tick.sql).toBeGreaterThan(evenCarpoolOnly.upstream.sql);

      // 4. 奇数分钟仅拼车：拼车优先处理并早退，cron_resources 与 cron_tick_resources 数值一致且不双计
      seedUser(fixture.db, { id: "usr-odd-carpool", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/odd" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-odd-carpool",
        subId: "sub-odd",
        members: [{ id: "m1", name: "OddCarpool", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z' WHERE user_id = 'usr-odd-carpool'`,
      ).run();

      const oddCarpoolOnly = await runMeasuredTick(new Date("2026-09-08T09:01:00.000Z"));
      expect(oddCarpoolOnly.upstream).toMatchObject({ phase: "carpool", sql: oddCarpoolOnly.tick.sql, externalRequests: 3 });
      expect(oddCarpoolOnly.tick).toMatchObject({ order: "carpool_first", upstreamPhase: "skipped", carpoolOutcome: "processed", externalRequests: 3 });

      // 5. 偶数分钟混合（上游 notification + 拼车提醒同 tick 执行）：全 tick 总计同时涵盖上游与拼车 SQL、外发和清理
      const tMix = new Date("2026-09-08T09:02:00.000Z");
      seedUser(fixture.db, {
        id: "usr-mix-up",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2026-09-08T09:02:00Z",
        settingsOverrides: {
          notificationTimeLocal: "09:02",
          enabledChannels: ["webhook"],
          webhookUrl: "https://ordinary.example/mix",
        },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-mix-up",
        subId: "sub-mix-up",
        planId: null,
        subOverrides: { auto_renew: 0, start_date: "2026-08-11", next_billing_date: "2026-09-11", reminder_days: 3 },
        members: [],
        now: tMix,
      });
      fixture.db.prepare(
        `INSERT INTO cron_progress (user_id, phase, scheduled_at_utc, time_zone, notification_time_local)
         VALUES ('usr-mix-up', 'notification', '2026-09-08T09:02:00Z', 'UTC', '09:02')`,
      ).run();

      seedUser(fixture.db, { id: "usr-mix-cp", timezone: "UTC", carpoolWebhook: { enabled: true, url: "https://hooks.example/mix" } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-mix-cp",
        subId: "sub-mix-cp",
        members: [{ id: "m1", name: "MixCarpool", expiryDate: "2026-09-10", reminderDays: 3 }],
        now: tMix,
      });
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z' WHERE user_id = 'usr-mix-cp'`,
      ).run();

      const evenMixed = await runMeasuredTick(tMix);
      expect(ordinarySender).toHaveBeenCalledTimes(1);
      expect(evenMixed.upstream.phase).toBe("notification");
      expect(evenMixed.tick).toMatchObject({ order: "upstream_first", upstreamPhase: "notification", carpoolOutcome: "processed", externalRequests: 3 });
      expect(evenMixed.tick.sql).toBeGreaterThan(evenMixed.upstream.sql);

      // 6. 奇数分钟混合（拼车空闲让位给上游 renewal，上游结束后再做 4 条拼车孤儿清理）：cron_tick_resources 精确纳入收尾清理
      const tOddMix = new Date("2026-09-08T09:03:00.000Z");
      seedUser(fixture.db, {
        id: "usr-odd-mix-up",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2026-09-08T09:03:00Z",
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-odd-mix-up",
        subId: "sub-odd-mix-up",
        planId: null,
        subOverrides: { auto_renew: 1, start_date: "2026-08-01", next_billing_date: "2026-08-01" },
        members: [],
        now: tOddMix,
      });
      const oddMixed = await runMeasuredTick(tOddMix);
      expect(oddMixed.upstream.phase).toBe("renewal");
      expect(oddMixed.tick).toMatchObject({ order: "carpool_first", upstreamPhase: "renewal", carpoolOutcome: "idle", externalRequests: 0 });
      expect(oddMixed.tick.sql).toBe(oddMixed.upstream.sql + 4);
      expect(error).not.toHaveBeenCalled();
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });
});
