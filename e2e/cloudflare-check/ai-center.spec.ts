/**
 * 隔离 Cloudflare 本地环境下的 AI 中心桌面与移动端 Playwright E2E 回归。
 *
 * 安全边界：
 * 1. 仅允许针对本地回环隔离 HTTP 站点（http://127.0.0.1:* / http://localhost:* / http://[::1]:*）运行，
 *    拒绝生产或远端域名；模块加载期不读取凭据，保证 `--list` 用例发现零外部依赖。
 * 2. 写入用例仅在显式 `RENEWLET_E2E_WRITE_SCOPE=temporary-write-delete` 且隔离空合成用户
 *    （零已有订阅、零拼车计划、零 AI 关联）上执行，绝不清空或触碰已有真实账号状态。
 * 3. 阻断一切非回环请求，预置本地汇率缓存，不 mock 业务 API，并在 `finally` 精准清理本用例数据。
 */
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { performanceExchangeRateCache } from "../support/exchange-rate-fixture";
import { expectNoHorizontalOverflow } from "../support/layout";
import { loginThroughCloudflareUI } from "./support/auth";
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
import { cleanupTemporarySubscriptions } from "./support/subscriptions";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SYNTH_PREFIX_BASE = "e2e-ai-";

interface SyntheticFixture {
  planId: string;
  planName: string;
  claudeSub: { id: string; name: string; email: string; cardName: string; cardLast4: string };
  chatgptSub: { id: string; name: string; email: string; cardName: string; cardLast4: string; memberName: string };
  geminiSub: { id: string; name: string; email: string; cardName: string; cardLast4: string };
  subscriptionIds: string[];
}

interface SubscriptionSnapshot {
  id: string;
  name: string;
  price: string;
  currency: string;
  nextBillingDate: string;
  updatedAt: string;
  paymentMethod: string | null;
  notes: string | null;
}

interface CarpoolPlanSnapshot {
  id: string;
  name: string;
  subscriptionId: string;
  enabled: boolean;
  account: string | null;
  cardLast4: string | null;
  memberNames: string[];
  memberAmounts: Array<number | null>;
}

function createSyntheticPrefix(testInfo: TestInfo): string {
  const slug = (testInfo.project.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "local").slice(0, 10).replace(/-+$/, "");
  return `${SYNTH_PREFIX_BASE}${Date.now().toString(36)}-${slug}-w${testInfo.workerIndex}`;
}

function explicitTemporaryWritesEnabled(): boolean {
  return process.env.RENEWLET_E2E_WRITE_SCOPE?.trim() === "temporary-write-delete";
}

function requireIsolatedLocalBaseURL(): string {
  const raw = process.env.RENEWLET_E2E_BASE_URL?.trim();
  if (!raw) throw new Error("AI 中心隔离 E2E 必须显式设置本地回环地址 RENEWLET_E2E_BASE_URL（例如 http://127.0.0.1:18795）。");
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`AI 中心隔离 E2E 仅允许本地回环 HTTP 站点，已拒绝目标地址：${parsed.origin}。`);
  }
  return parsed.toString().replace(/\/$/, "");
}

function dateOnlyOffset(daysOffset: number): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === "month")?.value ?? now.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === "day")?.value ?? now.getUTCDate());
  return new Date(Date.UTC(year, month - 1, day + daysOffset)).toISOString().slice(0, 10);
}

