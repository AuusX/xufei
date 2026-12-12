import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiCenterState, AiPlatform, AiSourceSubscription, SaveAiCenterStateInput } from "./api";
import AiCenterPage from "./ai-center-page";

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
  useZonedToday: () => "2026-12-12",
}));
vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    rates: { USD: 1, CNY: 7.2 },
    convert: (amount: number, from: string, to: string) => {
      if (from === to) return amount;
      const map: Record<string, number> = { USD: 1, CNY: 7.2 };
      return (amount / (map[from] ?? 1)) * (map[to] ?? 1);
    },
    error: null,
  }),
}));
vi.mock("@/services/product-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/product-session")>()),
  getProductCurrentUserId: () => "user-privacy-ux",
  subscribeProductSession: () => () => undefined,
}));
vi.mock("@/components/ui/sonner", () => ({ toast: toastMocks }));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchAiCenterState: apiMocks.fetchAiCenterState,
  saveAiCenterState: apiMocks.saveAiCenterState,
}));

const PLATFORMS: AiPlatform[] = [
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "gemini", name: "Gemini", pinned: false },
];

function makeSub(overrides: Partial<AiSourceSubscription> = {}): AiSourceSubscription {
  return {
    id: "sub_1",
    name: "Claude Pro lab115@example.invalid",
    logo: null,
    price: 100,
    currency: "CNY",
    status: "active",
    nextBillingDate: "2026-12-20",
    updatedAt: "2026-12-10T00:00:00.000Z",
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
    paymentMethod: "招商银行信用卡 尾号 8821",
    website: "https://claude.ai",
    hints: {
      email: "lab115@example.invalid",
      cardName: "招商银行信用卡",
      cardLast4: "8821",
      platformId: "claude",
      plan: "Pro",
    },
    ...overrides,
  };
}

