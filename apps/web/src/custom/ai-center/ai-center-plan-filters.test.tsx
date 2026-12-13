import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiCenterApiError,
  type AiCenterState,
  type AiPlatform,
  type AiSourceSubscription,
  type SaveAiCenterStateInput,
} from "./api";
import AiCenterPage from "./ai-center-page";
import {
  encodePlanFilterValue,
  HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
  PLAN_FILTER_ESCAPE_PREFIX,
  TIER_10_20_KEY,
  TIER_200_KEY,
  UNPRICED_TIER_VALUE,
  UNSET_PLAN_FILTER_VALUE,
} from "./ai-center-model";

const apiMocks = vi.hoisted(() => ({
  fetchAiCenterState: vi.fn<() => Promise<AiCenterState>>(),
  saveAiCenterState: vi.fn<(input: SaveAiCenterStateInput) => Promise<{ revision: number }>>(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/components/header", () => ({ Header: () => <div data-testid="header" /> }));
vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => ({ data: { timezone: "Asia/Shanghai" } }),
}));
vi.mock("@/hooks/use-zoned-today", () => ({
  useZonedToday: () => "2026-08-20",
}));
vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    rates: { USD: 1, CNY: 7.2, JPY: 150 },
    convert: (amount: number, from: string, to: string) => {
      if (from === to) return amount;
      const map: Record<string, number> = { USD: 1, CNY: 7.2, JPY: 150 };
      return (amount / (map[from] ?? 1)) * (map[to] ?? 1);
    },
    error: null,
  }),
}));
vi.mock("@/services/product-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/product-session")>()),
  getProductCurrentUserId: () => "user-plan-filters",
  subscribeProductSession: () => () => undefined,
}));
vi.mock("@/components/ui/sonner", () => ({ toast: toastMocks }));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchAiCenterState: apiMocks.fetchAiCenterState,
  saveAiCenterState: apiMocks.saveAiCenterState,
}));

const PLATFORMS: AiPlatform[] = [
  { id: "gemini", name: "Gemini", pinned: false },
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "opencode", name: "OpenCode", pinned: false },
];

function makeSub(overrides: Partial<AiSourceSubscription> = {}): AiSourceSubscription {
  return {
    id: "sub_base",
    name: "Base Account",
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
      email: "base@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: null,
      plan: null,
    },
    ...overrides,
  };
}