async function isolateBrowserNetwork(page: Page, allowedOrigin: string): Promise<void> {
  const exchangeRateCache = performanceExchangeRateCache(dateOnlyOffset(0));
  await page.addInitScript(({ key, value }) => {
    if (location.protocol === "http:" || location.protocol === "https:") {
      localStorage.setItem(key, JSON.stringify({ ...value, cachedAt: Date.now() }));
    }
  }, exchangeRateCache);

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
      // 无法解析的 URL 一律阻断。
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

async function assertIsolatedEmptySyntheticUser(page: Page): Promise<void> {
  const summary = await page.evaluate(async () => {
    const [aiRes, subRes, planRes] = await Promise.all([
      fetch("/api/custom/ai-center/state", { credentials: "include" }),
      fetch("/api/app/subscriptions", { credentials: "include" }),
      fetch("/api/custom/carpool/plans", { credentials: "include" }),
    ]);
    if (!aiRes.ok || !subRes.ok || !planRes.ok) {
      return { error: `ai=${aiRes.status}, sub=${subRes.status}, plan=${planRes.status}` };
    }
    const aiJson = (await aiRes.json()) as { data?: { links?: unknown[] } };
    const subJson = (await subRes.json()) as { data?: { subscriptions?: unknown[] } };
    const planJson = (await planRes.json()) as { data?: { plans?: unknown[] } };
    return {
      aiLinks: aiJson.data?.links?.length ?? 0,
      subscriptions: subJson.data?.subscriptions?.length ?? 0,
      carpoolPlans: planJson.data?.plans?.length ?? 0,
    };
  });
  if ("error" in summary) throw new Error(`无法校验隔离空合成账号状态：${summary.error}`);
  if (summary.aiLinks > 0 || summary.subscriptions > 0 || summary.carpoolPlans > 0) {
    throw new Error(
      `拒绝在非空账号上执行写入 E2E（subscriptions=${summary.subscriptions}, carpoolPlans=${summary.carpoolPlans}, aiLinks=${summary.aiLinks}）。`,
    );
  }
}

async function seedSyntheticAiData(page: Page, prefix: string): Promise<SyntheticFixture> {
  const params = {
    startDate: dateOnlyOffset(-5),
    nextBillingDate: dateOnlyOffset(20),
    memberJoinDate: dateOnlyOffset(-3),
    memberExpiryDate: dateOnlyOffset(25),
    claudeName: `${prefix}-claude-pro`,
    chatgptName: `${prefix}-chatgpt-team`,
    geminiName: `${prefix}-gemini-ultra`,
    planName: `${prefix}-plan`,
  };

  const seeded = await page.evaluate(async (p) => {
    const csrf = document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith("renewlet_csrf="))?.slice("renewlet_csrf=".length);
    if (!csrf) return { error: "missing renewlet_csrf cookie" };
    const headers = { "content-type": "application/json", "X-Renewlet-CSRF": decodeURIComponent(csrf) };

    const createSub = async (payload: Record<string, unknown>) => {
      const res = await fetch("/api/app/subscriptions", { method: "POST", credentials: "include", headers, body: JSON.stringify(payload) });
      const body = (await res.json().catch(() => null)) as { data?: { subscription?: { id?: string } } } | null;
      if (!res.ok || !body?.data?.subscription?.id) throw new Error(`create sub failed (${res.status}): ${JSON.stringify(body)}`);
      return body.data.subscription.id;
    };

    try {
      const baseSub = {
        currency: "CNY",
        billingCycle: "monthly",
        category: "ai",
        status: "active",
        pinned: false,
        publicHidden: false,
        startDate: p.startDate,
        nextBillingDate: p.nextBillingDate,
        autoRenew: false,
        autoCalculateNextBillingDate: false,
        reminderDays: -2,
        repeatReminderEnabled: false,
        repeatReminderInterval: "24h",
        repeatReminderWindow: "24h",
      };

      const claudeId = await createSub({
        ...baseSub,
        name: p.claudeName,
        price: "140.00",
        paymentMethod: "招行全币卡 尾号 4242",
        website: "https://claude.ai",
        notes: "主力账号 claude.owner@example.invalid",
      });
      const chatgptId = await createSub({
        ...baseSub,
        name: p.chatgptName,
        price: "120.00",
        paymentMethod: "招行全币卡 尾号 4242",
        website: "https://chatgpt.com",
        notes: "团队协作订阅",
      });
      const geminiId = await createSub({
        ...baseSub,
        name: p.geminiName,
        price: "100.00",
        paymentMethod: "Wise 虚拟卡 尾号 8888",
        website: "https://gemini.google.com",
        notes: "研究账号 gemini.solo@example.invalid",
      });

      const planRes = await fetch("/api/custom/carpool/plans", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ name: p.planName }),
      });
      const planBody = (await planRes.json().catch(() => null)) as { data?: { plan?: { id?: string } } } | null;
      const planId = planBody?.data?.plan?.id;
      if (!planRes.ok || !planId) throw new Error(`create plan failed (${planRes.status})`);

      const attachRes = await fetch(`/api/custom/carpool/plans/${encodeURIComponent(planId)}/subscriptions`, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ subscriptionId: chatgptId }),
      });
      const attachBody = (await attachRes.json().catch(() => null)) as {
        data?: { plan?: { subscriptions?: Array<{ id?: string; updatedAt?: string }> } };
      } | null;
      const updatedAt = attachBody?.data?.plan?.subscriptions?.find((s) => s.id === chatgptId)?.updatedAt;
      if (!attachRes.ok || !updatedAt) throw new Error(`attach sub failed (${attachRes.status})`);

      const membersRes = await fetch(`/api/custom/carpool/subscriptions/${encodeURIComponent(chatgptId)}/members`, {
        method: "PUT",
        credentials: "include",
        headers,
        body: JSON.stringify({
          expectedUpdatedAt: updatedAt,
          enabled: true,
          splitMode: "custom",
          account: "gpt.team@example.invalid",
          cardLast4: "4242",
          members: [
            {
              name: "合成车友甲",
              wechat: "wx_hidden_secret",
              email: "member.secret@example.invalid",
              customAmount: 40,
              amountCny: 40,
              joinDate: p.memberJoinDate,
              expiryDate: p.memberExpiryDate,
              status: "active",
              billingCycle: "monthly",
              autoCalcExpiry: false,
            },
          ],
        }),
      });
      if (!membersRes.ok) throw new Error(`save members failed (${membersRes.status}): ${await membersRes.text()}`);
      return { claudeId, chatgptId, geminiId, planId };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, params);

  if ("error" in seeded) throw new Error(`构造 AI 中心合成测试数据失败：${seeded.error}`);
  return {
    planId: seeded.planId,
    planName: params.planName,
    claudeSub: { id: seeded.claudeId, name: params.claudeName, email: "claude.owner@example.invalid", cardName: "招行全币卡", cardLast4: "4242" },
    chatgptSub: { id: seeded.chatgptId, name: params.chatgptName, email: "gpt.team@example.invalid", cardName: "招行全币卡", cardLast4: "4242", memberName: "合成车友甲" },
    geminiSub: { id: seeded.geminiId, name: params.geminiName, email: "gemini.solo@example.invalid", cardName: "Wise 虚拟卡", cardLast4: "8888" },
    subscriptionIds: [seeded.claudeId, seeded.chatgptId, seeded.geminiId],
  };
}