function makeRichUxState(): AiCenterState {
  const claudeSolo = makeSub({
    id: "sub_claude_solo",
    name: "Claude Pro lab115@example.invalid",
    price: 100,
    currency: "CNY",
    nextBillingDate: "2026-12-07", // 已过期
    paymentMethod: "招商银行信用卡 尾号 8821",
    hints: {
      email: "lab115@example.invalid",
      cardName: "招商银行信用卡",
      cardLast4: "8821",
      platformId: "claude",
      plan: "Pro",
    },
  });

  const gptCarpool = makeSub({
    id: "sub_gpt_carpool",
    name: "ChatGPT Team 原始私密名",
    price: 120,
    currency: "CNY",
    nextBillingDate: "2026-12-25",
    account: "团队主号A",
    cardLast4: "8821",
    enabled: true,
    splitMode: "custom",
    paymentMethod: "招商银行信用卡 尾号 8821",
    website: "https://chatgpt.com",
    plans: [{ id: "p_team", name: "赵六私密拼车团" }],
    members: [
      {
        id: "m1",
        name: "赵六",
        amount: 40,
        monthlyAmountCny: 40,
        amountCny: 40,
        joinDate: "2026-11-01",
        expiryDate: "2026-12-30",
        status: "active",
        billingCycle: "monthly",
        customDays: null,
        autoCalcExpiry: false,
        effectiveExpiry: "2026-12-30",
        reminderDays: 5,
        wechat: null,
        email: null,
        collectible: true,
      },
    ],
    hints: {
      email: "carpool@example.invalid",
      cardName: "汇丰银行",
      cardLast4: "0000",
      platformId: "chatgpt",
      plan: "Team",
    },
  });

  const unlinkedMixed = makeSub({
    id: "sub_unlinked_mixed",
    name: "Gemini Pro old.gemini@example.invalid",
    price: 80,
    currency: "CNY",
    account: "备用代号",
    cardLast4: "0852",
    hints: {
      email: "old.gemini@example.invalid",
      cardName: "汇丰银行",
      cardLast4: "1111",
      platformId: "gemini",
      plan: "Pro",
    },
  });

  return {
    revision: 5,
    platforms: PLATFORMS,
    links: [
      { subscriptionId: claudeSolo.id, platformId: "claude" },
      {
        subscriptionId: gptCarpool.id,
        platformId: "chatgpt",
        alias: "张三的主力号",
        plan: "李四专属版",
        loginMethod: "Google (secret.login@example.invalid)",
        usage: "王五共享用途备注",
      },
    ],
    subscriptions: [claudeSolo, gptCarpool, unlinkedMixed],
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

describe("AiCenterPage privacy enforcement, mobile/layout UX, filter reset, and draft protection", () => {
  beforeEach(() => {
    localStorage.clear();
    apiMocks.fetchAiCenterState.mockReset();
    apiMocks.saveAiCenterState.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  it("clears search query & result banner on privacy toggle and hides all sensitive fields, attributes, copy, and plaintext links", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichUxState());
    renderPage();

    await screen.findByText("张三的主力号");

    // 真实复现：先搜索 carpool@example.invalid，再展开详情，再开启隐私隐藏
    const searchInput = screen.getByLabelText("搜索 AI 账号") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "carpool@example.invalid" } });
    expect(searchInput.value).toBe("carpool@example.invalid");
    expect(screen.getByText(/命中 1 个账号/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("张三的主力号"));
    expect(await screen.findByText("赵六")).toBeInTheDocument();
    expect(screen.getByText("Google (secret.login@example.invalid)")).toBeInTheDocument();
    expect(screen.getByText(/招商银行信用卡 尾号 8821/)).toBeInTheDocument();

    // 开启隐私隐藏
    fireEvent.click(screen.getByRole("button", { name: "隐私隐藏" }));

    // 搜索框必须清空且禁用，结果摘要不再显示明文搜词
    expect(searchInput.value).toBe("");
    expect(searchInput).toBeDisabled();
    expect(screen.queryByText(/命中 1 个账号/)).not.toBeInTheDocument();

    const main = screen.getByRole("main");
    const mainText = main.textContent ?? "";
    const forbiddenSecrets = [
      "carpool@example.invalid",
      "lab115@example.invalid",
      "张三的主力号",
      "李四专属版",
      "secret.login@example.invalid",
      "王五共享用途备注",
      "招商银行信用卡",
      "8821",
      "汇丰银行",
      "赵六私密拼车团",
      "赵六",
      "ChatGPT Team 原始私密名",
    ];
    for (const secret of forbiddenSecrets) {
      expect(mainText).not.toContain(secret);
    }

    // 核对 title / aria-label / href 属性不泄露敏感值且不提供跳转明文的链接
    for (const el of Array.from(main.querySelectorAll("[title], [aria-label], a[href]"))) {
      const attrs = [
        el.getAttribute("title") ?? "",
        el.getAttribute("aria-label") ?? "",
        el.getAttribute("href") ?? "",
      ].join(" ");
      for (const secret of forbiddenSecrets) {
        expect(attrs).not.toContain(secret);
      }
    }

    expect(screen.queryByRole("button", { name: "复制邮箱" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看订阅" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "访问官网" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /拼车计划/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "编辑账号明细" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "查看订阅" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "访问官网" })).toBeDisabled();
    expect(screen.getByText("拼车计划 #1")).toBeInTheDocument();
    expect(screen.getByText("成员 #1")).toBeInTheDocument();
    expect(screen.getAllByText("套餐已隐藏").length).toBeGreaterThanOrEqual(2);
    // 顶部「显示明文」按钮必须唯一，避免与次级操作文案冲突
    expect(screen.getAllByRole("button", { name: /显示明文/ })).toHaveLength(1);
  });

  it("hides edit form inputs in privacy mode while preserving unsaved manual draft until explicitly restored", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichUxState());
    renderPage();

    await screen.findByText("张三的主力号");
    fireEvent.click(screen.getByText("张三的主力号"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑账号明细" }));

    fireEvent.change(screen.getByLabelText("账号别名（可选）"), {
      target: { value: "机密草稿别名" },
    });
    fireEvent.change(screen.getByLabelText("账号邮箱（可选覆盖）"), {
      target: { value: "draft.secret@example.invalid" },
    });
    fireEvent.change(screen.getByLabelText("登录方式（可选，不存密码）"), {
      target: { value: "Apple 私人登录" },
    });

    // 开启隐私隐藏：表单输入框必须全部隐藏，且草稿不丢失
    fireEvent.click(screen.getByRole("button", { name: "隐私隐藏" }));

    expect(screen.queryByDisplayValue("机密草稿别名")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("draft.secret@example.invalid")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Apple 私人登录")).not.toBeInTheDocument();
    expect(screen.getByText("隐私模式已隐藏编辑表单")).toBeInTheDocument();

    // 主动退出隐私继续编辑后，草稿完整恢复
    fireEvent.click(screen.getByRole("button", { name: "退出隐私并继续编辑" }));
    expect((screen.getByLabelText("账号别名（可选）") as HTMLInputElement).value).toBe("机密草稿别名");
    expect((screen.getByLabelText("账号邮箱（可选覆盖）") as HTMLInputElement).value).toBe(
      "draft.secret@example.invalid",
    );
    expect((screen.getByLabelText("登录方式（可选，不存密码）") as HTMLInputElement).value).toBe(
      "Apple 私人登录",
    );
  });

  it("clears link dialog search in privacy mode, collapses unselected batch controls, and displays accurate mixed card sources", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichUxState());
    renderPage();

    await screen.findByText("张三的主力号");
    fireEvent.click(screen.getByRole("button", { name: /关联已有订阅/ }));
    const dialog = await screen.findByRole("dialog");

    // 混源提示：cardName 来自订阅提取，cardLast4 来自拼车实时，且非邮箱拼车账号优先真实 email hints
    expect(within(dialog).getByText("old.gemini@example.invalid")).toBeInTheDocument();
    expect(within(dialog).getByText("(卡名订阅提取 · 尾号拼车实时)")).toBeInTheDocument();

    // 搜索明文后在弹窗内开启隐私隐藏：搜索框立即清空并禁用，不泄露任何明文
    const dialogSearch = within(dialog).getByLabelText("检索未关联订阅") as HTMLInputElement;
    fireEvent.change(dialogSearch, { target: { value: "old.gemini@example.invalid" } });
    expect(dialogSearch.value).toBe("old.gemini@example.invalid");

    fireEvent.click(within(dialog).getByRole("button", { name: "隐私隐藏" }));
    expect(dialogSearch.value).toBe("");
    expect(dialogSearch).toBeDisabled();
    expect(within(dialog).queryByText(/old\.gemini@example\.invalid/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/汇丰银行/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/0852/)).not.toBeInTheDocument();
    expect(within(dialog).getByText("ol***@***")).toBeInTheDocument();

    // 勾选后批量平台与关联按钮可用
    fireEvent.click(within(dialog).getByRole("button", { name: /全选当前筛选范围/ }));
    expect(within(dialog).getByLabelText("批量统一归入平台")).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: /关联已选（1）/ })).toBeEnabled();
  });

  it("clears global search and conflicting mode filters on platform switch and card reverse-lookup, and omits duplicate unfiltered summary", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichUxState());
    renderPage();

    await screen.findByText("张三的主力号");

    // 未筛选时不重复展示「平台合计」条
    const costSection = screen.getByLabelText("费用概览");
    expect(within(costSection).queryByText(/合计（/)).not.toBeInTheDocument();

    // 冗余产品名「Claude Pro lab115@example.invalid」优先显示邮箱且不在次行重复
    expect(screen.getAllByText("lab115@example.invalid")).toHaveLength(1);

    // 展开 ChatGPT 核对真实 email hint 与混源信用卡标签
    fireEvent.click(screen.getByText("张三的主力号"));
    expect(await screen.findByText("(卡名订阅提取 · 尾号拼车实时)")).toBeInTheDocument();
    expect(screen.getAllByText("carpool@example.invalid").length).toBeGreaterThanOrEqual(1);

    // 先过滤为「仅拼车」，此时 Claude（自用）不可见
    fireEvent.click(screen.getByRole("button", { name: "拼车" }));
    expect(screen.queryByText("lab115@example.invalid")).not.toBeInTheDocument();
    // 筛选后显示平台合计对照
    expect(within(costSection).getByText(/全部账号合计（2 个）/)).toBeInTheDocument();

    // 点击 ChatGPT 的卡片反查 8821：应同时清除「拼车」限制，命中 Claude（自用）与 ChatGPT（拼车）两条
    fireEvent.click(screen.getByRole("button", { name: /按卡信息反查 汇丰银行 · 8821/ }));
    expect(screen.getByText("lab115@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("张三的主力号")).toBeInTheDocument();

    // 再切到「拼车」并保留搜索，然后点击左侧 Claude 平台：应清掉搜索与拼车过滤，完整看到 Claude 全部账号
    fireEvent.click(screen.getByRole("button", { name: "拼车" }));
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Claude/ }));
    expect((screen.getByLabelText("搜索 AI 账号") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("lab115@example.invalid")).toBeInTheDocument();
    expect(screen.queryByText("张三的主力号")).not.toBeInTheDocument();
  });

  it("blocks silent loss of unsaved edit drafts when switching platforms, collapsing row, or cancelling", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichUxState());
    renderPage();

    await screen.findByText("张三的主力号");
    fireEvent.click(screen.getByText("张三的主力号"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑账号明细" }));

    const aliasInput = screen.getByLabelText("账号别名（可选）") as HTMLInputElement;
    fireEvent.change(aliasInput, { target: { value: "尚未保存的新别名" } });

    // 尝试切到 Claude 平台 -> 阻止切换并给出提示，草稿保持不变
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Claude/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("当前账号有未保存的编辑草稿");
    expect((screen.getByLabelText("账号别名（可选）") as HTMLInputElement).value).toBe(
      "尚未保存的新别名",
    );

    // 点击继续编辑 -> 留在编辑态
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.queryByText(/当前账号有未保存的编辑草稿/)).not.toBeInTheDocument();
    expect((screen.getByLabelText("账号别名（可选）") as HTMLInputElement).value).toBe(
      "尚未保存的新别名",
    );

    // 尝试点击取消 -> 再次提示，直到确认「放弃草稿并继续」
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("alert")).toHaveTextContent("当前账号有未保存的编辑草稿");
    fireEvent.click(screen.getByRole("button", { name: "放弃草稿并继续" }));
    expect(screen.queryByLabelText("账号别名（可选）")).not.toBeInTheDocument();
  });
});
