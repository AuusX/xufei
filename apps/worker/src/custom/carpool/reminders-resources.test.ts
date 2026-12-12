import { afterEach, describe, expect, it, vi } from "vitest";
import { runCronTick } from "../../cron";
import { notificationSenders } from "../../notification-channel-send";
import {
  createCarpoolReminderFixture,
  createCountingD1,
  installLocalWebhookFetchMock,
  seedCarpoolSubscription,
  seedUser,
} from "./reminders-test-support";

vi.mock("../../smtp", () => ({ notificationSmtpConfig: vi.fn(), sendSmtpEmail: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("carpool cron full-tick resource accounting", () => {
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