async function readSubscriptionSnapshot(page: Page, subscriptionId: string): Promise<SubscriptionSnapshot> {
  const result = await page.evaluate(async (id) => {
    const res = await fetch(`/api/app/subscriptions/${encodeURIComponent(id)}`, { credentials: "include" });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const sub = ((await res.json()) as { data?: { subscription?: Record<string, unknown> } }).data?.subscription;
    if (!sub || typeof sub["id"] !== "string") return { error: "not-found" };
    return {
      id: sub["id"],
      name: String(sub["name"] ?? ""),
      price: String(sub["price"] ?? ""),
      currency: String(sub["currency"] ?? ""),
      nextBillingDate: String(sub["nextBillingDate"] ?? ""),
      updatedAt: String(sub["updatedAt"] ?? ""),
      paymentMethod: typeof sub["paymentMethod"] === "string" ? sub["paymentMethod"] : null,
      notes: typeof sub["notes"] === "string" ? sub["notes"] : null,
    };
  }, subscriptionId);
  if ("error" in result) throw new Error(`读取订阅快照失败 (${subscriptionId}): ${result.error}`);
  return result;
}

async function readCarpoolPlanSnapshot(page: Page, planId: string, subscriptionId: string): Promise<CarpoolPlanSnapshot> {
  const result = await page.evaluate(
    async ({ pid, sid }) => {
      const res = await fetch(`/api/custom/carpool/plans/${encodeURIComponent(pid)}`, { credentials: "include" });
      if (!res.ok) return { error: `HTTP ${res.status}` };
      const plan = ((await res.json()) as {
        data?: {
          plan?: {
            id?: string;
            name?: string;
            subscriptions?: Array<{
              id?: string;
              enabled?: boolean;
              account?: string | null;
              cardLast4?: string | null;
              members?: Array<{ name?: string; amountCny?: number | null }>;
            }>;
          };
        };
      }).data?.plan;
      const sub = plan?.subscriptions?.find((item) => item.id === sid);
      if (!plan?.id || !sub?.id) return { error: "not-found" };
      return {
        id: plan.id,
        name: String(plan.name ?? ""),
        subscriptionId: sub.id,
        enabled: Boolean(sub.enabled),
        account: sub.account ?? null,
        cardLast4: sub.cardLast4 ?? null,
        memberNames: (sub.members ?? []).map((m) => String(m.name ?? "")),
        memberAmounts: (sub.members ?? []).map((m) => (typeof m.amountCny === "number" ? m.amountCny : null)),
      };
    },
    { pid: planId, sid: subscriptionId },
  );
  if ("error" in result) throw new Error(`读取拼车快照失败 (${planId}/${subscriptionId}): ${result.error}`);
  return result;
}

