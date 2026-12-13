import { describe, expect, it, vi } from "vitest";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import { fetchAiCenterState, type AiPlanPrice, type AiPlatform, type AiSourceSubscription } from "./api";
import {
  buildNextPlanPrices,
  buildPlanPriceManagerEntries,
  buildPlatformPlanFilterOptions,
  buildPriceTierFilterOptions,
  computeAccountMonthlyCost,
  decodePlanFilterValue,
  encodePlanFilterValue,
  filterAiAccounts,
  formatUsdCents,
  getBuiltInPlanListPriceCents,
  HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
  normalizePlanKey,
  parseUsdToCents,
  PLAN_FILTER_ESCAPE_PREFIX,
  resolveAiAccountView,
  resolvePlanListPrice,
  resolvePriceTier,
  sortAiAccounts,
  TIER_10_20_KEY,
  TIER_100_KEY,
  TIER_200_KEY,
  UNPRICED_TIER_VALUE,
  UNSET_PLAN_FILTER_VALUE,
} from "./ai-center-model";

const TODAY = "2026-08-20";

const PLATFORMS: AiPlatform[] = [
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "gemini", name: "Gemini", pinned: false },
  { id: "opencode", name: "OpenCode", pinned: false },
  { id: "deepseek", name: "DeepSeek", pinned: false },
];

const EXCHANGE: CarpoolCurrencyRates = {
  rates: { USD: 1, CNY: 7.2, JPY: 150 },
  convert: (amount, from, to) => {
    const map: Record<string, number> = { USD: 1, CNY: 7.2, JPY: 150 };
    return (amount / (map[from] ?? 1)) * (map[to] ?? 1);
  },
};

function makeSub(overrides: Partial<AiSourceSubscription> = {}): AiSourceSubscription {
  return {
    id: "sub_1",
    name: "Test Account",
    logo: null,
    price: 20,
    currency: "USD",
    status: "active",
    nextBillingDate: "2026-09-15",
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
    website: null,
    hints: {
      email: "user@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: null,
      plan: null,
    },
    ...overrides,
  };
}

