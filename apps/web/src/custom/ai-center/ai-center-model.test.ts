import { beforeEach, describe, expect, it } from "vitest";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import type { AiLink, AiPlatform, AiSourceSubscription } from "./api";
import {
  addPlatformItem,
  canMovePlatform,
  computeAccountMonthlyCost,
  computeAccountsSummaryCost,
  deleteEmptyPlatformItem,
  filterAiAccounts,
  formatCardSourceSummary,
  getMaskedSubscriptionTitle,
  getSafeHttpUrl,
  isAiLinkDraftDirty,
  maskCardLast4,
  maskCardName,
  maskCarpoolPlanName,
  maskEmail,
  maskLoginMethodForPrivacy,
  maskPaymentMethodForPrivacy,
  maskPlanForPrivacy,
  maskUsageForPrivacy,
  movePlatformItem,
  readLastSelectedView,
  renamePlatformItem,
  resolveAccountPrimaryDisplay,
  resolveAiAccountView,
  resolveAutoExtractedPreview,
  sortAiAccounts,
  toAiLinkDraft,
  togglePinPlatformItem,
  validateAndBuildAiLink,
  writeLastSelectedView,
} from "./ai-center-model";

const TODAY = "2026-08-20";

const DEFAULT_PLATFORMS: AiPlatform[] = [
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "gemini", name: "Gemini", pinned: false },
];

const EXCHANGE_OK: CarpoolCurrencyRates = {
  rates: { USD: 1, CNY: 7.2, EUR: 0.9 },
  convert: (amount, from, to) => {
    const rates: Record<string, number> = { USD: 1, CNY: 7.2, EUR: 0.9 };
    const fromRate = rates[from] ?? 1;
    const toRate = rates[to] ?? 1;
    return (amount / fromRate) * toRate;
  },
};

function makeSub(overrides: Partial<AiSourceSubscription> = {}): AiSourceSubscription {
  return {
    id: "sub_1",
    name: "alice.secret@gmail.com 招行全币卡4242 Claude Max",
    logo: null,
    price: 20,
    currency: "USD",
    status: "active",
    nextBillingDate: "2026-08-25",
    updatedAt: "2026-08-19T00:00:00.000Z",
    account: null,
    cardLast4: null,
    enabled: false,
    splitMode: "equal",
    members: [],
    yourShare: null,
    plans: [],
    billingCycle: "monthly",
    oneTimeTermCount: null,
    oneTimeTermUnit: null,
    paymentMethod: "credit_card",
    website: "https://claude.ai",
    hints: {
      email: "alice.secret@gmail.com",
      cardName: "招行全币卡",
      cardLast4: "4242",
      platformId: "claude",
      plan: "Max 20x",
    },
    ...overrides,
  };
}