async function cleanupScopedAiCenterLinks(page: Page, subscriptionIds: readonly string[]): Promise<void> {
  if (subscriptionIds.length === 0 || page.isClosed() || !/^https?:/.test(page.url())) return;
  await page.evaluate(async (targetIds) => {
    const csrf = document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith("renewlet_csrf="))?.slice("renewlet_csrf=".length);
    if (!csrf) return;
    const getRes = await fetch("/api/custom/ai-center/state", { credentials: "include" });
    if (!getRes.ok) return;
    const state = ((await getRes.json().catch(() => null)) as {
      data?: { revision?: number; platforms?: unknown[]; links?: Array<{ subscriptionId: string }> };
    } | null)?.data;
    if (!state || typeof state.revision !== "number" || !Array.isArray(state.platforms) || !Array.isArray(state.links)) return;
    const targetSet = new Set(targetIds);
    // 仅移出本用例创建的 subscriptionId，禁止清空其他已有账号状态。
    const remainingLinks = state.links.filter((link) => !targetSet.has(link.subscriptionId));
    if (remainingLinks.length === state.links.length) return;
    await fetch("/api/custom/ai-center/state", {
      method: "PUT",
      credentials: "include",
      headers: { "content-type": "application/json", "X-Renewlet-CSRF": decodeURIComponent(csrf) },
      body: JSON.stringify({ revision: state.revision, platforms: state.platforms, links: remainingLinks }),
    });
  }, [...subscriptionIds]);
}

