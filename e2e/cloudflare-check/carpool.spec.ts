/**
 * 隔离 Cloudflare 本地环境下的拼车桌面与移动端 Playwright E2E 回归。
 *
 * 安全边界：
 * 1. 仅允许针对本地回环隔离站点（http://127.0.0.1:* / http://localhost:* / http://[::1]:*）运行，
 *    拒绝任何生产或远端域名；模块加载期不读取凭据，保证 `--list` 用例发现零外部依赖。
 * 2. 所有订阅、计划与车友均使用带唯一前缀的合成数据，并在 `finally` 中通过 cookie + CSRF 清理。
 * 3. 拦截浏览器到非回环域名的外部请求，并断言零系统/拼车通知外发、零设置/管理员写入副作用。
 * 4. 校验计划详情返回 `updatedAt`、成员保存请求携带 `expectedUpdatedAt` 及过期版本返回 409 冲突保护。
 */
import { expect, test, type Locator, type Page, type Request, type Response, type TestInfo } from "@playwright/test";
import { performanceExchangeRateCache } from "../support/exchange-rate-fixture";
import { expectNoHorizontalOverflow } from "../support/layout";
import { loginThroughCloudflareUI } from "./support/auth";
import { temporaryWritesEnabled } from "./support/env";
import {
  attachNetworkSummary,
  createNetworkMonitor,
  expectNoAdminWrites,
  expectNoBlockingNetworkIssues,
  expectNoConcurrentCoreRequests,
  expectNoNotificationSideEffects,
  expectNoRepeatedSessionWithin,
  expectNoSettingsWrites,
  type NetworkMonitor,
} from "./support/network";
import {
  cleanupTemporarySubscriptions,
  subscriptionCard,
} from "./support/subscriptions";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SYNTH_PREFIX_BASE = "e2e-cp-";

function createSyntheticPrefix(testInfo: TestInfo): string {
  const slug = (testInfo.project.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "local").slice(0, 12).replace(/-+$/, "");
  // 拼车计划名上限 60 字符；紧凑前缀保证追加 `-mob-plan` 后仍在合法范围内。
  return `${SYNTH_PREFIX_BASE}${Date.now().toString(36)}-${slug}-w${testInfo.workerIndex}`;
}

function requireIsolatedLocalBaseURL(): string {
  const raw = process.env.RENEWLET_E2E_BASE_URL?.trim();
  if (!raw) {
    throw new Error(
      "拼车隔离 E2E 必须显式设置本地回环地址 RENEWLET_E2E_BASE_URL（例如 http://127.0.0.1:8787）。",
    );
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `拼车隔离 E2E 仅允许本地回环 HTTP 站点，已拒绝目标地址：${parsed.origin}。禁止指向生产或远端 Cloudflare 站点。`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

async function isolateBrowserNetwork(page: Page, allowedOrigin: string): Promise<void> {
  // 预置隔离浏览器本地汇率缓存，避免前端在断网隔离下请求外部汇率源产生预期外的控制台告警。
  const today = new Date().toISOString().slice(0, 10);
  const exchangeRateCache = performanceExchangeRateCache(today);
  await page.addInitScript(({ key, value }) => {
    if (location.protocol === "http:" || location.protocol === "https:") {
      localStorage.setItem(key, JSON.stringify({ ...value, cachedAt: Date.now() }));
    }
  }, exchangeRateCache);

  // 阻断一切非回环目标请求，防止测试过程意外触发外部 webhook、汇率或生产端点。
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) {
      await route.continue();
      return;
    }
    try {
      const parsed = new URL(url);
      if (parsed.origin === allowedOrigin || LOOPBACK_HOSTS.has(parsed.hostname)) {
        await route.continue();
        return;
      }
    } catch {
      // 无法解析的 URL 一律拦截。
    }
    await route.abort("blockedbyclient");
  });
}

async function ensureIsolatedSession(page: Page, baseURL: string): Promise<void> {
  const cookies = await page.context().cookies(baseURL);
  const hasSessionCookie = cookies.some((cookie) => cookie.name === "renewlet_csrf" || cookie.name.startsWith("renewlet_"));
  if (!hasSessionCookie) {
    await loginThroughCloudflareUI(page, "/");
    return;
  }
  await page.goto(`${baseURL}/`);
  if (new URL(page.url()).pathname === "/login") {
    await loginThroughCloudflareUI(page, "/");
  }
}