describe("ai-center-model domain logic", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("resolves live carpool values ahead of hints while manual overrides take precedence", () => {
    const sub = makeSub({
      account: "carpool-live@openai.com",
      cardLast4: "9876",
    });

    const autoView = resolveAiAccountView(
      { subscriptionId: sub.id, platformId: "claude" },
      sub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    expect(autoView.email).toEqual({ value: "carpool-live@openai.com", source: "carpool" });
    expect(autoView.cardLast4).toEqual({ value: "9876", source: "carpool" });
    expect(autoView.cardName).toEqual({ value: "招行全币卡", source: "hints" });
    expect(autoView.plan).toEqual({ value: "Max 20x", source: "hints" });
    expect(autoView.alias).toEqual({ value: sub.name, source: "subscription" });

    const manualView = resolveAiAccountView(
      {
        subscriptionId: sub.id,
        platformId: "claude",
        alias: "主力开发号",
        email: "override@example.com",
        cardLast4: "1111",
      },
      sub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    expect(manualView.alias).toEqual({ value: "主力开发号", source: "manual" });
    expect(manualView.email).toEqual({ value: "override@example.com", source: "manual" });
    expect(manualView.cardLast4).toEqual({ value: "1111", source: "manual" });
  });

  it("masks emails, card details, and raw subscription names without leaking sensitive text", () => {
    expect(maskEmail("alice.secret@gmail.com")).toBe("al***@***");
    expect(maskCardName("招行全币卡")).toBe("卡名已隐藏");
    expect(maskCardLast4("4242")).toBe("••••");
    const maskedTitle = getMaskedSubscriptionTitle("Claude", "Max 20x", 1);
    expect(maskedTitle).toBe("Claude · Max 20x");
    expect(maskedTitle).not.toContain("alice");
    expect(maskedTitle).not.toContain("4242");
  });

  it("validates http(s) website URLs and rejects unsafe protocols", () => {
    expect(getSafeHttpUrl("https://claude.ai/chats")).toBe("https://claude.ai/chats");
    expect(getSafeHttpUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    expect(getSafeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(getSafeHttpUrl("data:text/html,<h1>x</h1>")).toBeNull();
    expect(getSafeHttpUrl("not a url")).toBeNull();
  });

  it("sorts accounts by effective expiry: expired -> active/expiring ascending -> buyout -> paused/cancelled", () => {
    const expiredSub = makeSub({ id: "expired", status: "active", nextBillingDate: "2026-08-10" });
    const expiringSub = makeSub({ id: "expiring", status: "active", nextBillingDate: "2026-08-23" });
    const futureSub = makeSub({ id: "future", status: "active", nextBillingDate: "2026-09-20" });
    const buyoutSub = makeSub({
      id: "buyout",
      status: "active",
      billingCycle: "one-time",
      oneTimeTermCount: null,
      oneTimeTermUnit: null,
      nextBillingDate: "2025-01-01",
    });
    const pausedSub = makeSub({ id: "paused", status: "paused", nextBillingDate: "2026-08-01" });

    const views = [pausedSub, futureSub, buyoutSub, expiringSub, expiredSub].map((sub) =>
      resolveAiAccountView({ subscriptionId: sub.id, platformId: "claude" }, sub, DEFAULT_PLATFORMS[0], TODAY),
    );

    const sorted = sortAiAccounts(views);
    expect(sorted.map((v) => v.subscriptionId)).toEqual([
      "expired",
      "expiring",
      "future",
      "buyout",
      "paused",
    ]);

    // 一次性买断虽然 nextBillingDate 早于今天，但有效状态不是 expired，且标记为 buyout。
    const buyoutView = sorted.find((v) => v.subscriptionId === "buyout");
    expect(buyoutView?.isBuyout).toBe(true);
    expect(buyoutView?.effectiveStatus).toBe("active");
    expect(buyoutView?.isExpiringSoon).toBe(false);
  });

  it("computes carpool costs only when plans non-empty and enabled, without duplicating multi-plan subscriptions", () => {
    const multiPlanSub = makeSub({
      id: "sub_carpool",
      price: 100,
      currency: "CNY",
      enabled: true,
      splitMode: "custom",
      plans: [
        { id: "p1", name: "计划A" },
        { id: "p2", name: "计划B" },
      ],
      members: [
        {
          id: "m1",
          name: "成员A",
          amount: 30,
          monthlyAmountCny: 30,
          amountCny: 30,
          joinDate: "2026-07-01",
          expiryDate: "2026-09-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-09-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          collectible: true,
        },
        {
          id: "m2",
          name: "成员B",
          amount: 25,
          monthlyAmountCny: 25,
          amountCny: 25,
          joinDate: "2026-07-01",
          expiryDate: "2026-08-01",
          status: "expired",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-08-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          collectible: false,
        },
      ],
    });

    // enabled=true 但 plans=[] 时不按拼车计算
    const staleEnabledSub = makeSub({
      id: "sub_stale",
      price: 50,
      currency: "CNY",
      enabled: true,
      plans: [],
      members: multiPlanSub.members,
    });

    // 过期与暂停不纳入有效支出
    const expiredSub = makeSub({
      id: "sub_exp",
      price: 80,
      currency: "CNY",
      status: "active",
      nextBillingDate: "2026-08-01",
    });

    const buyoutSub = makeSub({
      id: "sub_buyout",
      price: 300,
      currency: "CNY",
      billingCycle: "one-time",
      nextBillingDate: "2026-01-01",
    });

    const views = [multiPlanSub, staleEnabledSub, expiredSub, buyoutSub].map((sub) =>
      resolveAiAccountView({ subscriptionId: sub.id, platformId: "claude" }, sub, DEFAULT_PLATFORMS[0], TODAY),
    );

    expect(views[0]?.isCarpoolActive).toBe(true);
    expect(views[1]?.isCarpoolActive).toBe(false);

    const summary = computeAccountsSummaryCost(views, EXCHANGE_OK);
    expect(summary.effectiveAccountCount).toBe(2);
    expect(summary.excludedInactiveCount).toBe(1);
    expect(summary.buyoutCount).toBe(1);
    // 100 + 50 = 150（多计划不重复算，expired/buyout 不计入）
    expect(summary.grossMonthlyCny).toEqual({ ok: true, amount: 150 });
    // 仅 multiPlanSub 的可收成员 m1 = 30
    expect(summary.receivableMonthlyCny).toEqual({ ok: true, amount: 30 });
    // multiPlanSub 个人承担 70 + staleEnabledSub 自用 50 = 120
    expect(summary.personalMonthlyCny).toEqual({ ok: true, amount: 120 });
  });

  it("refuses 1:1 fallback when exchange rate is missing", () => {
    const usdSub = makeSub({ id: "sub_usd", price: 20, currency: "USD" });
    const view = resolveAiAccountView(
      { subscriptionId: usdSub.id, platformId: "claude" },
      usdSub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    const brokenExchange: CarpoolCurrencyRates = {
      rates: { CNY: 7.2 },
      convert: (amount) => amount, // 模拟 1:1 兜底
    };
    const cost = computeAccountMonthlyCost(view, brokenExchange);
    expect(cost.grossCny).toEqual({ ok: false, missingCurrencies: ["USD"] });
    expect(cost.personalCny).toEqual({ ok: false, missingCurrencies: ["USD"] });
  });

  it("validates AiLink limits and keeps empty optional override fields omitted", () => {
    const validIds = new Set(["claude", "chatgpt"]);
    const badLast4 = validateAndBuildAiLink(
      {
        subscriptionId: "s1",
        platformId: "claude",
        alias: "",
        email: "",
        cardName: "",
        cardLast4: "12a4",
        plan: "",
        loginMethod: "",
        usage: "",
        accountStatus: "normal",
      },
      validIds,
    );
    expect(badLast4.ok).toBe(false);

    const clean = validateAndBuildAiLink(
      {
        subscriptionId: "s1",
        platformId: "claude",
        alias: "  开发主力  ",
        email: "   ",
        cardName: "",
        cardLast4: "",
        plan: "",
        loginMethod: "Google",
        usage: "",
        accountStatus: "backup",
      },
      validIds,
    );
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.link).toEqual({
        subscriptionId: "s1",
        platformId: "claude",
        alias: "开发主力",
        loginMethod: "Google",
        accountStatus: "backup",
      });
      expect("email" in clean.link).toBe(false);
      expect("cardLast4" in clean.link).toBe(false);
    }
  });

  it("handles platform CRUD, pin grouping, move boundaries, and blocks deleting non-empty platform", () => {
    const added = addPlatformItem(DEFAULT_PLATFORMS, "Cursor");
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.created.id.length).toBeLessThanOrEqual(64);

    const renamed = renamePlatformItem(added.platforms, added.created.id, "Cursor Pro");
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;

    const pinned = togglePinPlatformItem(renamed.platforms, "gemini");
    expect(pinned[0]?.id).toBe("gemini");
    expect(pinned[0]?.pinned).toBe(true);
    expect(canMovePlatform(pinned, "gemini", "down")).toBe(false);
    expect(canMovePlatform(pinned, "claude", "up")).toBe(false);
    expect(canMovePlatform(pinned, "claude", "down")).toBe(true);

    const moved = movePlatformItem(pinned, "claude", "down");
    expect(moved.map((p) => p.id)).toEqual(["gemini", "chatgpt", "claude", added.created.id]);

    const links: AiLink[] = [{ subscriptionId: "s1", platformId: "claude" }];
    expect(deleteEmptyPlatformItem(moved, links, "claude").ok).toBe(false);
    const deleted = deleteEmptyPlatformItem(moved, links, added.created.id);
    expect(deleted.ok).toBe(true);
  });

  it("scopes manual search to current platform view while allowing global search in all view", () => {
    const s1 = makeSub({
      id: "s1",
      name: "Claude A",
      hints: { email: "a@claude.dev", cardName: "招行白金", cardLast4: "4242", platformId: "claude", plan: "Max" },
    });
    const s2 = makeSub({
      id: "s2",
      name: "ChatGPT B",
      enabled: true,
      plans: [{ id: "p1", name: "TEAM" }],
      hints: { email: "b@gpt.dev", cardName: "招行白金", cardLast4: "4242", platformId: "chatgpt", plan: "Team" },
    });

    const views = [
      resolveAiAccountView({ subscriptionId: "s1", platformId: "claude" }, s1, DEFAULT_PLATFORMS[0], TODAY),
      resolveAiAccountView({ subscriptionId: "s2", platformId: "chatgpt" }, s2, DEFAULT_PLATFORMS[1], TODAY),
    ];

    // 当前在 Claude 平台，搜索尾号 4242 仅命中本平台账号，不串台到 ChatGPT
    const scopedSearch = filterAiAccounts(views, {
      view: "claude",
      modeFilter: "all",
      searchQuery: "4242",
    });
    expect(scopedSearch.map((v) => v.subscriptionId)).toEqual(["s1"]);

    // 切到「全部账号」视图后，搜索尾号 4242 跨平台命中两条
    const globalSearch = filterAiAccounts(views, {
      view: "all",
      modeFilter: "all",
      searchQuery: "4242",
    });
    expect(globalSearch.map((v) => v.subscriptionId)).toEqual(["s1", "s2"]);

    // 仅筛选拼车
    const carpoolOnly = filterAiAccounts(views, {
      view: "all",
      modeFilter: "carpool",
      searchQuery: "",
    });
    expect(carpoolOnly.map((v) => v.subscriptionId)).toEqual(["s2"]);
  });

  it("isolates remembered last platform by current user ID", () => {
    writeLastSelectedView("user-a", "claude");
    writeLastSelectedView("user-b", "gemini");
    expect(readLastSelectedView("user-a")).toBe("claude");
    expect(readLastSelectedView("user-b")).toBe("gemini");
    expect(readLastSelectedView(null)).toBeNull();
  });

  it("prefers real email hints over non-email carpool account nicknames and reports mixed card sources accurately", () => {
    const nicknameCarpoolSub = makeSub({
      id: "sub_nick",
      account: "团队主号01",
      cardLast4: "0852",
      hints: {
        email: "real.owner@example.invalid",
        cardName: "汇丰银行",
        cardLast4: "9999",
        platformId: "claude",
        plan: "Pro",
      },
    });
    const preview = resolveAutoExtractedPreview(nicknameCarpoolSub);
    expect(preview.email).toEqual({ value: "real.owner@example.invalid", source: "hints" });
    expect(preview.cardName).toEqual({ value: "汇丰银行", source: "hints" });
    expect(preview.cardLast4).toEqual({ value: "0852", source: "carpool" });
    expect(formatCardSourceSummary(preview.cardName, preview.cardLast4)).toBe(
      "卡名订阅提取 · 尾号拼车实时",
    );

    // 拼车 account 本身内嵌邮箱时提取邮箱并保留拼车来源
    const embeddedEmailSub = makeSub({
      account: "主号 (carpool.live@example.invalid)",
      hints: { email: "fallback@example.invalid", cardName: null, cardLast4: null, platformId: null, plan: null },
    });
    expect(resolveAutoExtractedPreview(embeddedEmailSub).email).toEqual({
      value: "carpool.live@example.invalid",
      source: "carpool",
    });

    // 无真实 email hints 时回退保留非邮箱拼车账号名
    const noEmailHintSub = makeSub({
      account: "仅代号账号",
      hints: { email: null, cardName: "中信银行", cardLast4: "6628", platformId: null, plan: null },
    });
    const noEmailPreview = resolveAutoExtractedPreview(noEmailHintSub);
    expect(noEmailPreview.email).toEqual({ value: "仅代号账号", source: "carpool" });
    expect(formatCardSourceSummary(noEmailPreview.cardName, noEmailPreview.cardLast4)).toBe(
      "订阅提取",
    );
  });

  it("prioritizes effective email or manual alias over redundant product names without duplicating email", () => {
    const redundantSub = makeSub({
      id: "sub_redundant",
      name: "Claude Pro lab115@example.invalid",
      hints: { email: "lab115@example.invalid", cardName: null, cardLast4: null, platformId: "claude", plan: "Pro" },
    });
    const redundantView = resolveAiAccountView(
      { subscriptionId: redundantSub.id, platformId: "claude" },
      redundantSub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    expect(resolveAccountPrimaryDisplay(redundantView)).toEqual({
      title: "lab115@example.invalid",
      duplicateEmailInTitle: true,
    });

    const productOnlySub = makeSub({
      id: "sub_prod_only",
      name: "Claude Pro",
      hints: { email: "dev@example.invalid", cardName: null, cardLast4: null, platformId: "claude", plan: "Pro" },
    });
    const productOnlyView = resolveAiAccountView(
      { subscriptionId: productOnlySub.id, platformId: "claude" },
      productOnlySub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    expect(resolveAccountPrimaryDisplay(productOnlyView)).toEqual({
      title: "dev@example.invalid",
      duplicateEmailInTitle: true,
    });

    const manualAliasView = resolveAiAccountView(
      { subscriptionId: productOnlySub.id, platformId: "claude", alias: "主力开发号" },
      productOnlySub,
      DEFAULT_PLATFORMS[0],
      TODAY,
    );
    expect(resolveAccountPrimaryDisplay(manualAliasView)).toEqual({
      title: "主力开发号",
      duplicateEmailInTitle: false,
    });
  });

  it("masks custom plans, login methods, payment methods, usage, and carpool plan names in privacy mode", () => {
    expect(maskPlanForPrivacy("Max 20x")).toBe("Max 20x");
    expect(maskPlanForPrivacy("张三私享版")).toBe("套餐已隐藏");
    expect(getMaskedSubscriptionTitle("Claude", "张三私享版", 2)).toBe("Claude #2");
    expect(maskLoginMethodForPrivacy("Google (alice@example.invalid)")).toBe("已隐藏");
    expect(maskPaymentMethodForPrivacy("招商银行信用卡 尾号 8821")).toBe("已隐藏");
    expect(maskUsageForPrivacy("给李四共用")).toBe("已隐藏");
    expect(maskCarpoolPlanName(0)).toBe("拼车计划 #1");

    const base = toAiLinkDraft({ subscriptionId: "s1", platformId: "claude", alias: "A" });
    expect(isAiLinkDraftDirty(base, { ...base })).toBe(false);
    expect(isAiLinkDraftDirty({ ...base, alias: "B" }, base)).toBe(true);
  });
});