describe("ai-center plan list prices, tiers, scoped search, and sorting", () => {
  it("matches all offline built-in plan list prices with case, prefix, whitespace, and × variations while leaving ambiguous tiers unset", () => {
    // Gemini
    expect(getBuiltInPlanListPriceCents("gemini", "Pro")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("gemini", "Google AI Pro")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("gemini", "Gemini  AI  Pro")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("gemini", "Plus")).toBe(499);
    expect(getBuiltInPlanListPriceCents("gemini", "Gemini Plus")).toBe(499);
    expect(getBuiltInPlanListPriceCents("gemini", "Ultra 5x")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("gemini", "Gemini Ultra 5×")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("gemini", "Ultra 20X")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("gemini", "Google AI Ultra 20×")).toBe(20000);
    // 裸 Gemini Ultra 留待设置
    expect(getBuiltInPlanListPriceCents("gemini", "Ultra")).toBeNull();
    expect(getBuiltInPlanListPriceCents("gemini", "Gemini Ultra")).toBeNull();

    // Claude
    expect(getBuiltInPlanListPriceCents("claude", "Pro")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("claude", "Claude Pro")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("claude", "Max")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("claude", "Max 5x")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("claude", "Claude Max 5×")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("claude", "Max 20x")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("claude", "MAX 20×")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("claude", "Ultra")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("claude", "Claude Ultra")).toBe(20000);

    // ChatGPT
    expect(getBuiltInPlanListPriceCents("chatgpt", "Go")).toBe(800);
    expect(getBuiltInPlanListPriceCents("chatgpt", "ChatGPT Go")).toBe(800);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Plus")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "GPT Plus")).toBe(2000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro 100")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro $100")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro 5x")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "ChatGPT Pro 5×")).toBe(10000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro 200")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro 20×")).toBe(20000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro 500")).toBe(50000);
    expect(getBuiltInPlanListPriceCents("chatgpt", "Ｐｒｏ　２００")).toBe(20000);
    // 裸 ChatGPT Pro 留待设置
    expect(getBuiltInPlanListPriceCents("chatgpt", "Pro")).toBeNull();
    expect(getBuiltInPlanListPriceCents("chatgpt", "ChatGPT Pro")).toBeNull();

    // OpenCode
    expect(getBuiltInPlanListPriceCents("opencode", "Go")).toBe(1000);
    expect(getBuiltInPlanListPriceCents("opencode", "OpenCode Go")).toBe(1000);
    expect(getBuiltInPlanListPriceCents("opencode", "Go Plus")).toBe(4000);
    expect(getBuiltInPlanListPriceCents("opencode", "OpenCode Go Plus")).toBe(4000);
    expect(getBuiltInPlanListPriceCents("opencode", "Zen")).toBeNull();

    // 未知平台
    expect(getBuiltInPlanListPriceCents("deepseek", "Pro")).toBeNull();
  });

  it("isolates same-name plans across platforms, shares manual overrides within a platform, and survives platform rename", () => {
    expect(normalizePlanKey("  Ｐｒｏ\u3000 20X  ")).toBe("pro 20x");

    const overrides: AiPlanPrice[] = [
      { platformId: "chatgpt", plan: "pro", usdCents: 20000 },
      { platformId: "opencode", plan: "go", usdCents: 1500 },
    ];

    // ChatGPT Pro 手动设为 $200 不影响 Claude Pro ($20) 或 Gemini Pro ($20)
    expect(resolvePlanListPrice("chatgpt", "Pro", overrides)).toEqual({
      planKey: "pro",
      usdCents: 20000,
      source: "manual",
      presetUsdCents: null,
    });
    expect(resolvePlanListPrice("claude", "Pro", overrides)).toEqual({
      planKey: "pro",
      usdCents: 2000,
      source: "preset",
      presetUsdCents: 2000,
    });
    expect(resolvePlanListPrice("gemini", "Pro", overrides)).toEqual({
      planKey: "pro",
      usdCents: 2000,
      source: "preset",
      presetUsdCents: 2000,
    });

    // OpenCode Go 手动改为 $15 不影响 ChatGPT Go ($8)
    expect(resolvePlanListPrice("opencode", "GO", overrides).usdCents).toBe(1500);
    expect(resolvePlanListPrice("chatgpt", "Go", overrides).usdCents).toBe(800);

    // 平台改名后，按稳定 platformId 仍命中手动覆盖和原平台预设
    const renamedChatgpt: AiPlatform = { id: "chatgpt", name: "我的 OpenAI", pinned: false };
    const subA = makeSub({ id: "a", hints: { email: null, cardName: null, cardLast4: null, platformId: "chatgpt", plan: "Pro" } });
    const subB = makeSub({ id: "b", hints: { email: null, cardName: null, cardLast4: null, platformId: "chatgpt", plan: "pro" } });
    const viewA = resolveAiAccountView({ subscriptionId: "a", platformId: "chatgpt" }, subA, renamedChatgpt, TODAY, overrides);
    const viewB = resolveAiAccountView({ subscriptionId: "b", platformId: "chatgpt" }, subB, renamedChatgpt, TODAY, overrides);
    expect(viewA.listPrice.usdCents).toBe(20000);
    expect(viewB.listPrice.usdCents).toBe(20000);
  });

  it("maps Gemini Pro paid 720 JPY to $20 list price tier without altering real JPY monthly cost calculation", () => {
    const geminiJpySub = makeSub({
      id: "sub_gemini_jpy",
      name: "Gemini Pro 日区优惠",
      price: 720,
      currency: "JPY",
      hints: {
        email: "jp@example.invalid",
        cardName: null,
        cardLast4: null,
        platformId: "gemini",
        plan: "AI Pro",
      },
    });
    const view = resolveAiAccountView(
      { subscriptionId: geminiJpySub.id, platformId: "gemini" },
      geminiJpySub,
      PLATFORMS[2],
      TODAY,
      [],
    );

    // 标价归 $20 档（$10–20），绝不按 720 JPY ≈ $4.80 推档
    expect(view.listPrice.usdCents).toBe(2000);
    expect(view.listPrice.source).toBe("preset");
    expect(resolvePriceTier(view.listPrice.usdCents).key).toBe(TIER_10_20_KEY);

    // 真实月费核算仍按 720 JPY 折算人民币（720 / 150 * 7.2 = 34.56）
    const cost = computeAccountMonthlyCost(view, EXCHANGE);
    expect(cost.grossNative).toBe(720);
    expect(cost.currency).toBe("JPY");
    expect(cost.grossCny).toEqual({ ok: true, amount: 34.56 });
  });

  it("buckets price tiers accurately including 19.99/99.99/199.99 and exact custom amounts", () => {
    expect(resolvePriceTier(1000)).toMatchObject({ key: TIER_10_20_KEY, label: "$10–20" });
    expect(resolvePriceTier(1999)).toMatchObject({ key: TIER_10_20_KEY, label: "$10–20" });
    expect(resolvePriceTier(2000)).toMatchObject({ key: TIER_10_20_KEY, label: "$10–20" });
    expect(resolvePriceTier(9999)).toMatchObject({ key: TIER_100_KEY, label: "$100" });
    expect(resolvePriceTier(10000)).toMatchObject({ key: TIER_100_KEY, label: "$100" });
    expect(resolvePriceTier(19999)).toMatchObject({ key: TIER_200_KEY, label: "$200" });
    expect(resolvePriceTier(20000)).toMatchObject({ key: TIER_200_KEY, label: "$200" });
    expect(resolvePriceTier(499)).toMatchObject({ key: "exact:499", label: "$4.99" });
    expect(resolvePriceTier(800)).toMatchObject({ key: "exact:800", label: "$8" });
    expect(resolvePriceTier(4000)).toMatchObject({ key: "exact:4000", label: "$40" });
    expect(resolvePriceTier(50000)).toMatchObject({ key: "exact:50000", label: "$500" });
    expect(resolvePriceTier(null)).toMatchObject({ key: UNPRICED_TIER_VALUE, label: "未定价" });
  });

  it("sorts expired and 7-day expiring first by date, normal accounts by list price with unpriced always last, and buyout/paused last", () => {
    const subs: Array<{ id: string; platformId: string; plan?: string; status?: string; nextBillingDate: string; billingCycle?: string }> = [
      { id: "paused", platformId: "claude", plan: "Max 20x", status: "paused", nextBillingDate: "2026-08-01" },
      { id: "buyout", platformId: "claude", plan: "Max 20x", billingCycle: "one-time", nextBillingDate: "2025-01-01" },
      { id: "normal_unpriced", platformId: "chatgpt", plan: "Pro", nextBillingDate: "2026-09-01" },
      { id: "normal_zero", platformId: "deepseek", plan: "Free", nextBillingDate: "2026-09-02" },
      { id: "normal_20_late", platformId: "gemini", plan: "Pro", nextBillingDate: "2026-09-20" },
      { id: "normal_20_early", platformId: "claude", plan: "Pro", nextBillingDate: "2026-09-05" },
      { id: "normal_200", platformId: "claude", plan: "Max 20x", nextBillingDate: "2026-09-25" },
      { id: "expiring_200_later", platformId: "claude", plan: "Max 20x", nextBillingDate: "2026-08-26" },
      { id: "expiring_20_sooner", platformId: "claude", plan: "Pro", nextBillingDate: "2026-08-22" },
      { id: "expired_20", platformId: "claude", plan: "Pro", nextBillingDate: "2026-08-10" },
    ];
    const overrides: AiPlanPrice[] = [{ platformId: "deepseek", plan: "free", usdCents: 0 }];
    const views = subs.map((item) =>
      resolveAiAccountView(
        {
          subscriptionId: item.id,
          platformId: item.platformId,
          ...(item.plan !== undefined ? { plan: item.plan } : {}),
        },
        makeSub({
          id: item.id,
          name: item.id,
          status: item.status ?? "active",
          nextBillingDate: item.nextBillingDate,
          billingCycle: item.billingCycle ?? "monthly",
        }),
        PLATFORMS.find((p) => p.id === item.platformId),
        TODAY,
        overrides,
      ),
    );

    // 默认高→低：已过期 > 临期按日期 > 正常($200 > $20早到期 > $20晚到期 > $0 > 未定价) > 买断 > 暂停
    expect(sortAiAccounts(views, "desc").map((v) => v.subscriptionId)).toEqual([
      "expired_20",
      "expiring_20_sooner",
      "expiring_200_later",
      "normal_200",
      "normal_20_early",
      "normal_20_late",
      "normal_zero",
      "normal_unpriced",
      "buyout",
      "paused",
    ]);

    // 切换低→高：已过期和临期不变；正常($0 < $20早到期 < $20晚到期 < $200)，未定价依然双向置后；买断和暂停靠后
    expect(sortAiAccounts(views, "asc").map((v) => v.subscriptionId)).toEqual([
      "expired_20",
      "expiring_20_sooner",
      "expiring_200_later",
      "normal_zero",
      "normal_20_early",
      "normal_20_late",
      "normal_200",
      "normal_unpriced",
      "buyout",
      "paused",
    ]);
  });

  it("builds dynamic platform plan options (deduplicated, unset, privacy-safe) and combines filters accurately", () => {
    const views = [
      resolveAiAccountView(
        { subscriptionId: "g1", platformId: "gemini", plan: "Ultra 20X" },
        makeSub({ id: "g1", name: "G1" }),
        PLATFORMS[2],
        TODAY,
      ),
      resolveAiAccountView(
        { subscriptionId: "g2", platformId: "gemini" },
        makeSub({
          id: "g2",
          name: "G2",
          hints: { email: null, cardName: null, cardLast4: null, platformId: "gemini", plan: "Ultra 20x" },
        }),
        PLATFORMS[2],
        TODAY,
      ),
      resolveAiAccountView(
        { subscriptionId: "g3", platformId: "gemini", plan: "王总私享版" },
        makeSub({ id: "g3", name: "G3" }),
        PLATFORMS[2],
        TODAY,
      ),
      resolveAiAccountView(
        { subscriptionId: "g4", platformId: "gemini" },
        makeSub({ id: "g4", name: "G4" }),
        PLATFORMS[2],
        TODAY,
      ),
    ];

    const normalOptions = buildPlatformPlanFilterOptions(views, false);
    expect(normalOptions.map((o) => [o.value, o.count])).toEqual([
      ["ultra 20x", 2],
      ["王总私享版", 1],
      [UNSET_PLAN_FILTER_VALUE, 1],
    ]);

    // 隐私模式下绝不暴露自定义套餐名
    const privacyOptions = buildPlatformPlanFilterOptions(views, true);
    expect(privacyOptions.some((o) => o.label.includes("王总私享版") || o.value.includes("王总私享版"))).toBe(false);
    expect(privacyOptions.map((o) => [o.value, o.count])).toEqual([
      ["ultra 20x", 2],
      [HIDDEN_CUSTOM_PLAN_FILTER_VALUE, 1],
      [UNSET_PLAN_FILTER_VALUE, 1],
    ]);

    expect(
      filterAiAccounts(views, { view: "gemini", modeFilter: "all", searchQuery: "", planFilter: UNSET_PLAN_FILTER_VALUE }).map((v) => v.subscriptionId),
    ).toEqual(["g4"]);
    expect(
      filterAiAccounts(views, { view: "gemini", modeFilter: "all", searchQuery: "", planFilter: "ultra 20x" }).map((v) => v.subscriptionId),
    ).toEqual(["g1", "g2"]);

    const tierOptions = buildPriceTierFilterOptions(views);
    expect(tierOptions.map((t) => [t.value, t.count])).toEqual([
      [TIER_200_KEY, 2],
      [UNPRICED_TIER_VALUE, 2],
    ]);

    const entries = buildPlanPriceManagerEntries(PLATFORMS, views, [], "gemini");
    expect(entries.map((e) => [e.planKey, e.accountCount, e.effectiveUsdCents])).toEqual([
      ["ultra 20x", 2, 20000],
      ["王总私享版", 1, null],
    ]);
  });

  it("parses USD inputs strictly, builds manual-only planPrices payloads, and handles missing planPrices from GET state", async () => {
    expect(parseUsdToCents("")).toEqual({ ok: true, usdCents: null });
    expect(parseUsdToCents("0")).toEqual({ ok: true, usdCents: 0 });
    expect(parseUsdToCents("$19.99")).toEqual({ ok: true, usdCents: 1999 });
    expect(parseUsdToCents("999999.99")).toEqual({ ok: true, usdCents: 99_999_999 });
    expect(parseUsdToCents("1000000").ok).toBe(false);
    expect(parseUsdToCents("19.999").ok).toBe(false);
    expect(parseUsdToCents("-5").ok).toBe(false);
    expect(formatUsdCents(2000)).toBe("$20");
    expect(formatUsdCents(499)).toBe("$4.99");

    const validIds = new Set(["claude", "chatgpt"]);
    const next = buildNextPlanPrices(
      [
        { platformId: "claude", plan: "Pro", usdCents: 2500 },
        { platformId: "deleted_platform", plan: "Pro", usdCents: 9900 },
      ],
      validIds,
      [
        { platformId: "claude", planKey: "pro", usdCents: null }, // 恢复预设 -> 删除
        { platformId: "chatgpt", planKey: "  Pro  ", usdCents: 19999 },
      ],
    );
    expect(next).toEqual([{ platformId: "chatgpt", plan: "pro", usdCents: 19999 }]);

    // GET 兼容后端缺失 planPrices 字段
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: { revision: 2, platforms: PLATFORMS, links: [], subscriptions: [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const state = await fetchAiCenterState();
      expect(state.planPrices).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("disambiguates plans named All, __unset__, __hidden_custom__, and prefix-prefixed names without altering real planKey or privacy mode", () => {
    // 编码与解码可逆且保留普通值
    expect(encodePlanFilterValue("pro")).toBe("pro");
    expect(encodePlanFilterValue("ultra 20x")).toBe("ultra 20x");
    expect(encodePlanFilterValue("all")).toBe(`${PLAN_FILTER_ESCAPE_PREFIX}all`);
    expect(encodePlanFilterValue(UNSET_PLAN_FILTER_VALUE)).toBe(
      `${PLAN_FILTER_ESCAPE_PREFIX}${UNSET_PLAN_FILTER_VALUE}`,
    );
    expect(encodePlanFilterValue(HIDDEN_CUSTOM_PLAN_FILTER_VALUE)).toBe(
      `${PLAN_FILTER_ESCAPE_PREFIX}${HIDDEN_CUSTOM_PLAN_FILTER_VALUE}`,
    );
    expect(encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}all`)).toBe(
      `${PLAN_FILTER_ESCAPE_PREFIX}${PLAN_FILTER_ESCAPE_PREFIX}all`,
    );
    expect(encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}pro`)).toBe(
      `${PLAN_FILTER_ESCAPE_PREFIX}${PLAN_FILTER_ESCAPE_PREFIX}pro`,
    );
    expect(encodePlanFilterValue(PLAN_FILTER_ESCAPE_PREFIX)).toBe(
      `${PLAN_FILTER_ESCAPE_PREFIX}${PLAN_FILTER_ESCAPE_PREFIX}`,
    );

    for (const key of [
      "pro",
      "ultra 20x",
      "all",
      UNSET_PLAN_FILTER_VALUE,
      HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
      PLAN_FILTER_ESCAPE_PREFIX,
      `${PLAN_FILTER_ESCAPE_PREFIX}all`,
      `${PLAN_FILTER_ESCAPE_PREFIX}pro`,
      `${PLAN_FILTER_ESCAPE_PREFIX}${PLAN_FILTER_ESCAPE_PREFIX}all`,
    ]) {
      expect(decodePlanFilterValue(encodePlanFilterValue(key))).toBe(key);
    }
    expect(decodePlanFilterValue("")).toBeNull();
    expect(decodePlanFilterValue("all")).toBeNull();
    expect(decodePlanFilterValue(UNSET_PLAN_FILTER_VALUE)).toBeNull();
    expect(decodePlanFilterValue(HIDDEN_CUSTOM_PLAN_FILTER_VALUE)).toBeNull();
    expect(decodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}pro`)).toBeNull();
    expect(decodePlanFilterValue(PLAN_FILTER_ESCAPE_PREFIX)).toBeNull();

    const overrides: AiPlanPrice[] = [
      { platformId: "gemini", plan: "all", usdCents: 1500 },
      { platformId: "gemini", plan: "__unset__", usdCents: 3000 },
      { platformId: "gemini", plan: `${PLAN_FILTER_ESCAPE_PREFIX}pro`, usdCents: 4500 },
    ];

    const views = [
      resolveAiAccountView(
        { subscriptionId: "g_pro", platformId: "gemini", plan: "Pro" },
        makeSub({ id: "g_pro", name: "G Pro" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        { subscriptionId: "g_all_1", platformId: "gemini", plan: "All" },
        makeSub({ id: "g_all_1", name: "G All 1" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        { subscriptionId: "g_all_2", platformId: "gemini", plan: "all" },
        makeSub({ id: "g_all_2", name: "G All 2" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        { subscriptionId: "g_unset_name", platformId: "gemini", plan: "__unset__" },
        makeSub({ id: "g_unset_name", name: "G Unset Name" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        { subscriptionId: "g_hidden_name", platformId: "gemini", plan: "__hidden_custom__" },
        makeSub({ id: "g_hidden_name", name: "G Hidden Name" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        {
          subscriptionId: "g_prefix_all",
          platformId: "gemini",
          plan: `${PLAN_FILTER_ESCAPE_PREFIX}all`,
        },
        makeSub({ id: "g_prefix_all", name: "G Prefix All" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        {
          subscriptionId: "g_prefix_pro",
          platformId: "gemini",
          plan: `${PLAN_FILTER_ESCAPE_PREFIX}Pro`,
        },
        makeSub({ id: "g_prefix_pro", name: "G Prefix Pro" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
      resolveAiAccountView(
        { subscriptionId: "g_empty", platformId: "gemini" },
        makeSub({ id: "g_empty", name: "G Empty" }),
        PLATFORMS[2],
        TODAY,
        overrides,
      ),
    ];

    const options = buildPlatformPlanFilterOptions(views, false);
    const values = options.map((o) => o.value);
    expect(new Set(values).size).toBe(values.length);
    expect(values).not.toContain("all");
    expect(options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "pro", label: "Pro", count: 1, usdCents: 2000 }),
        expect.objectContaining({
          value: encodePlanFilterValue("all"),
          label: "All",
          count: 2,
          usdCents: 1500,
        }),
        expect.objectContaining({
          value: encodePlanFilterValue(UNSET_PLAN_FILTER_VALUE),
          label: "__unset__",
          count: 1,
          usdCents: 3000,
        }),
        expect.objectContaining({
          value: encodePlanFilterValue(HIDDEN_CUSTOM_PLAN_FILTER_VALUE),
          label: "__hidden_custom__",
          count: 1,
          usdCents: null,
        }),
        expect.objectContaining({
          value: encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}all`),
          label: `${PLAN_FILTER_ESCAPE_PREFIX}all`,
          count: 1,
          usdCents: null,
        }),
        expect.objectContaining({
          value: encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}pro`),
          label: `${PLAN_FILTER_ESCAPE_PREFIX}Pro`,
          count: 1,
          usdCents: 4500,
        }),
        expect.objectContaining({
          value: UNSET_PLAN_FILTER_VALUE,
          label: "未设置",
          count: 1,
          isUnset: true,
        }),
      ]),
    );

    const filterIds = (planFilter: string) =>
      filterAiAccounts(views, {
        view: "gemini",
        modeFilter: "all",
        searchQuery: "",
        planFilter,
      }).map((v) => v.subscriptionId);

    expect(filterIds("all")).toHaveLength(8);
    expect(filterIds("pro")).toEqual(["g_pro"]);
    expect(filterIds(encodePlanFilterValue("all"))).toEqual(["g_all_1", "g_all_2"]);
    expect(filterIds(encodePlanFilterValue(UNSET_PLAN_FILTER_VALUE))).toEqual(["g_unset_name"]);
    expect(filterIds(encodePlanFilterValue(HIDDEN_CUSTOM_PLAN_FILTER_VALUE))).toEqual([
      "g_hidden_name",
    ]);
    expect(filterIds(encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}all`))).toEqual([
      "g_prefix_all",
    ]);
    expect(filterIds(encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}pro`))).toEqual([
      "g_prefix_pro",
    ]);
    expect(filterIds(UNSET_PLAN_FILTER_VALUE)).toEqual(["g_empty"]);
    expect(filterIds(HIDDEN_CUSTOM_PLAN_FILTER_VALUE)).toEqual([
      "g_all_1",
      "g_all_2",
      "g_unset_name",
      "g_hidden_name",
      "g_prefix_all",
      "g_prefix_pro",
    ]);
    // 非规范前缀值不误命中任何套餐
    expect(filterIds(`${PLAN_FILTER_ESCAPE_PREFIX}pro`)).toEqual([]);

    // 隐私模式仍折叠所有冲突/前缀自定义套餐且不泄露名称
    const privacyOptions = buildPlatformPlanFilterOptions(views, true);
    expect(privacyOptions.map((o) => [o.value, o.count])).toEqual([
      ["pro", 1],
      [HIDDEN_CUSTOM_PLAN_FILTER_VALUE, 6],
      [UNSET_PLAN_FILTER_VALUE, 1],
    ]);

    // 价格共享仍使用真实 planKey，不受筛选编码影响
    const entries = buildPlanPriceManagerEntries(PLATFORMS, views, overrides, "gemini");
    expect(entries.map((e) => [e.planKey, e.accountCount, e.effectiveUsdCents])).toEqual(
      expect.arrayContaining([
        ["all", 2, 1500],
        ["__unset__", 1, 3000],
        ["__hidden_custom__", 1, null],
        [`${PLAN_FILTER_ESCAPE_PREFIX}all`, 1, null],
        [`${PLAN_FILTER_ESCAPE_PREFIX}pro`, 1, 4500],
      ]),
    );
  });
});