async function chooseSubscriptionDate(page: Page, dialog: Locator, label: string, selectedName: RegExp): Promise<void> {
  const dateButton = dialog.getByLabel(label, { exact: true });
  await expect(dateButton).toBeVisible();
  await dateButton.click();

  const calendar = page.getByRole("grid").first();
  await expect(calendar).toBeVisible();

  const today = calendar.getByRole("button", { name: /Today|今天/ }).first();
  const selectedDayButton =
    (await today.count()) > 0
      ? today
      : calendar.locator("button:not([disabled])").filter({ hasText: /^\d+$/ }).first();
  await selectedDayButton.click();
  await expect(dialog.getByRole("button", { name: selectedName }).first()).toBeVisible();

  const expandedDateButton = dialog.locator('button[aria-expanded="true"]').first();
  if (await expandedDateButton.count()) {
    await page.keyboard.press("Escape");
  }
  await expect(calendar).toBeHidden();
}

async function createSyntheticSubscription(
  page: Page,
  values: { name: string; price: string },
): Promise<void> {
  await page.getByRole("button", { name: /添加第一个订阅|添加订阅/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加新订阅" });
  await expect(dialog).toBeVisible();

  await dialog.getByLabel("服务名称", { exact: true }).fill(values.name);
  await dialog.getByLabel("价格", { exact: true }).fill(values.price);
  await chooseSubscriptionDate(page, dialog, "开始日期（可选）", /开始日期.*\d{4}年\d{1,2}月\d{1,2}日/);
  await chooseSubscriptionDate(page, dialog, "到期日期", /到期日期.*\d{4}年\d{1,2}月\d{1,2}日/);

  const responsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/app/subscriptions" &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "添加订阅" }).click();
  const response = await responsePromise;
  expect(response.ok(), await response.text()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(subscriptionCard(page, values.name)).toBeVisible();
}

function expectNoCarpoolNotificationSideEffects(monitor: NetworkMonitor, label: string): void {
  const carpoolNotifyWrites = monitor.requests
    .filter((record) => ["POST", "PUT", "PATCH", "DELETE"].includes(record.method))
    .filter((record) => record.pathname.startsWith("/api/custom/carpool/notification"))
    .map((record) => `${record.method} ${record.pathname}`);
  expect(carpoolNotifyWrites, `${label}: carpool notification must not be modified or triggered`).toEqual([]);
}

function expectNoUnexpectedCarpoolApiErrors(
  monitor: NetworkMonitor,
  label: string,
  allowStatus: (record: { method: string; pathname: string; status: number }) => boolean = () => false,
): void {
  const failures = monitor.responses
    .filter((record) => record.pathname.startsWith("/api/custom/carpool/"))
    .filter((record) => record.status >= 400)
    .filter((record) => !allowStatus(record))
    .map((record) => `${record.method} ${record.pathname} -> ${record.status}`);
  expect(failures, `${label}: unexpected carpool API errors`).toEqual([]);
}

async function cleanupSyntheticCarpoolPlans(page: Page, prefix: string): Promise<void> {
  if (page.isClosed() || !/^https?:/.test(page.url())) return;
  await page.evaluate(async (planPrefix) => {
    const csrfToken = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("renewlet_csrf="))
      ?.slice("renewlet_csrf=".length);
    if (!csrfToken) return;
    const headers = { "X-Renewlet-CSRF": decodeURIComponent(csrfToken) };
    const listResponse = await fetch("/api/custom/carpool/plans", { credentials: "include" });
    if (!listResponse.ok) return;
    const payload = (await listResponse.json().catch(() => null)) as {
      data?: { plans?: Array<{ id?: unknown; name?: unknown }> };
    } | null;
    for (const plan of payload?.data?.plans ?? []) {
      if (typeof plan.id !== "string" || typeof plan.name !== "string" || !plan.name.startsWith(planPrefix)) continue;
      await fetch(`/api/custom/carpool/plans/${encodeURIComponent(plan.id)}`, {
        method: "DELETE",
        credentials: "include",
        headers,
      });
    }
  }, prefix);
}

async function readSubscriptionSummaryFromApi(
  page: Page,
  subscriptionName: string,
): Promise<{ id: string; nextBillingDate: string; updatedAt?: string }> {
  const result = await page.evaluate(async (name) => {
    const response = await fetch("/api/app/subscriptions", { credentials: "include" });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    const payload = (await response.json().catch(() => null)) as {
      data?: { subscriptions?: Array<Record<string, unknown>> };
    } | null;
    const found = (payload?.data?.subscriptions ?? []).find((item) => item["name"] === name);
    if (!found || typeof found["id"] !== "string" || typeof found["nextBillingDate"] !== "string") {
      return { error: "not-found" };
    }
    return {
      id: found["id"],
      nextBillingDate: found["nextBillingDate"],
      ...(typeof found["updatedAt"] === "string" ? { updatedAt: found["updatedAt"] } : {}),
    };
  }, subscriptionName);

  if ("error" in result) {
    throw new Error(`Unable to read synthetic subscription ${subscriptionName}: ${result.error}`);
  }
  return result;
}

async function createPlanAndAttachSubscription(
  page: Page,
  baseURL: string,
  planName: string,
  subscriptionName: string,
): Promise<{ planId: string; subscriptionId: string; detailUpdatedAt: string }> {
  await page.goto(`${baseURL}/carpool`);
  await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "创建拼车计划" }).click();
  await page.getByPlaceholder("例如：TEAM 计划").fill(planName);

  const createPlanResponsePromise = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/custom/carpool/plans" && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const createPlanResponse = await createPlanResponsePromise;
  expect(createPlanResponse.ok(), await createPlanResponse.text()).toBe(true);
  const createPayload = (await createPlanResponse.json()) as { data?: { plan?: { id?: string } } };
  const planId = createPayload.data?.plan?.id;
  expect(planId, "created carpool plan must return id").toBeTruthy();

  await expect(page.getByRole("heading", { name: planName, exact: true })).toBeVisible();

  const select = page.locator("select").first();
  const targetOption = select.locator("option", { hasText: subscriptionName }).first();
  await expect(targetOption).toHaveCount(1);
  const subscriptionId = await targetOption.getAttribute("value");
  expect(subscriptionId, "active synthetic subscription must appear in selector").toBeTruthy();

  const addResponsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/custom/carpool/plans/${planId}/subscriptions` &&
      response.request().method() === "POST",
  );
  await select.selectOption(subscriptionId!);
  await page.getByRole("button", { name: "添加", exact: true }).click();
  const addResponse = await addResponsePromise;
  expect(addResponse.ok(), await addResponse.text()).toBe(true);

  const addPayload = (await addResponse.json()) as {
    data?: { plan?: { subscriptions?: Array<{ id?: string; updatedAt?: unknown }> } };
  };
  const attached = addPayload.data?.plan?.subscriptions?.find((sub) => sub.id === subscriptionId);
  expect(typeof attached?.updatedAt, "plan detail subscription must expose updatedAt for concurrency control").toBe("string");
  expect(String(attached?.updatedAt).length).toBeGreaterThan(0);

  return {
    planId: planId!,
    subscriptionId: subscriptionId!,
    detailUpdatedAt: String(attached!.updatedAt),
  };
}

function carCardLocator(page: Page, subscriptionName: string): Locator {
  return page.getByRole("button", { name: new RegExp(escapeRegExp(subscriptionName)) }).first();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function fillAndSaveSyntheticMember(
  page: Page,
  subscriptionId: string,
  expectedUpdatedAt: string,
  member: { name: string; wechat: string; email: string; amountCny: string; joinDate: string; expiryDate: string },
): Promise<void> {
  const dialog = page.getByRole("dialog", { name: /管理拼车/ });
  await expect(dialog).toBeVisible();

  await dialog.getByPlaceholder("例如：共享的 GPT 账号 / 登录邮箱").fill("synth-gpt@example.invalid");
  await dialog.getByPlaceholder("如 1234").fill("4242");

  const enableSwitch = dialog.locator("label", { hasText: "启用拼车" }).getByRole("switch");
  if ((await enableSwitch.getAttribute("aria-checked")) !== "true") {
    await enableSwitch.click();
  }
  await dialog.getByRole("button", { name: "自定义金额", exact: true }).click();
  await dialog.getByRole("button", { name: "添加车友" }).click();

  await dialog.getByPlaceholder("车友", { exact: true }).last().fill(member.name);
  await dialog.getByPlaceholder("微信号", { exact: true }).last().fill(member.wechat);
  await dialog.getByPlaceholder("邮箱", { exact: true }).last().fill(member.email);
  await dialog.getByPlaceholder("¥ 0.00", { exact: true }).last().fill(member.amountCny);

  const autoCalcSwitch = dialog.locator("label", { hasText: "自动计算到期" }).last().getByRole("switch");
  if ((await autoCalcSwitch.getAttribute("aria-checked")) === "true") {
    await autoCalcSwitch.click();
  }
  const dateInputs = dialog.locator('input[type="date"]');
  await dateInputs.nth(0).fill(member.joinDate);
  await dateInputs.nth(1).fill(member.expiryDate);

  let capturedSaveRequest: Request | null = null;
  const saveResponsePromise = page.waitForResponse((response: Response) => {
    const pathname = new URL(response.url()).pathname;
    if (pathname === `/api/custom/carpool/subscriptions/${subscriptionId}/members` && response.request().method() === "PUT") {
      capturedSaveRequest = response.request();
      return true;
    }
    return false;
  });
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  const saveResponse = await saveResponsePromise;
  expect(saveResponse.ok(), await saveResponse.text()).toBe(true);

  const requestBody = (capturedSaveRequest as Request | null)?.postDataJSON() as Record<string, unknown> | undefined;
  expect(requestBody?.["expectedUpdatedAt"], "save members request must send expectedUpdatedAt from plan detail").toBe(
    expectedUpdatedAt,
  );
  await expect(dialog).toBeHidden();
}

async function renewFirstMemberAndAssert(page: Page, subscriptionId: string, previousExpiry: string): Promise<string> {
  const dialog = page.getByRole("dialog", { name: /管理拼车/ });
  await expect(dialog).toBeVisible();

  const renewResponsePromise = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname;
    return (
      pathname.startsWith(`/api/custom/carpool/subscriptions/${subscriptionId}/members/`) &&
      pathname.endsWith("/renew") &&
      response.request().method() === "POST"
    );
  });
  await dialog.getByRole("button", { name: "续费", exact: true }).first().click();
  const renewResponse = await renewResponsePromise;
  expect(renewResponse.ok(), await renewResponse.text()).toBe(true);
  const payload = (await renewResponse.json()) as { data?: { ok?: boolean; newExpiry?: string | null } };
  expect(payload.data?.ok).toBe(true);
  expect(payload.data?.newExpiry).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(payload.data!.newExpiry! > previousExpiry).toBe(true);

  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  return payload.data!.newExpiry!;
}

async function readFirstMemberExpiryFromPlanApi(
  page: Page,
  planId: string,
  subscriptionId: string,
): Promise<string | null> {
  return page.evaluate(
    async ({ targetPlanId, targetSubId }) => {
      const response = await fetch(`/api/custom/carpool/plans/${encodeURIComponent(targetPlanId)}`, {
        credentials: "include",
      });
      if (!response.ok) return null;
      const payload = (await response.json().catch(() => null)) as {
        data?: { plan?: { subscriptions?: Array<{ id?: string; members?: Array<{ effectiveExpiry?: string | null }> }> } };
      } | null;
      const sub = payload?.data?.plan?.subscriptions?.find((item) => item.id === targetSubId);
      return sub?.members?.[0]?.effectiveExpiry ?? null;
    },
    { targetPlanId: planId, targetSubId: subscriptionId },
  );
}

test.describe("carpool desktop (isolated local cloudflare)", () => {
  test.use({
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
  });

  test("desktop navigation reaches carpool and survives direct refresh", async ({ page }, testInfo) => {
    const baseURL = requireIsolatedLocalBaseURL();
    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);

    try {
      await ensureIsolatedSession(page, baseURL);

      const navLink = page.getByRole("link", { name: "拼车", exact: true }).first();
      await expect(navLink).toBeVisible();
      await navLink.click();
      await expect(page).toHaveURL(/\/carpool$/);
      await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();

      // 直接刷新 /carpool，验证 SPA fallback 与登录会话恢复正常。
      await page.reload();
      await expect(page).toHaveURL(/\/carpool$/);
      await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();

      expectNoBlockingNetworkIssues(monitor, "carpool desktop navigation");
      expectNoUnexpectedCarpoolApiErrors(monitor, "carpool desktop navigation");
      expectNoNotificationSideEffects(monitor, "carpool desktop navigation");
      expectNoCarpoolNotificationSideEffects(monitor, "carpool desktop navigation");
      expectNoSettingsWrites(monitor, "carpool desktop navigation");
      expectNoAdminWrites(monitor, "carpool desktop navigation");
      expectNoConcurrentCoreRequests(monitor, "carpool desktop navigation");
      expectNoRepeatedSessionWithin(monitor, "carpool desktop navigation");
    } finally {
      await attachNetworkSummary(testInfo, monitor);
    }
  });

  test("desktop plan, member save with expectedUpdatedAt, conflict guard, and independent renewal", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const baseURL = requireIsolatedLocalBaseURL();
    test.skip(!temporaryWritesEnabled(), "RENEWLET_E2E_WRITE_SCOPE=readonly 时跳过合成写删用例。");

    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);
    const prefix = createSyntheticPrefix(testInfo);
    const subscriptionName = `${prefix}-sub`;
    const planName = `${prefix}-plan`;

    try {
      await ensureIsolatedSession(page, baseURL);
      await page.goto(`${baseURL}/subscriptions`);
      await expect(page.getByRole("heading", { name: "订阅列表" })).toBeVisible();
      await createSyntheticSubscription(page, { name: subscriptionName, price: "120.00" });

      const subBefore = await readSubscriptionSummaryFromApi(page, subscriptionName);
      const { planId, subscriptionId, detailUpdatedAt } = await createPlanAndAttachSubscription(
        page,
        baseURL,
        planName,
        subscriptionName,
      );

      const card = carCardLocator(page, subscriptionName);
      await expect(card).toContainText("空车");
      await card.click();

      await fillAndSaveSyntheticMember(page, subscriptionId, detailUpdatedAt, {
        name: "合成车友甲",
        wechat: "wx_synth_alpha",
        email: "alpha@example.invalid",
        amountCny: "60",
        joinDate: "2026-07-05",
        expiryDate: "2026-08-05",
      });

      await expect(card).toContainText("拼车中·1人");
      await expect(card).toContainText("合成车友甲");
      await expect(card).toContainText("wx_synth_alpha");

      // 独立续费成员：推进成员到期日，但主订阅 nextBillingDate 必须保持不变。
      await card.click();
      const newExpiry = await renewFirstMemberAndAssert(page, subscriptionId, "2026-08-05");
      const persistedExpiry = await readFirstMemberExpiryFromPlanApi(page, planId, subscriptionId);
      expect(persistedExpiry, "renewed member expiry must persist in plan detail").toBe(newExpiry);
      const subAfterRenew = await readSubscriptionSummaryFromApi(page, subscriptionName);
      expect(subAfterRenew.nextBillingDate).toBe(subBefore.nextBillingDate);

      // 并发旧版本保护：传入过期的 expectedUpdatedAt 必须被 409 拒绝且不覆盖成员。
      const conflictStatus = await page.evaluate(async (subId) => {
        const csrfToken = document.cookie
          .split(";")
          .map((part) => part.trim())
          .find((part) => part.startsWith("renewlet_csrf="))
          ?.slice("renewlet_csrf=".length);
        const response = await fetch(`/api/custom/carpool/subscriptions/${encodeURIComponent(subId)}/members`, {
          method: "PUT",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            ...(csrfToken ? { "X-Renewlet-CSRF": decodeURIComponent(csrfToken) } : {}),
          },
          body: JSON.stringify({
            enabled: true,
            splitMode: "equal",
            expectedUpdatedAt: "1970-01-01T00:00:00.000Z",
            members: [{ name: "过期覆盖不应成功" }],
          }),
        });
        return response.status;
      }, subscriptionId);
      expect(conflictStatus, "stale expectedUpdatedAt must be rejected with 409").toBe(409);

      await page.reload();
      await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();
      await page.getByRole("button", { name: planName }).first().click();
      await expect(carCardLocator(page, subscriptionName)).toContainText("合成车友甲");
      await expect(carCardLocator(page, subscriptionName)).not.toContainText("过期覆盖不应成功");

      expectNoBlockingNetworkIssues(monitor, "carpool desktop lifecycle", {
        allowApiError: (record) =>
          record.method === "PUT" &&
          record.pathname === `/api/custom/carpool/subscriptions/${subscriptionId}/members` &&
          record.status === 409,
        allowConsoleError: [/status of 409/],
      });
      expectNoUnexpectedCarpoolApiErrors(
        monitor,
        "carpool desktop lifecycle",
        (record) =>
          record.method === "PUT" &&
          record.pathname === `/api/custom/carpool/subscriptions/${subscriptionId}/members` &&
          record.status === 409,
      );
      expectNoNotificationSideEffects(monitor, "carpool desktop lifecycle");
      expectNoCarpoolNotificationSideEffects(monitor, "carpool desktop lifecycle");
      expectNoSettingsWrites(monitor, "carpool desktop lifecycle");
      expectNoAdminWrites(monitor, "carpool desktop lifecycle");
    } finally {
      await cleanupSyntheticCarpoolPlans(page, prefix);
      await cleanupTemporarySubscriptions(page, prefix);
      await attachNetworkSummary(testInfo, monitor);
    }
  });
});

test.describe("carpool mobile (isolated local cloudflare)", () => {
  test.use({
    viewport: { width: 393, height: 851 },
    hasTouch: true,
    isMobile: true,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
  });

  test("mobile navigation reaches carpool and reloads without horizontal overflow", async ({ page }, testInfo) => {
    const baseURL = requireIsolatedLocalBaseURL();
    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);

    try {
      await ensureIsolatedSession(page, baseURL);
      await expectNoHorizontalOverflow(page, "carpool mobile home before nav");

      const mobileCarpoolLink = page.getByRole("link", { name: "拼车", exact: true }).last();
      await expect(mobileCarpoolLink).toBeVisible();
      await mobileCarpoolLink.click();
      await expect(page).toHaveURL(/\/carpool$/);
      await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page, "carpool mobile list");

      await page.reload();
      await expect(page).toHaveURL(/\/carpool$/);
      await expect(page.getByRole("heading", { name: "拼车", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page, "carpool mobile list after reload");

      expectNoBlockingNetworkIssues(monitor, "carpool mobile navigation");
      expectNoUnexpectedCarpoolApiErrors(monitor, "carpool mobile navigation");
      expectNoNotificationSideEffects(monitor, "carpool mobile navigation");
      expectNoCarpoolNotificationSideEffects(monitor, "carpool mobile navigation");
      expectNoSettingsWrites(monitor, "carpool mobile navigation");
      expectNoAdminWrites(monitor, "carpool mobile navigation");
    } finally {
      await attachNetworkSummary(testInfo, monitor);
    }
  });

  test("mobile plan detail, member save, and independent renewal stay usable without overflow", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const baseURL = requireIsolatedLocalBaseURL();
    test.skip(!temporaryWritesEnabled(), "RENEWLET_E2E_WRITE_SCOPE=readonly 时跳过合成写删用例。");

    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);
    const prefix = createSyntheticPrefix(testInfo);
    const subscriptionName = `${prefix}-mob-sub`;
    const planName = `${prefix}-mob-plan`;

    try {
      await ensureIsolatedSession(page, baseURL);
      await page.goto(`${baseURL}/subscriptions`);
      await expect(page.getByRole("heading", { name: "订阅列表" })).toBeVisible();
      await createSyntheticSubscription(page, { name: subscriptionName, price: "90.00" });

      const { planId, subscriptionId, detailUpdatedAt } = await createPlanAndAttachSubscription(
        page,
        baseURL,
        planName,
        subscriptionName,
      );
      await expectNoHorizontalOverflow(page, "carpool mobile plan detail");

      const card = carCardLocator(page, subscriptionName);
      await card.click();
      await expectNoHorizontalOverflow(page, "carpool mobile editor dialog");
      await fillAndSaveSyntheticMember(page, subscriptionId, detailUpdatedAt, {
        name: "移动车友乙",
        wechat: "wx_synth_mobile",
        email: "mobile@example.invalid",
        amountCny: "45",
        joinDate: "2026-07-10",
        expiryDate: "2026-08-10",
      });

      await expect(card).toContainText("拼车中·1人");
      await expect(card).toContainText("移动车友乙");
      await expectNoHorizontalOverflow(page, "carpool mobile plan detail after save");

      await card.click();
      const newExpiry = await renewFirstMemberAndAssert(page, subscriptionId, "2026-08-10");
      const persistedExpiry = await readFirstMemberExpiryFromPlanApi(page, planId, subscriptionId);
      expect(persistedExpiry, "mobile renewed member expiry must persist in plan detail").toBe(newExpiry);
      await expectNoHorizontalOverflow(page, "carpool mobile plan detail after renew");

      expectNoBlockingNetworkIssues(monitor, "carpool mobile lifecycle");
      expectNoUnexpectedCarpoolApiErrors(monitor, "carpool mobile lifecycle");
      expectNoNotificationSideEffects(monitor, "carpool mobile lifecycle");
      expectNoCarpoolNotificationSideEffects(monitor, "carpool mobile lifecycle");
      expectNoSettingsWrites(monitor, "carpool mobile lifecycle");
      expectNoAdminWrites(monitor, "carpool mobile lifecycle");
    } finally {
      await cleanupSyntheticCarpoolPlans(page, prefix);
      await cleanupTemporarySubscriptions(page, prefix);
      await attachNetworkSummary(testInfo, monitor);
    }
  });
});