async function cleanupSyntheticCarpoolPlans(page: Page, prefix: string): Promise<void> {
  if (page.isClosed() || !/^https?:/.test(page.url())) return;
  await page.evaluate(async (planPrefix) => {
    const csrf = document.cookie.split(";").map((s) => s.trim()).find((s) => s.startsWith("renewlet_csrf="))?.slice("renewlet_csrf=".length);
    if (!csrf) return;
    const listRes = await fetch("/api/custom/carpool/plans", { credentials: "include" });
    if (!listRes.ok) return;
    const plans = ((await listRes.json().catch(() => null)) as { data?: { plans?: Array<{ id?: unknown; name?: unknown }> } } | null)?.data?.plans ?? [];
    for (const plan of plans) {
      if (typeof plan.id !== "string" || typeof plan.name !== "string" || !plan.name.startsWith(planPrefix)) continue;
      await fetch(`/api/custom/carpool/plans/${encodeURIComponent(plan.id)}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "X-Renewlet-CSRF": decodeURIComponent(csrf) },
      });
    }
  }, prefix);
}

function assertCleanNetwork(monitor: NetworkMonitor, label: string, checkCoreConcurrency = false): void {
  expectNoBlockingNetworkIssues(monitor, label);
  const customFailures = monitor.responses
    .filter((r) => r.pathname.startsWith("/api/custom/ai-center/") || r.pathname.startsWith("/api/custom/carpool/"))
    .filter((r) => r.status >= 400)
    .map((r) => `${r.method} ${r.pathname} -> ${r.status}`);
  expect(customFailures, `${label}: unexpected custom API errors`).toEqual([]);
  const carpoolNotifyWrites = monitor.requests
    .filter((r) => ["POST", "PUT", "PATCH", "DELETE"].includes(r.method) && r.pathname.startsWith("/api/custom/carpool/notification"))
    .map((r) => `${r.method} ${r.pathname}`);
  expect(carpoolNotifyWrites, `${label}: carpool notification must not be modified or triggered`).toEqual([]);
  expectNoNotificationSideEffects(monitor, label);
  expectNoSettingsWrites(monitor, label);
  expectNoAdminWrites(monitor, label);
  if (checkCoreConcurrency) {
    expectNoConcurrentCoreRequests(monitor, label);
    expectNoRepeatedSessionWithin(monitor, label);
  }
}

function accountArticle(page: Page, titleText: string): Locator {
  return page.locator('div[aria-label="AI 账号列表"] article').filter({ hasText: titleText }).first();
}

async function batchLinkAllSyntheticSubscriptions(page: Page, fixture: SyntheticFixture, overflowLabel?: string) {
  await page.getByRole("button", { name: /关联已有订阅/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "关联已有订阅" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(fixture.claudeSub.name);
  await expect(dialog).toContainText(fixture.chatgptSub.name);
  await expect(dialog).toContainText(fixture.geminiSub.name);
  if (overflowLabel) await expectNoHorizontalOverflow(page, `${overflowLabel} link dialog`);

  await dialog.getByRole("button", { name: /全选当前筛选范围/ }).click();
  await expect(dialog).toContainText("已勾选 3 条");

  const savePromise = page.waitForResponse(
    (res) => new URL(res.url()).pathname === "/api/custom/ai-center/state" && res.request().method() === "PUT",
  );
  await dialog.getByRole("button", { name: /关联已选（3）/ }).click();
  const saveRes = await savePromise;
  expect(saveRes.ok(), await saveRes.text()).toBe(true);
  await expect(dialog).toContainText("所有现有订阅均已关联至 AI 中心");

  await dialog.locator("[data-dialog-close]").click();
  await expect(dialog).toBeHidden();

  const list = page.getByLabel("AI 账号列表");
  await expect(list).toContainText(fixture.claudeSub.name);
  await expect(list).toContainText(fixture.chatgptSub.name);
  await expect(list).toContainText(fixture.geminiSub.name);
}

async function assertReverseLookupByEmailAndCard(page: Page, fixture: SyntheticFixture): Promise<void> {
  const searchInput = page.getByLabel("搜索 AI 账号");
  const list = page.getByLabel("AI 账号列表");

  await searchInput.fill(fixture.geminiSub.email);
  await expect(page.getByText(/命中 1 个账号/)).toBeVisible();
  await expect(list).toContainText(fixture.geminiSub.name);
  await expect(list).not.toContainText(fixture.claudeSub.name);
  await page.getByRole("button", { name: "清除搜索" }).click();

  await searchInput.fill(fixture.claudeSub.cardName);
  await expect(page.getByText(/命中 2 个账号/)).toBeVisible();
  await expect(list).toContainText(fixture.claudeSub.name);
  await expect(list).toContainText(fixture.chatgptSub.name);
  await expect(list).not.toContainText(fixture.geminiSub.name);
  await page.getByRole("button", { name: "清除搜索" }).click();

  await accountArticle(page, fixture.claudeSub.name)
    .getByRole("button", { name: `按卡信息反查 ${fixture.claudeSub.cardName} · ${fixture.claudeSub.cardLast4}` })
    .click();
  await expect(searchInput).toHaveValue(fixture.claudeSub.cardLast4);
  await expect(page.getByText(/命中 2 个账号/)).toBeVisible();
  await expect(list).toContainText(fixture.claudeSub.name);
  await expect(list).toContainText(fixture.chatgptSub.name);
  await expect(list).not.toContainText(fixture.geminiSub.name);
  await page.getByRole("button", { name: "清除搜索" }).click();
}

async function assertExpandedCarpoolSummary(row: Locator, fixture: SyntheticFixture): Promise<void> {
  await expect(row).toContainText(fixture.chatgptSub.memberName);
  await expect(row).toContainText("¥40.00/月");
  await expect(row).toContainText("¥80.00");
  await expect(row).not.toContainText("wx_hidden_secret");
  await expect(row).not.toContainText("member.secret@example.invalid");
}

async function assertCarpoolDeepLinkEditorAndTarget(page: Page, row: Locator, fixture: SyntheticFixture): Promise<void> {
  await row.getByRole("link", { name: `拼车计划：${fixture.planName}` }).click();
  await expect(page).toHaveURL(/\/carpool$/);
  const editorDialog = page.getByRole("dialog", { name: `管理拼车 · ${fixture.chatgptSub.name}` });
  await expect(editorDialog).toBeVisible();
  await expect(editorDialog.getByPlaceholder("例如：共享的 GPT 账号 / 登录邮箱", { exact: true })).toHaveValue(fixture.chatgptSub.email);
  await expect(editorDialog.getByPlaceholder("如 1234", { exact: true })).toHaveValue(fixture.chatgptSub.cardLast4);
  await expect(editorDialog.getByPlaceholder("车友", { exact: true })).toHaveValue(fixture.chatgptSub.memberName);
  await expect(editorDialog.getByPlaceholder("微信号", { exact: true })).toHaveValue("wx_hidden_secret");
  await expect(editorDialog.getByPlaceholder("邮箱", { exact: true })).toHaveValue("member.secret@example.invalid");
  await expect(editorDialog.getByPlaceholder("¥ 0.00", { exact: true })).toHaveValue("40");

  await editorDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(editorDialog).toBeHidden();
  await expect(page.getByRole("heading", { name: fixture.planName, exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toContainText(`已定位到目标车辆：${fixture.chatgptSub.name}`);
  const targetCar = page.getByRole("button", { name: new RegExp(fixture.chatgptSub.name) }).first();
  await expect(targetCar).toBeVisible();
  await expect(targetCar).toHaveAttribute("data-deep-link-target", "true");
  await expect(targetCar).toContainText(fixture.chatgptSub.memberName);
}

async function assertPrivacyModeMasking(page: Page, fixture: SyntheticFixture): Promise<void> {
  await page.getByRole("button", { name: "隐私隐藏" }).click();
  await expect(page.getByRole("button", { name: "显示明文" })).toHaveAttribute("aria-pressed", "true");
  const mainText = await page.locator("main").innerText();
  for (const secret of [
    fixture.claudeSub.email,
    fixture.chatgptSub.email,
    fixture.geminiSub.email,
    fixture.claudeSub.cardName,
    fixture.claudeSub.cardLast4,
    fixture.geminiSub.cardName,
    fixture.geminiSub.cardLast4,
    fixture.chatgptSub.memberName,
    fixture.chatgptSub.name,
    fixture.planName,
  ]) {
    expect(mainText).not.toContain(secret);
  }
  for (const masked of ["卡名已隐藏", "••••", "成员 #1", "隐私模式已隐藏原始订阅名", "拼车计划 #1", "已隐藏"]) {
    expect(mainText).toContain(masked);
  }
}

async function unbindAndVerifyOriginalIntact(
  page: Page,
  fixture: SyntheticFixture,
  subBefore: SubscriptionSnapshot,
  planBefore: CarpoolPlanSnapshot,
): Promise<void> {
  const row = accountArticle(page, fixture.chatgptSub.name);
  await row.getByRole("button", { name: "移出 AI 中心" }).click();
  await expect(row).toContainText("仅解除关联，不删除原订阅与拼车记录");

  const unlinkPromise = page.waitForResponse(
    (res) => new URL(res.url()).pathname === "/api/custom/ai-center/state" && res.request().method() === "PUT",
  );
  await row.getByRole("button", { name: "确认移出" }).click();
  const unlinkRes = await unlinkPromise;
  expect(unlinkRes.ok(), await unlinkRes.text()).toBe(true);

  const list = page.getByLabel("AI 账号列表");
  await expect(list).not.toContainText(fixture.chatgptSub.name);
  await expect(list).toContainText(fixture.claudeSub.name);
  await expect(list).toContainText(fixture.geminiSub.name);

  expect(await readSubscriptionSnapshot(page, fixture.chatgptSub.id)).toEqual(subBefore);
  expect(await readCarpoolPlanSnapshot(page, fixture.planId, fixture.chatgptSub.id)).toEqual(planBefore);
}

test.describe("ai-center desktop (isolated local cloudflare)", () => {
  test.use({ viewport: { width: 1280, height: 800 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });

  test("desktop navigation reaches AI center and survives direct refresh", async ({ page }, testInfo) => {
    const baseURL = requireIsolatedLocalBaseURL();
    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);

    try {
      await ensureIsolatedSession(page, baseURL);
      const navLink = page.getByTestId("app-header-desktop-nav").getByRole("link", { name: "AI 中心", exact: true });
      await expect(navLink).toBeVisible();
      await navLink.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      await expect(page.getByRole("heading", { name: "AI 中心", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page, "ai-center desktop initial");

      await page.reload();
      await expect(page).toHaveURL(/\/ai-center$/);
      await expect(page.getByRole("heading", { name: "AI 中心", exact: true })).toBeVisible();
      await expectNoHorizontalOverflow(page, "ai-center desktop after reload");
      assertCleanNetwork(monitor, "ai-center desktop navigation", true);
    } finally {
      await attachNetworkSummary(testInfo, monitor);
    }
  });

  test("desktop batch link, platform switch & memory, reverse lookup, carpool/subscription detail, privacy, and unbind", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const baseURL = requireIsolatedLocalBaseURL();
    test.skip(!explicitTemporaryWritesEnabled(), "需要显式设置 RENEWLET_E2E_WRITE_SCOPE=temporary-write-delete。");

    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);
    const prefix = createSyntheticPrefix(testInfo);
    let createdSubIds: string[] = [];

    try {
      await ensureIsolatedSession(page, baseURL);
      await assertIsolatedEmptySyntheticUser(page);
      const fixture = await seedSyntheticAiData(page, prefix);
      createdSubIds = fixture.subscriptionIds;
      const subBefore = await readSubscriptionSnapshot(page, fixture.chatgptSub.id);
      const planBefore = await readCarpoolPlanSnapshot(page, fixture.planId, fixture.chatgptSub.id);

      const desktopNav = page.getByTestId("app-header-desktop-nav").getByRole("link", { name: "AI 中心", exact: true });
      await desktopNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      await batchLinkAllSyntheticSubscriptions(page, fixture, "ai-center desktop");

      const costSection = page.locator('section[aria-label="费用概览"]');
      await expect(costSection).toContainText("¥360.00");
      await expect(costSection).toContainText("¥40.00");
      await expect(costSection).toContainText("¥320.00");
      await expectNoHorizontalOverflow(page, "ai-center desktop after batch link");

      // Claude / ChatGPT / Gemini 平台切换与刷新后记忆。
      const sidebar = page.locator('aside[aria-label="AI 平台与快捷筛选"]');
      const list = page.getByLabel("AI 账号列表");
      await sidebar.getByRole("button", { name: /^Claude\b/ }).click();
      await expect(list).toContainText(fixture.claudeSub.name);
      await expect(list).not.toContainText(fixture.chatgptSub.name);

      await sidebar.getByRole("button", { name: /^ChatGPT\b/ }).click();
      await expect(list).toContainText(fixture.chatgptSub.name);
      await expect(list).not.toContainText(fixture.geminiSub.name);

      await sidebar.getByRole("button", { name: /^Gemini\b/ }).click();
      await expect(list).toContainText(fixture.geminiSub.name);
      await expect(list).not.toContainText(fixture.claudeSub.name);

      await page.reload();
      await expect(sidebar.getByRole("button", { name: /^Gemini\b/ })).toHaveAttribute("aria-current", "page");
      await expect(list).toContainText(fixture.geminiSub.name);
      await expect(list).not.toContainText(fixture.claudeSub.name);
      await sidebar.getByRole("button", { name: /^全部账号/ }).click();

      await assertReverseLookupByEmailAndCard(page, fixture);

      // 拼车成员/金额、拼车计划跳转与原订阅详情深链。
      const gptRow = accountArticle(page, fixture.chatgptSub.name);
      await gptRow.getByRole("button", { name: "展开明细" }).click();
      await assertExpandedCarpoolSummary(gptRow, fixture);

      await assertCarpoolDeepLinkEditorAndTarget(page, gptRow, fixture);

      await desktopNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      const gptRowAgain = accountArticle(page, fixture.chatgptSub.name);
      await gptRowAgain.getByRole("button", { name: "展开明细" }).click();
      await gptRowAgain.getByRole("link", { name: "查看订阅" }).click();
      await expect(page).toHaveURL(/\/subscriptions$/);
      const subDetailDialog = page.getByRole("dialog", { name: fixture.chatgptSub.name });
      await expect(subDetailDialog).toBeVisible();
      await subDetailDialog.getByRole("button", { name: "关闭" }).first().click();
      await expect(subDetailDialog).toBeHidden();

      await desktopNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      await accountArticle(page, fixture.chatgptSub.name).getByRole("button", { name: "展开明细" }).click();

      await assertPrivacyModeMasking(page, fixture);
      await expectNoHorizontalOverflow(page, "ai-center desktop privacy mode");
      await page.getByRole("button", { name: "显示明文" }).click();

      await unbindAndVerifyOriginalIntact(page, fixture, subBefore, planBefore);
      await expectNoHorizontalOverflow(page, "ai-center desktop final");
      assertCleanNetwork(monitor, "ai-center desktop lifecycle");
    } finally {
      await cleanupScopedAiCenterLinks(page, createdSubIds);
      await cleanupSyntheticCarpoolPlans(page, prefix);
      await cleanupTemporarySubscriptions(page, prefix);
      await attachNetworkSummary(testInfo, monitor);
    }
  });
});

test.describe("ai-center mobile (isolated local cloudflare)", () => {
  test.use({ viewport: { width: 393, height: 851 }, hasTouch: true, isMobile: true, locale: "zh-CN", timezoneId: "Asia/Shanghai" });

  test("mobile navigation reaches AI center, reloads, and avoids overflow at 393px and 320px", async ({ page }, testInfo) => {
    const baseURL = requireIsolatedLocalBaseURL();
    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);

    try {
      await ensureIsolatedSession(page, baseURL);
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 home");

      const mobileNav = page.getByTestId("app-header-mobile-nav").getByRole("link", { name: "AI 中心", exact: true });
      await mobileNav.scrollIntoViewIfNeeded();
      await expect(mobileNav).toBeVisible();
      await mobileNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      await expect(page.getByRole("heading", { name: "AI 中心", exact: true })).toBeVisible();
      await expect(page.getByLabel("切换平台或快捷筛选")).toBeVisible();
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 initial");

      await page.reload();
      await expect(page).toHaveURL(/\/ai-center$/);
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 after reload");

      await page.setViewportSize({ width: 320, height: 568 });
      await expect(page.getByRole("heading", { name: "AI 中心", exact: true })).toBeVisible();
      await expect(page.getByLabel("切换平台或快捷筛选")).toBeVisible();
      await expectNoHorizontalOverflow(page, "ai-center mobile 320");
      assertCleanNetwork(monitor, "ai-center mobile navigation");
    } finally {
      await attachNetworkSummary(testInfo, monitor);
    }
  });

  test("mobile batch link, platform switch & memory, reverse lookup, carpool/subscription detail, privacy, unbind, and 320px check", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    const baseURL = requireIsolatedLocalBaseURL();
    test.skip(!explicitTemporaryWritesEnabled(), "需要显式设置 RENEWLET_E2E_WRITE_SCOPE=temporary-write-delete。");

    await isolateBrowserNetwork(page, new URL(baseURL).origin);
    const monitor = createNetworkMonitor(page);
    const prefix = createSyntheticPrefix(testInfo);
    let createdSubIds: string[] = [];

    try {
      await ensureIsolatedSession(page, baseURL);
      await assertIsolatedEmptySyntheticUser(page);
      const fixture = await seedSyntheticAiData(page, prefix);
      createdSubIds = fixture.subscriptionIds;
      const subBefore = await readSubscriptionSnapshot(page, fixture.chatgptSub.id);
      const planBefore = await readCarpoolPlanSnapshot(page, fixture.planId, fixture.chatgptSub.id);

      const mobileNav = page.getByTestId("app-header-mobile-nav").getByRole("link", { name: "AI 中心", exact: true });
      await mobileNav.scrollIntoViewIfNeeded();
      await mobileNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);

      await batchLinkAllSyntheticSubscriptions(page, fixture, "ai-center mobile 393");
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 after batch link");

      // 移动端下拉切换 Claude / ChatGPT / Gemini 与刷新记忆。
      const viewSelect = page.getByLabel("切换平台或快捷筛选");
      const list = page.getByLabel("AI 账号列表");
      await viewSelect.selectOption("claude");
      await expect(list).toContainText(fixture.claudeSub.name);
      await expect(list).not.toContainText(fixture.chatgptSub.name);

      await viewSelect.selectOption("chatgpt");
      await expect(list).toContainText(fixture.chatgptSub.name);
      await expect(list).not.toContainText(fixture.geminiSub.name);

      await viewSelect.selectOption("gemini");
      await expect(list).toContainText(fixture.geminiSub.name);
      await expect(list).not.toContainText(fixture.claudeSub.name);

      await page.reload();
      await expect(viewSelect).toHaveValue("gemini");
      await expect(list).toContainText(fixture.geminiSub.name);
      await expect(list).not.toContainText(fixture.claudeSub.name);
      await viewSelect.selectOption("all");

      await assertReverseLookupByEmailAndCard(page, fixture);

      const gptRow = accountArticle(page, fixture.chatgptSub.name);
      await gptRow.getByRole("button", { name: "展开明细" }).click();
      await assertExpandedCarpoolSummary(gptRow, fixture);
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 expanded");

      // 320px 窄屏展开明细 + 隐私模式无横向溢出校验。
      await page.setViewportSize({ width: 320, height: 568 });
      await expectNoHorizontalOverflow(page, "ai-center mobile 320 expanded");
      await assertPrivacyModeMasking(page, fixture);
      await expectNoHorizontalOverflow(page, "ai-center mobile 320 privacy mode");
      await page.getByRole("button", { name: "显示明文" }).click();
      await page.setViewportSize({ width: 393, height: 851 });

      await gptRow.getByRole("link", { name: "查看订阅" }).click();
      await expect(page).toHaveURL(/\/subscriptions$/);
      const subDetailDialog = page.getByRole("dialog", { name: fixture.chatgptSub.name });
      await expect(subDetailDialog).toBeVisible();
      await subDetailDialog.getByRole("button", { name: "关闭" }).first().click();
      await expect(subDetailDialog).toBeHidden();

      await mobileNav.scrollIntoViewIfNeeded();
      await mobileNav.click();
      await expect(page).toHaveURL(/\/ai-center$/);
      await accountArticle(page, fixture.chatgptSub.name).getByRole("button", { name: "展开明细" }).click();

      await unbindAndVerifyOriginalIntact(page, fixture, subBefore, planBefore);
      await expectNoHorizontalOverflow(page, "ai-center mobile 393 final");
      assertCleanNetwork(monitor, "ai-center mobile lifecycle");
    } finally {
      await cleanupScopedAiCenterLinks(page, createdSubIds);
      await cleanupSyntheticCarpoolPlans(page, prefix);
      await cleanupTemporarySubscriptions(page, prefix);
      await attachNetworkSummary(testInfo, monitor);
    }
  });
});