function makePlanFilterState(): AiCenterState {
  const geminiProJpy = makeSub({
    id: "sub_gemini_jpy",
    name: "Gemini 日区 Pro",
    price: 720,
    currency: "JPY", // 720 / 150 * 7.2 = ¥34.56，但标价归 $20 档（$10–20）
    nextBillingDate: "2026-09-10",
    hints: {
      email: "jp-pro@example.invalid",
      cardName: "招行全币卡",
      cardLast4: "4242",
      platformId: "gemini",
      plan: "Pro",
    },
  });

  const geminiUltra1 = makeSub({
    id: "sub_gemini_ultra_1",
    name: "Gemini Ultra 主力",
    price: 200,
    currency: "USD",
    nextBillingDate: "2026-09-20",
    hints: {
      email: "ultra1@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: "gemini",
      plan: "Ultra 20X",
    },
  });

  const geminiUltra2 = makeSub({
    id: "sub_gemini_ultra_2",
    name: "Gemini Ultra 备用",
    price: 180,
    currency: "USD",
    nextBillingDate: "2026-09-12",
    hints: {
      email: "ultra2@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: "gemini",
      plan: "ultra 20x", // 大小写去重合并
    },
  });

  const geminiUnset = makeSub({
    id: "sub_gemini_unset",
    name: "Gemini 未填套餐",
    price: 10,
    currency: "USD",
    nextBillingDate: "2026-09-01",
    hints: {
      email: "unset@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: "gemini",
      plan: null,
    },
  });

  const claudeExpiring = makeSub({
    id: "sub_claude_expiring",
    name: "Claude Pro 临期",
    price: 20,
    currency: "USD",
    nextBillingDate: "2026-08-23", // 3 天后临期，标价虽为 $20 但排在 $200 正常号前
    hints: {
      email: "claude-exp@example.invalid",
      cardName: "招行全币卡",
      cardLast4: "4242",
      platformId: "claude",
      plan: "Pro",
    },
  });

  const chatgptBarePro = makeSub({
    id: "sub_gpt_bare_pro",
    name: "ChatGPT 裸Pro",
    price: 200,
    currency: "USD",
    nextBillingDate: "2026-09-05",
    hints: {
      email: "gpt-pro@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: "chatgpt",
      plan: "Pro", // 裸 ChatGPT Pro -> 未定价
    },
  });

  const opencodeGoPlus = makeSub({
    id: "sub_opencode_go_plus",
    name: "OpenCode Go Plus 号",
    price: 40,
    currency: "USD",
    nextBillingDate: "2026-09-18",
    hints: {
      email: "oc@example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: "opencode",
      plan: "Go Plus", // $40 独立档
    },
  });

  return {
    revision: 6,
    platforms: PLATFORMS,
    planPrices: [],
    links: [
      { subscriptionId: geminiProJpy.id, platformId: "gemini", alias: "Gemini 日区 Pro" },
      { subscriptionId: geminiUltra1.id, platformId: "gemini", alias: "Gemini Ultra 主力", plan: "Ultra 20X" },
      { subscriptionId: geminiUltra2.id, platformId: "gemini", alias: "Gemini Ultra 备用" },
      { subscriptionId: geminiUnset.id, platformId: "gemini", alias: "Gemini 未填套餐" },
      { subscriptionId: claudeExpiring.id, platformId: "claude", alias: "Claude Pro 临期" },
      { subscriptionId: chatgptBarePro.id, platformId: "chatgpt", alias: "ChatGPT 裸Pro" },
      { subscriptionId: opencodeGoPlus.id, platformId: "opencode", alias: "OpenCode Go Plus 号" },
    ],
    subscriptions: [
      geminiProJpy,
      geminiUltra1,
      geminiUltra2,
      geminiUnset,
      claudeExpiring,
      chatgptBarePro,
      opencodeGoPlus,
    ],
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={["/ai-center"]}>
      <QueryClientProvider client={queryClient}>
        <AiCenterPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function getRenderedAccountTitles(): string[] {
  const list = screen.getByLabelText("AI 账号列表");
  return within(list)
    .getAllByRole("article")
    .map((article) => article.textContent ?? "");
}

describe("AiCenterPage scoped search, plan/price-tier filters, sorting, and plan price dialog", () => {
  beforeEach(() => {
    localStorage.clear();
    apiMocks.fetchAiCenterState.mockReset();
    apiMocks.saveAiCenterState.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  it("scopes manual search to current platform, switches to all view on card reverse-lookup, and clears filters on view switch", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makePlanFilterState());
    renderPage();

    await screen.findByText("Gemini 日区 Pro");

    // 切到 Gemini 平台，搜索 4242 只能搜到 Gemini 自己的账号，不会串台到 Claude
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Gemini/ }));

    const searchInput = screen.getByLabelText("搜索 AI 账号") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "4242" } });
    expect(screen.getByText(/在「Gemini」内搜索/)).toBeInTheDocument();
    expect(screen.getByText(/命中 1 个账号/)).toBeInTheDocument();
    expect(screen.getByText("Gemini 日区 Pro")).toBeInTheDocument();
    expect(screen.queryByText("Claude Pro 临期")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /切换全平台搜索/ })).not.toBeInTheDocument();

    // 在 Gemini 下再叠加套餐筛选与自用筛选，然后点击卡信息反查：显式切回「全部账号」并清除限制，命中两条
    const planSelect = screen.getByLabelText("按套餐筛选") as HTMLSelectElement;
    fireEvent.change(planSelect, { target: { value: "pro" } });
    fireEvent.click(screen.getByRole("button", { name: "自用" }));

    fireEvent.click(screen.getByRole("button", { name: /按卡信息反查 招行全币卡 · 4242/ }));
    expect(within(sidebar).getByRole("button", { name: /全部账号/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Gemini 日区 Pro")).toBeInTheDocument();
    expect(screen.getByText("Claude Pro 临期")).toBeInTheDocument();
    expect(screen.getByLabelText("按标价档筛选")).toHaveValue("all");

    // 切到 Claude 栏目时清空搜索和所有筛选
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Claude/ }));
    expect(searchInput.value).toBe("");
    expect(screen.getByLabelText("按套餐筛选")).toHaveValue("all");
    expect(screen.getByText("Claude Pro 临期")).toBeInTheDocument();
  });

  it("filters dynamically by platform plans (including unset) and all-accounts price tiers (including Gemini 720 JPY -> $10–20) and toggles sort direction", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makePlanFilterState());
    renderPage();

    await screen.findByText("Gemini 日区 Pro");

    // 验证默认排序：7天临期（Claude Pro 临期）第一 > 正常按标价高→低（$200 两个按到期日 > $40 > $20 > 未定价两个）
    const descOrder = getRenderedAccountTitles();
    expect(descOrder[0]).toContain("Claude Pro 临期");
    expect(descOrder[1]).toContain("Gemini Ultra 备用"); // $200, 09-12
    expect(descOrder[2]).toContain("Gemini Ultra 主力"); // $200, 09-20
    expect(descOrder[3]).toContain("OpenCode Go Plus 号"); // $40
    expect(descOrder[4]).toContain("Gemini 日区 Pro"); // $20
    expect(descOrder[5]).toContain("Gemini 未填套餐"); // 未定价, 09-01
    expect(descOrder[6]).toContain("ChatGPT 裸Pro"); // 未定价, 09-05

    // 切换标价低→高：临期仍第一，正常账号按 $20 -> $40 -> $200，未定价依然双向置后！
    fireEvent.click(screen.getByRole("button", { name: "切换套餐标价排序" }));
    expect(screen.getByRole("button", { name: "切换套餐标价排序" })).toHaveTextContent("标价低→高");
    const ascOrder = getRenderedAccountTitles();
    expect(ascOrder[0]).toContain("Claude Pro 临期");
    expect(ascOrder[1]).toContain("Gemini 日区 Pro");
    expect(ascOrder[2]).toContain("OpenCode Go Plus 号");
    expect(ascOrder[3]).toContain("Gemini Ultra 备用");
    expect(ascOrder[4]).toContain("Gemini Ultra 主力");
    expect(ascOrder[5]).toContain("Gemini 未填套餐");
    expect(ascOrder[6]).toContain("ChatGPT 裸Pro");

    // 全部账号按标价档筛选：$10–20 命中 Gemini 日区 Pro（720 JPY）与 Claude Pro 临期
    const tierSelect = screen.getByLabelText("按标价档筛选") as HTMLSelectElement;
    fireEvent.change(tierSelect, { target: { value: TIER_10_20_KEY } });
    expect(screen.getByText("Gemini 日区 Pro")).toBeInTheDocument();
    expect(screen.getByText("Claude Pro 临期")).toBeInTheDocument();
    expect(screen.queryByText("OpenCode Go Plus 号")).not.toBeInTheDocument();
    // 筛选后月费仍按真实金额核算：720 JPY (¥34.56) + 20 USD (¥144.00) = ¥178.56（月费与个人承担各一处）
    expect(screen.getAllByText("¥178.56")).toHaveLength(2);

    // 筛选 $40 独立档与未定价档
    fireEvent.change(tierSelect, { target: { value: "exact:4000" } });
    expect(screen.getByText("OpenCode Go Plus 号")).toBeInTheDocument();
    expect(screen.queryByText("Gemini 日区 Pro")).not.toBeInTheDocument();

    fireEvent.change(tierSelect, { target: { value: UNPRICED_TIER_VALUE } });
    expect(screen.getByText("ChatGPT 裸Pro")).toBeInTheDocument();
    expect(screen.getByText("Gemini 未填套餐")).toBeInTheDocument();

    // 切到 Gemini 平台视图，验证去重后的实际套餐名和「未设置」精确筛选
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Gemini/ }));
    const planSelect = screen.getByLabelText("按套餐筛选") as HTMLSelectElement;
    const optionTexts = Array.from(planSelect.options).map((o) => o.textContent ?? "");
    expect(optionTexts.some((t) => t.includes("Ultra 20X") && t.includes("（2）"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("Pro") && t.includes("标价 $20"))).toBe(true);
    expect(optionTexts.some((t) => t === "未设置（1）")).toBe(true);

    fireEvent.change(planSelect, { target: { value: UNSET_PLAN_FILTER_VALUE } });
    expect(screen.getByText("Gemini 未填套餐")).toBeInTheDocument();
    expect(screen.queryByText("Gemini Ultra 主力")).not.toBeInTheDocument();
  });

  it("manages shared plan list prices with 409 conflict protection, preset restore, and stale filter auto-recovery", async () => {
    const state = makePlanFilterState();
    apiMocks.fetchAiCenterState.mockResolvedValue(state);
    apiMocks.saveAiCenterState.mockRejectedValueOnce(new AiCenterApiError("标价版本冲突", 409));

    renderPage();
    await screen.findByText("Gemini Ultra 主力");

    // 先按 $200 档筛选（命中 Gemini Ultra 两条）
    const tierSelect = screen.getByLabelText("按标价档筛选") as HTMLSelectElement;
    fireEvent.change(tierSelect, { target: { value: TIER_200_KEY } });
    expect(screen.getByText("Gemini Ultra 主力")).toBeInTheDocument();
    expect(screen.getByText("Gemini Ultra 备用")).toBeInTheDocument();

    // 打开「套餐标价」弹窗，修改 Gemini Ultra 20X 为 $250，首次触发 409 冲突并保留草稿
    fireEvent.click(screen.getByRole("button", { name: "套餐标价" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/同平台同套餐共用/)).toBeInTheDocument();
    expect(within(dialog).getByText("影响 2 个账号")).toBeInTheDocument();

    const ultraInput = within(dialog).getByLabelText("Gemini Ultra 20X 美元标价") as HTMLInputElement;
    fireEvent.change(ultraInput, { target: { value: "250" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存标价" }));

    expect(await within(dialog).findByText(/标价版本冲突/)).toBeInTheDocument();
    // 409 冲突后草稿保留
    expect(ultraInput.value).toBe("250");

    // 显式点击「加载最新数据」刷新到 revision 9，再提交修改成功
    const latestState: AiCenterState = { ...state, revision: 9 };
    apiMocks.fetchAiCenterState.mockResolvedValueOnce(latestState);
    fireEvent.click(within(dialog).getByRole("button", { name: "加载最新数据" }));
    await waitFor(() => {
      expect(within(dialog).queryByText(/标价版本冲突/)).not.toBeInTheDocument();
    });
    expect(ultraInput.value).toBe("200");

    fireEvent.change(ultraInput, { target: { value: "250" } });
    const updatedAfterSave: AiCenterState = {
      ...latestState,
      revision: 10,
      planPrices: [{ platformId: "gemini", plan: "ultra 20x", usdCents: 25000 }],
    };
    apiMocks.saveAiCenterState.mockResolvedValueOnce({ revision: 10 });
    apiMocks.fetchAiCenterState.mockResolvedValue(updatedAfterSave);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存标价" }));

    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(2);
    });
    expect(apiMocks.saveAiCenterState.mock.calls[1]?.[0]).toMatchObject({
      revision: 9,
      planPrices: [{ platformId: "gemini", plan: "ultra 20x", usdCents: 25000 }],
    });

    // 原先选中的 $200 档已无账号，筛选自动回落为 all，不会卡死在空列表，且两条账号都更新为 标价 $250
    await waitFor(() => {
      expect(screen.getByLabelText("按标价档筛选")).toHaveValue("all");
    });
    expect(screen.getAllByText("标价 $250")).toHaveLength(2);

    // 再次打开弹窗，点击「恢复预设」，应提交空数组 planPrices: []
    fireEvent.click(screen.getByRole("button", { name: "套餐标价" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "恢复预设 Gemini Ultra 20X" }));
    apiMocks.saveAiCenterState.mockResolvedValueOnce({ revision: 11 });
    apiMocks.fetchAiCenterState.mockResolvedValue({ ...latestState, revision: 11, planPrices: [] });
    fireEvent.click(within(dialog2).getByRole("button", { name: "保存标价" }));

    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(3);
    });
    expect(apiMocks.saveAiCenterState.mock.calls[2]?.[0]?.planPrices).toEqual([]);
  });

  it("hides custom plan names in platform filter and plan price dialog in privacy mode and guards unsaved edit drafts", async () => {
    const base = makePlanFilterState();
    const stateWithCustomPlan: AiCenterState = {
      ...base,
      links: base.links.map((link) =>
        link.subscriptionId === "sub_gemini_unset"
          ? { ...link, plan: "王总机密私享版" }
          : link,
      ),
    };
    apiMocks.fetchAiCenterState.mockResolvedValue(stateWithCustomPlan);
    renderPage();

    await screen.findByText("Gemini 日区 Pro");

    // 进入 Gemini 平台，先选中自定义套餐筛选，再开启隐私模式：筛选清零且下拉框不泄露自定义套餐名
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Gemini/ }));
    const planSelect = screen.getByLabelText("按套餐筛选") as HTMLSelectElement;
    fireEvent.change(planSelect, { target: { value: "王总机密私享版" } });
    expect(planSelect.value).toBe("王总机密私享版");

    fireEvent.click(screen.getByRole("button", { name: "隐私隐藏" }));
    expect(planSelect.value).toBe("all");
    expect(screen.getByRole("main").textContent).not.toContain("王总机密私享版");

    // 隐私模式下打开「套餐标价」弹窗：不暴露自定义套餐名且禁止编辑隐藏套餐行
    fireEvent.click(screen.getByRole("button", { name: "套餐标价" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).not.toContain("王总机密私享版");
    expect(within(dialog).getByText("套餐已隐藏")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Gemini 隐藏套餐 #3 美元标价")).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    // 退出隐私模式，编辑某账号产生未保存草稿，点击「套餐标价」触发草稿守卫条
    fireEvent.click(screen.getByRole("button", { name: "显示明文" }));
    fireEvent.click(screen.getByText("Gemini 日区 Pro"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑账号明细" }));
    fireEvent.change(screen.getByLabelText("账号别名（可选）"), {
      target: { value: "未保存修改" },
    });

    fireEvent.click(screen.getByRole("button", { name: "套餐标价" }));
    expect(screen.getByRole("alert")).toHaveTextContent("当前账号有未保存的编辑草稿");
  });

  it("accurately filters plans named All, __unset__, __hidden_custom__, and escaped-prefix names while keeping a single compact mobile toolbar button", async () => {
    const subs = [
      makeSub({ id: "sub_c_pro", name: "常规 Pro 号", nextBillingDate: "2026-09-20" }),
      makeSub({ id: "sub_c_all", name: "套餐名为 All 的号", nextBillingDate: "2026-09-19" }),
      makeSub({ id: "sub_c_unset_name", name: "套餐名为 __unset__ 的号", nextBillingDate: "2026-09-18" }),
      makeSub({
        id: "sub_c_hidden_name",
        name: "套餐名为 __hidden_custom__ 的号",
        nextBillingDate: "2026-09-17",
      }),
      makeSub({
        id: "sub_c_prefix_all",
        name: "套餐名为前缀 All 的号",
        nextBillingDate: "2026-09-16",
      }),
      makeSub({
        id: "sub_c_prefix_pro",
        name: "套餐名为前缀 Pro 的号",
        nextBillingDate: "2026-09-15",
      }),
      makeSub({ id: "sub_c_empty", name: "真正未填套餐的号", nextBillingDate: "2026-09-14" }),
    ];

    apiMocks.fetchAiCenterState.mockResolvedValue({
      revision: 12,
      platforms: PLATFORMS,
      planPrices: [],
      links: [
        { subscriptionId: "sub_c_pro", platformId: "gemini", alias: "常规 Pro 号", plan: "Pro" },
        { subscriptionId: "sub_c_all", platformId: "gemini", alias: "套餐名为 All 的号", plan: "All" },
        {
          subscriptionId: "sub_c_unset_name",
          platformId: "gemini",
          alias: "套餐名为 __unset__ 的号",
          plan: "__unset__",
        },
        {
          subscriptionId: "sub_c_hidden_name",
          platformId: "gemini",
          alias: "套餐名为 __hidden_custom__ 的号",
          plan: "__hidden_custom__",
        },
        {
          subscriptionId: "sub_c_prefix_all",
          platformId: "gemini",
          alias: "套餐名为前缀 All 的号",
          plan: `${PLAN_FILTER_ESCAPE_PREFIX}all`,
        },
        {
          subscriptionId: "sub_c_prefix_pro",
          platformId: "gemini",
          alias: "套餐名为前缀 Pro 的号",
          plan: `${PLAN_FILTER_ESCAPE_PREFIX}Pro`,
        },
        { subscriptionId: "sub_c_empty", platformId: "gemini", alias: "真正未填套餐的号" },
      ],
      subscriptions: subs,
    });

    renderPage();
    await screen.findByText("常规 Pro 号");

    // 工具栏中「套餐标价」仅存在单个按钮，且移动端网格与自用/拼车同行、下行为下拉框与排序
    const priceButtons = screen.getAllByRole("button", { name: "套餐标价" });
    expect(priceButtons).toHaveLength(1);
    const modeGroup = screen.getByRole("group", { name: "自用或拼车筛选" });
    const sortButton = screen.getByRole("button", { name: "切换套餐标价排序" });
    expect(modeGroup.className).toContain("row-start-2");
    expect(priceButtons[0]?.className).toContain("row-start-2");
    expect(sortButton.className).toContain("row-start-3");

    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Gemini/ }));

    const planSelect = screen.getByLabelText("按套餐筛选") as HTMLSelectElement;
    const optionValues = Array.from(planSelect.options).map((o) => o.value);
    expect(new Set(optionValues).size).toBe(optionValues.length);

    const expectOnlyVisible = (expectedTitle: string) => {
      const rendered = getRenderedAccountTitles();
      expect(rendered).toHaveLength(1);
      expect(rendered[0]).toContain(expectedTitle);
    };

    // 分别精确命中 All / __unset__ / __hidden_custom__ / 前缀开头套餐 / 普通 Pro / 真正未设置
    fireEvent.change(planSelect, { target: { value: encodePlanFilterValue("all") } });
    expectOnlyVisible("套餐名为 All 的号");

    fireEvent.change(planSelect, {
      target: { value: encodePlanFilterValue(UNSET_PLAN_FILTER_VALUE) },
    });
    expectOnlyVisible("套餐名为 __unset__ 的号");

    fireEvent.change(planSelect, {
      target: { value: encodePlanFilterValue(HIDDEN_CUSTOM_PLAN_FILTER_VALUE) },
    });
    expectOnlyVisible("套餐名为 __hidden_custom__ 的号");

    fireEvent.change(planSelect, {
      target: { value: encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}all`) },
    });
    expectOnlyVisible("套餐名为前缀 All 的号");

    fireEvent.change(planSelect, {
      target: { value: encodePlanFilterValue(`${PLAN_FILTER_ESCAPE_PREFIX}pro`) },
    });
    expectOnlyVisible("套餐名为前缀 Pro 的号");

    fireEvent.change(planSelect, { target: { value: "pro" } });
    expectOnlyVisible("常规 Pro 号");

    fireEvent.change(planSelect, { target: { value: UNSET_PLAN_FILTER_VALUE } });
    expectOnlyVisible("真正未填套餐的号");

    fireEvent.change(planSelect, { target: { value: "all" } });
    expect(getRenderedAccountTitles()).toHaveLength(7);
  });
});
