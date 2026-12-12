import { afterEach, describe, expect, it, vi } from "vitest";
import { runCronTick } from "../../cron";
import { listCarpoolNotificationLog } from "./notification-store";
import { sendCarpoolTestNotification } from "./reminders";
import { renewCarpoolMember, saveCarpoolMembers } from "./store";
import {
  createCarpoolReminderFixture,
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

describe("carpool reminders rules, formats, deduplication, and safety guards", () => {
  it("reminds carpool-only users when upstream ordinary cron queue is completely idle", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-carpool-only",
        timezone: "UTC",
        nextDailyNotificationDueAtUtc: "2099-01-01T00:00:00Z",
        carpoolWebhook: {
          enabled: true,
          url: "https://hooks.example/plain",
          headers: JSON.stringify({ "X-Stamp": "{timestamp}", "X-Source": "carpool" }),
          payload: "[{title}]\n{content}",
        },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-carpool-only",
        subId: "sub-gpt",
        name: "ChatGPT Team",
        members: [
          { id: "m1", name: "Alice", expiryDate: "2026-09-10", reminderDays: 3, wechat: "alice_wx", email: "a@example.test" },
        ],
      });
      // 确保上游普通调度队列完全空闲（下一次普通通知在遥远未来，无自动续费、无备份）
      fixture.db.prepare(
        `UPDATE subscription_scheduler_state SET next_daily_notification_due_at_utc = '2099-01-01T00:00:00Z', next_auto_renew_check_at_utc = '2099-01-01T00:00:00Z' WHERE user_id = 'usr-carpool-only'`,
      ).run();

      const now = new Date("2026-09-08T09:00:00.000Z");
      await runCronTick(fixture.env, now);

      expect(fixture.db.prepare("SELECT COUNT(*) AS n FROM cron_progress").get()?.["n"]).toBe(0);
      expect(mockFetch.requests).toHaveLength(1);
      const sent = mockFetch.requests[0]!;
      expect(sent.method).toBe("POST");
      expect(sent.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(sent.headers["x-source"]).toBe("carpool");
      expect(sent.headers["x-stamp"]).toBe(now.toISOString());
      expect(sent.body).toContain("ChatGPT Team");
      expect(sent.body).toContain("车友：Alice");
      expect(sent.body).toContain("微信：alice_wx");
      expect(sent.body).toContain("到期：2026-09-10（2 天后到期）");

      expect(readRemindedMap(fixture.db, "usr-carpool-only").get("sub-gpt:m1")).toBe("2026-09-10");
      const logs = await listCarpoolNotificationLog(fixture.env, "usr-carpool-only");
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ ok: true, context: "到期提醒 1 位车友" });
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("renders JSON webhook templates with escaped multiline content and supports auto-calculated expiry", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-json",
        timezone: "UTC",
        carpoolWebhook: {
          enabled: true,
          url: "https://hooks.example/json",
          headers: JSON.stringify({ "Content-Type": "application/json" }),
          payload: JSON.stringify({ msgtype: "text", text: { title: "{title}", body: "{content}", at: "{timestamp}" } }),
        },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-json",
        subId: "sub-auto",
        name: "Spotify Family",
        members: [
          // 2026-08-10 + 1 month = 2026-09-10 (2 days after 2026-09-08)
          { id: "m-auto", name: "Bob", joinDate: "2026-08-10", expiryDate: null, autoCalcExpiry: true, billingCycle: "monthly", reminderDays: 3 },
        ],
      });

      const now = new Date("2026-09-08T09:00:00.000Z");
      await runCronTick(fixture.env, now);

      expect(mockFetch.requests).toHaveLength(1);
      expect(mockFetch.requests[0]!.headers["content-type"]).toBe("application/json");
      const parsed = JSON.parse(mockFetch.requests[0]!.body) as { msgtype: string; text: { title: string; body: string; at: string } };
      expect(parsed.msgtype).toBe("text");
      expect(parsed.text.title).toBe("拼车通知提醒");
      expect(parsed.text.body).toContain("车友：Bob");
      expect(parsed.text.body).toContain("到期：2026-09-10（2 天后到期）");
      expect(parsed.text.at).toBe(now.toISOString());
      expect(readRemindedMap(fixture.db, "usr-json").get("sub-auto:m-auto")).toBe("2026-09-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("reminds only planned, cost-sharing-enabled, active subscriptions and active members within reminder window", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-filter",
        timezone: "UTC",
        carpoolWebhook: { enabled: true },
      });
      // 1. 未入计划的订阅
      await seedCarpoolSubscription(fixture, {
        userId: "usr-filter",
        subId: "sub-unplanned",
        planId: null,
        members: [{ id: "m-unplanned", name: "Unplanned", expiryDate: "2026-09-09", reminderDays: 3 }],
      });
      // 2. 已入计划但拼车关闭的订阅
      await seedCarpoolSubscription(fixture, {
        userId: "usr-filter",
        subId: "sub-disabled-sharing",
        costSharingEnabled: false,
        members: [{ id: "m-disabled", name: "DisabledCar", expiryDate: "2026-09-09", reminderDays: 3 }],
      });
      // 3. 已入计划但订阅已暂停 / 已取消
      await seedCarpoolSubscription(fixture, {
        userId: "usr-filter",
        subId: "sub-paused",
        subStatus: "paused",
        members: [{ id: "m-sub-paused", name: "PausedSub", expiryDate: "2026-09-09", reminderDays: 3 }],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-filter",
        subId: "sub-cancelled",
        subStatus: "cancelled",
        members: [{ id: "m-sub-cancelled", name: "CancelledSub", expiryDate: "2026-09-09", reminderDays: 3 }],
      });
      // 4. 合法车辆中的各类成员
      await seedCarpoolSubscription(fixture, {
        userId: "usr-filter",
        subId: "sub-valid",
        name: "Valid Car",
        members: [
          { id: "m-active-due", name: "DueActive", status: "active", expiryDate: "2026-09-08", reminderDays: 0 },
          { id: "m-active-overdue", name: "OverdueActive", status: "active", expiryDate: "2026-09-06", reminderDays: 1 },
          { id: "m-paused", name: "PausedMember", status: "paused", expiryDate: "2026-09-08", reminderDays: 3 },
          { id: "m-expired-status", name: "ExpiredStatus", status: "expired", expiryDate: "2026-09-08", reminderDays: 3 },
          { id: "m-no-remind", name: "RemindOff", status: "active", expiryDate: "2026-09-08", reminderDays: -1 },
          { id: "m-future", name: "NotYetDue", status: "active", expiryDate: "2026-09-20", reminderDays: 3 },
        ],
      });

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));

      expect(mockFetch.requests).toHaveLength(1);
      const body = mockFetch.requests[0]!.body;
      expect(body).toContain("车友：DueActive");
      expect(body).toContain("今天到期");
      expect(body).toContain("车友：OverdueActive");
      expect(body).toContain("已过期 2 天");
      for (const excluded of ["Unplanned", "DisabledCar", "PausedSub", "CancelledSub", "PausedMember", "ExpiredStatus", "RemindOff", "NotYetDue"]) {
        expect(body).not.toContain(excluded);
      }
      const reminded = readRemindedMap(fixture.db, "usr-filter");
      expect(reminded.get("sub-valid:m-active-due")).toBe("2026-09-08");
      expect(reminded.get("sub-valid:m-active-overdue")).toBe("2026-09-06");
      expect(reminded.get("sub-unplanned:m-unplanned")).toBeNull();
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("deduplicates consecutive triggers for the same expiry and reminds again after renewal to a new expiry", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-dedup", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-dedup",
        subId: "sub-1",
        members: [{ id: "m1", name: "Carol", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-08T09:01:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-09T09:00:00.000Z"));
      expect(mockFetch.requests).toHaveLength(1);

      // 模拟成员续费到下个周期（清除 reminded_for 并推进到期日）
      fixture.db.prepare(
        `UPDATE carpool_member_meta SET expiry_date = '2026-10-10', reminded_for = NULL, updated_at = '2026-09-10T10:00:00.000Z'
         WHERE user_id = 'usr-dedup' AND subscription_id = 'sub-1' AND member_id = 'm1'`,
      ).run();

      await runCronTick(fixture.env, new Date("2026-10-08T09:00:00.000Z"));
      expect(mockFetch.requests).toHaveLength(2);
      expect(mockFetch.requests[1]!.body).toContain("到期：2026-10-10（2 天后到期）");
      expect(readRemindedMap(fixture.db, "usr-dedup").get("sub-1:m1")).toBe("2026-10-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("enforces each user's local 09:00 window across timezones and wakes up on timezone change", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-cn",
        timezone: "Asia/Shanghai",
        carpoolWebhook: { enabled: true, url: "https://hooks.example/cn" },
      });
      seedUser(fixture.db, {
        id: "usr-ny",
        timezone: "America/New_York",
        carpoolWebhook: { enabled: true, url: "https://hooks.example/ny" },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-cn",
        subId: "sub-cn",
        members: [{ id: "m-cn", name: "ShanghaiUser", expiryDate: "2026-09-10", reminderDays: 3 }],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-ny",
        subId: "sub-ny",
        members: [{ id: "m-ny", name: "NewYorkUser", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      // 2026-09-08T01:00Z = Asia/Shanghai 09:00, America/New_York 21:00 (2026-09-07)
      await runCronTick(fixture.env, new Date("2026-09-08T01:00:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-08T01:01:00.000Z"));
      expect(mockFetch.requests.map((r) => r.url)).toEqual(["https://hooks.example/cn"]);

      // 2026-09-08T13:00Z = America/New_York 09:00 EDT (UTC-4)
      await runCronTick(fixture.env, new Date("2026-09-08T13:00:00.000Z"));
      expect(mockFetch.requests.map((r) => r.url)).toEqual(["https://hooks.example/cn", "https://hooks.example/ny"]);
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("retries after 30-minute failure cooldown without marking reminded_for on failure, and ignores test pushes", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, {
        id: "usr-retry",
        timezone: "UTC",
        carpoolWebhook: {
          enabled: true,
          url: "https://hooks.example/retry",
          headers: JSON.stringify({ Authorization: "Bearer super-secret-token" }),
        },
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-retry",
        subId: "sub-retry",
        members: [{ id: "m1", name: "Dave", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      // 08:55 手动测试推送失败（不得触发 09:00 定时提醒的 30 分钟冷却！）
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-08T08:55:00.000Z"));
      mockFetch.setWebhookHandler(() => new Response("bad test token", { status: 500 }));
      await expect(
        sendCarpoolTestNotification(fixture.env, "usr-retry", {
          enabled: true,
          webhookUrl: "https://hooks.example/retry",
          webhookMethod: "POST",
          webhookHeaders: "",
          webhookPayload: "",
        }),
      ).rejects.toThrow();

      // 09:00 定时提醒仍应正常尝试；模拟这次真实失败 -> 记定时失败日志，不记 reminded_for，进入 30 分钟冷却
      const t0900 = new Date("2026-09-08T09:00:00.000Z");
      vi.setSystemTime(t0900);
      mockFetch.setWebhookHandler(() => new Response("gateway down Bearer super-secret-token", { status: 502 }));
      await runCronTick(fixture.env, t0900);
      expect(mockFetch.requests).toHaveLength(2); // 1 test + 1 scheduled
      expect(readRemindedMap(fixture.db, "usr-retry").get("sub-retry:m1")).toBeNull();

      // 确认敏感头未泄漏到失败日志
      const logsAfterFail = await listCarpoolNotificationLog(fixture.env, "usr-retry");
      expect(logsAfterFail[0]?.ok).toBe(false);
      expect(logsAfterFail[0]?.error).not.toContain("super-secret-token");

      // 09:05 手动测试推送成功（不得提前解除 09:00 定时提醒的冷却！）
      const t0905 = new Date("2026-09-08T09:05:00.000Z");
      vi.setSystemTime(t0905);
      mockFetch.setWebhookHandler(() => new Response("ok", { status: 200 }));
      await sendCarpoolTestNotification(fixture.env, "usr-retry", {
        enabled: true,
        webhookUrl: "https://hooks.example/retry",
        webhookMethod: "POST",
        webhookHeaders: "",
        webhookPayload: "",
      });
      expect(mockFetch.requests).toHaveLength(3);

      // 09:15 与 09:29 仍在冷却窗内 -> 不发定时提醒
      await runCronTick(fixture.env, new Date("2026-09-08T09:15:00.000Z"));
      await runCronTick(fixture.env, new Date("2026-09-08T09:29:00.000Z"));
      expect(mockFetch.requests).toHaveLength(3);

      // 09:30 冷却到期 -> 重试成功并写入 reminded_for
      const t0930 = new Date("2026-09-08T09:30:00.000Z");
      vi.setSystemTime(t0930);
      await runCronTick(fixture.env, t0930);
      expect(mockFetch.requests).toHaveLength(4);
      expect(readRemindedMap(fixture.db, "usr-retry").get("sub-retry:m1")).toBe("2026-09-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("prevents banned or concurrently disabled users from being sent or marked", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      // 已禁用账号不会被调度
      seedUser(fixture.db, { id: "usr-banned", banned: true, timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-banned",
        subId: "sub-b",
        members: [{ id: "m-b", name: "Banned", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      // 发送过程中被并发关闭通知的账号：外发回来后守卫回滚，不得写入 reminded_for
      seedUser(fixture.db, { id: "usr-race-disable", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-race-disable",
        subId: "sub-r",
        members: [{ id: "m-r", name: "RaceDisable", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      mockFetch.setWebhookHandler(() => {
        fixture.db.prepare("UPDATE carpool_notification SET enabled = 0 WHERE user_id = 'usr-race-disable'").run();
        return new Response("ok", { status: 200 });
      });

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));

      expect(mockFetch.requests).toHaveLength(1); // 仅 usr-race-disable 触发，usr-banned 从未发送
      expect(readRemindedMap(fixture.db, "usr-banned").get("sub-b:m-b")).toBeNull();
      expect(readRemindedMap(fixture.db, "usr-race-disable").get("sub-r:m-r")).toBeNull();
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("does not clobber reminded_for when a member is renewed concurrently during webhook delivery", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      const frozen = new Date("2026-09-08T09:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(frozen);

      seedUser(fixture.db, { id: "usr-renew-race", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-renew-race",
        subId: "sub-race",
        now: frozen,
        members: [
          { id: "m1", name: "RenewedInFlight", expiryDate: "2026-09-10", reminderDays: 3, updatedAt: frozen.toISOString() },
          { id: "m2", name: "Untouched", expiryDate: "2026-09-10", reminderDays: 3, updatedAt: frozen.toISOString() },
        ],
      });

      mockFetch.setWebhookHandler(() => {
        // 即使在完全相同的毫秒时间戳下，并发续费修改了 expiry_date 并清零 reminded_for
        fixture.db.prepare(
          `UPDATE carpool_member_meta
           SET expiry_date = '2026-10-10', auto_calc_expiry = 0, status = 'active', reminded_for = NULL, updated_at = ?
           WHERE user_id = 'usr-renew-race' AND subscription_id = 'sub-race' AND member_id = 'm1'`,
        ).run(frozen.toISOString());
        return new Response("ok", { status: 200 });
      });

      await runCronTick(fixture.env, frozen);

      const reminded = readRemindedMap(fixture.db, "usr-renew-race");
      expect(reminded.get("sub-race:m1")).toBeNull();
      expect(reminded.get("sub-race:m2")).toBe("2026-09-10");
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("rolls back atomically without writing a fake failure log or settled cursor when D1 fails after webhook send", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      seedUser(fixture.db, { id: "usr-d1-fail", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-d1-fail",
        subId: "sub-d1",
        members: [{ id: "m1", name: "D1Fail", expiryDate: "2026-09-10", reminderDays: 3 }],
      });

      fixture.db.exec(
        `CREATE TRIGGER fail_reminded_write BEFORE UPDATE OF reminded_for ON carpool_member_meta
         BEGIN SELECT RAISE(ABORT, 'simulated d1 write failure'); END`,
      );

      await runCronTick(fixture.env, new Date("2026-09-08T09:00:00.000Z"));

      expect(mockFetch.requests).toHaveLength(1);
      expect(errorSpy).toHaveBeenCalledWith("carpool_reminder_failed", expect.objectContaining({ event: "carpool_reminder_failed" }));
      // 不得写假失败日志、不得半提交 reminded_for、不得把进度误标成 settled，且租约已释放
      expect(await listCarpoolNotificationLog(fixture.env, "usr-d1-fail")).toHaveLength(0);
      expect(readRemindedMap(fixture.db, "usr-d1-fail").get("sub-d1:m1")).toBeNull();
      const progress = fixture.db.prepare("SELECT state, claim_token FROM carpool_reminder_progress WHERE user_id = ?").get("usr-d1-fail");
      expect(progress).toMatchObject({ state: "idle", claim_token: null });
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("does not duplicate reminders when saveCarpoolMembers updates unrelated contact/account fields during webhook delivery", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      const t0900 = new Date("2026-09-08T09:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(t0900);

      seedUser(fixture.db, { id: "usr-contact-race", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-contact-race",
        subId: "sub-contact",
        name: "GPT Team",
        now: t0900,
        members: [
          { id: "m-manual", name: "Alice", expiryDate: "2026-09-10", reminderDays: 3, wechat: "old_wx", email: "old@example.test" },
          { id: "m-auto", name: "Bob", joinDate: "2026-08-10", expiryDate: null, autoCalcExpiry: true, billingCycle: "monthly", reminderDays: 3, wechat: "bob_wx" },
        ],
      });

      const subBefore = fixture.db.prepare("SELECT updated_at FROM subscriptions WHERE id = 'sub-contact'").get() as { updated_at: string };
      let editedInFlight = false;
      mockFetch.setWebhookHandler(async () => {
        if (!editedInFlight) {
          editedInFlight = true;
          // 模拟发送进行中用户通过真实 saveCarpoolMembers 仅改微信、邮箱和车辆账号（会推进全部成员的 updated_at）
          const saved = await saveCarpoolMembers(fixture.env, "usr-contact-race", "sub-contact", {
            expectedUpdatedAt: subBefore.updated_at,
            enabled: true,
            splitMode: "equal",
            account: "new-gpt-account@example.test",
            cardLast4: "4242",
            members: [
              {
                id: "m-manual",
                name: "Alice",
                expiryDate: "2026-09-10",
                status: "active",
                billingCycle: "monthly",
                autoCalcExpiry: false,
                reminderDays: 3,
                wechat: "new_wx",
                email: "new@example.test",
              },
              {
                id: "m-auto",
                name: "Bob",
                joinDate: "2026-08-10",
                status: "active",
                billingCycle: "monthly",
                autoCalcExpiry: true,
                reminderDays: 3,
                wechat: "bob_wx_2",
              },
            ],
          });
          expect(saved.ok).toBe(true);
        }
        return new Response("ok", { status: 200 });
      });

      await runCronTick(fixture.env, t0900);
      expect(mockFetch.requests).toHaveLength(1);
      // 发送已成功且到期日未变：即便 updated_at 已推进，也必须记录 reminded_for
      const remindedAfterFirst = readRemindedMap(fixture.db, "usr-contact-race");
      expect(remindedAfterFirst.get("sub-contact:m-manual")).toBe("2026-09-10");
      expect(remindedAfterFirst.get("sub-contact:m-auto")).toBe("2026-09-10");

      // 下一分钟同一 09:00 窗口内：claimCarpoolReminderAccount 因 updated_at 变更唤醒，但绝不能重复推送
      const t0901 = new Date("2026-09-08T09:01:00.000Z");
      vi.setSystemTime(t0901);
      await runCronTick(fixture.env, t0901);
      expect(mockFetch.requests).toHaveLength(1);
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });

  it("still protects concurrent renewal, reschedule, pause, and newer reminded_for while allowing unrelated contact edits", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mockFetch = installLocalWebhookFetchMock();
    const fixture = await createCarpoolReminderFixture();
    try {
      const t0900 = new Date("2026-09-08T09:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(t0900);

      seedUser(fixture.db, { id: "usr-guards", timezone: "UTC", carpoolWebhook: { enabled: true } });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-guards",
        subId: "sub-guards",
        now: t0900,
        members: [
          { id: "m-contact", name: "ContactOnly", expiryDate: "2026-09-10", reminderDays: 3, wechat: "w1" },
          { id: "m-reschedule", name: "Rescheduled", expiryDate: "2026-09-10", reminderDays: 3 },
          { id: "m-auto-resched", name: "AutoResched", joinDate: "2026-08-10", autoCalcExpiry: true, billingCycle: "monthly", reminderDays: 3 },
          { id: "m-paused", name: "PausedInFlight", expiryDate: "2026-09-10", reminderDays: 3 },
          { id: "m-newer-reminded", name: "NewerReminded", expiryDate: "2026-09-10", reminderDays: 3, remindedFor: "2026-08-10" },
        ],
      });
      await seedCarpoolSubscription(fixture, {
        userId: "usr-guards",
        subId: "sub-renew",
        now: t0900,
        members: [
          { id: "m-renew", name: "RenewedReal", expiryDate: "2026-09-10", reminderDays: 3 },
        ],
      });

      const subGuards = fixture.db.prepare("SELECT updated_at FROM subscriptions WHERE id = 'sub-guards'").get() as { updated_at: string };
      const subRenew = fixture.db.prepare("SELECT updated_at FROM subscriptions WHERE id = 'sub-renew'").get() as { updated_at: string };

      mockFetch.setWebhookHandler(async () => {
        // 1. 真实 saveCarpoolMembers：同时含无关改联系方式、手动改期、自动算期改期、暂停
        const saved = await saveCarpoolMembers(fixture.env, "usr-guards", "sub-guards", {
          expectedUpdatedAt: subGuards.updated_at,
          enabled: true,
          splitMode: "equal",
          members: [
            { id: "m-contact", name: "ContactOnly", expiryDate: "2026-09-10", status: "active", billingCycle: "monthly", autoCalcExpiry: false, reminderDays: 3, wechat: "w2" },
            { id: "m-reschedule", name: "Rescheduled", expiryDate: "2026-09-12", status: "active", billingCycle: "monthly", autoCalcExpiry: false, reminderDays: 3 },
            { id: "m-auto-resched", name: "AutoResched", joinDate: "2026-08-15", status: "active", billingCycle: "monthly", autoCalcExpiry: true, reminderDays: 3 },
            { id: "m-paused", name: "PausedInFlight", expiryDate: "2026-09-10", status: "paused", billingCycle: "monthly", autoCalcExpiry: false, reminderDays: 3 },
            { id: "m-newer-reminded", name: "NewerReminded", expiryDate: "2026-09-10", status: "active", billingCycle: "monthly", autoCalcExpiry: false, reminderDays: 3 },
          ],
        });
        expect(saved.ok).toBe(true);

        // 2. 真实 renewCarpoolMember：并发续费推进到期日并清零 reminded_for
        const renewed = await renewCarpoolMember(fixture.env, "usr-guards", "sub-renew", "m-renew", {
          expectedUpdatedAt: subRenew.updated_at,
        });
        expect(renewed.ok).toBe(true);

        // 3. 并发写入更新的 reminded_for（例如其他路径已登记更新的到期日），绝不得被回写覆盖成旧到期日
        fixture.db.prepare(
          `UPDATE carpool_member_meta SET reminded_for = '2026-10-10'
           WHERE user_id = 'usr-guards' AND subscription_id = 'sub-guards' AND member_id = 'm-newer-reminded'`,
        ).run();

        return new Response("ok", { status: 200 });
      });

      await runCronTick(fixture.env, t0900);

      const reminded = readRemindedMap(fixture.db, "usr-guards");
      expect(reminded.get("sub-guards:m-contact")).toBe("2026-09-10");
      expect(reminded.get("sub-guards:m-reschedule")).toBeNull();
      expect(reminded.get("sub-guards:m-auto-resched")).toBeNull();
      expect(reminded.get("sub-guards:m-paused")).toBeNull();
      expect(reminded.get("sub-guards:m-newer-reminded")).toBe("2026-10-10");
      expect(reminded.get("sub-renew:m-renew")).toBeNull();
    } finally {
      fixture.db.close();
      mockFetch.restore();
    }
  });
});
