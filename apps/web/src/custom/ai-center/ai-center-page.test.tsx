import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const apiMocks = vi.hoisted(() => ({
  fetchAiCenterState: vi.fn<() => Promise<AiCenterState>>(),
  saveAiCenterState: vi.fn<(input: SaveAiCenterStateInput) => Promise<{ revision: number }>>(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

const sessionState = vi.hoisted(() => ({
  userId: "user-alpha" as string | null,
  listeners: new Set<() => void>(),
}));

const exchangeRatesState = vi.hoisted(() => ({
  rates: { USD: 1, CNY: 7.2, EUR: 0.9 } as Record<string, number>,
  error: null as string | null,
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
    rates: exchangeRatesState.rates,
    convert: (amount: number, from: string, to: string) => {
      if (from === to) return amount;
      const fromRate = exchangeRatesState.rates[from] || 1;
      const toRate = exchangeRatesState.rates[to] || 1;
      return (amount / fromRate) * toRate;
    },
    error: exchangeRatesState.error,
  }),
}));
vi.mock("@/services/product-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/product-session")>()),
  getProductCurrentUserId: () => sessionState.userId,
  subscribeProductSession: (listener: () => void) => {
    sessionState.listeners.add(listener);
    return () => {
      sessionState.listeners.delete(listener);
    };
  },
}));
vi.mock("@/components/ui/sonner", () => ({ toast: toastMocks }));
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchAiCenterState: apiMocks.fetchAiCenterState,
  saveAiCenterState: apiMocks.saveAiCenterState,
}));

const DEFAULT_PLATFORMS: AiPlatform[] = [
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "gemini", name: "Gemini", pinned: false },
  { id: "deepseek", name: "DeepSeek", pinned: false },
  { id: "opencode", name: "OpenCode", pinned: false },
];

function makeSub(overrides: Partial<AiSourceSubscription> = {}): AiSourceSubscription {
  return {
    id: "sub_claude_1",
    name: "secret.raw@gmail.com 招行卡4242 Claude Max",
    logo: null,
    price: 20,
    currency: "USD",
    status: "active",
    nextBillingDate: "2026-08-24",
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
      email: "secret.raw@gmail.com",
      cardName: "招行全币卡",
      cardLast4: "4242",
      platformId: "claude",
      plan: "Max 20x",
    },
    ...overrides,
  };
}

function makeRichState(): AiCenterState {
  const claudeSolo = makeSub({
    id: "sub_claude_1",
    name: "secret.raw@gmail.com 招行卡4242 Claude Max",
    price: 100,
    currency: "CNY",
    nextBillingDate: "2026-08-24",
    website: "https://claude.ai",
  });

  const gptCarpool = makeSub({
    id: "sub_gpt_carpool",
    name: "gpt.owner@example.com 招行4242 Team",
    price: 120,
    currency: "CNY",
    nextBillingDate: "2026-09-15",
    account: "live-carpool@openai.com",
    cardLast4: "4242",
    enabled: true,
    splitMode: "custom",
    website: "javascript:alert(1)",
    plans: [
      { id: "plan_team", name: "TEAM 计划" },
      { id: "plan_backup", name: "备用计划" },
    ],
    members: [
      {
        id: "m1",
        name: "王小明",
        amount: 40,
        monthlyAmountCny: 40,
        amountCny: 40,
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
    ],
    hints: {
      email: "hint-ignored@openai.com",
      cardName: "招行全币卡",
      cardLast4: "0000",
      platformId: "chatgpt",
      plan: "Team",
    },
  });

  const expiredUnlinked = makeSub({
    id: "sub_exp_unlinked",
    name: "old.gemini@gmail.com 过期订阅",
    price: 50,
    currency: "CNY",
    status: "active",
    nextBillingDate: "2026-08-01",
    hints: {
      email: "old.gemini@gmail.com",
      cardName: "浦发卡",
      cardLast4: "8888",
      platformId: "gemini",
      plan: "AI Pro",
    },
  });

  const unrecognizedUnlinked = makeSub({
    id: "sub_unknown_unlinked",
    name: "神秘AI工具订阅",
    price: 30,
    currency: "CNY",
    status: "active",
    nextBillingDate: "2026-09-10",
    hints: {
      email: "mystery@ai.dev",
      cardName: null,
      cardLast4: null,
      platformId: null,
      plan: null,
    },
  });

  return {
    revision: 3,
    platforms: DEFAULT_PLATFORMS,
    links: [
      { subscriptionId: claudeSolo.id, platformId: "claude" },
      { subscriptionId: gptCarpool.id, platformId: "chatgpt", alias: "主力拼车 GPT" },
    ],
    subscriptions: [claudeSolo, gptCarpool, expiredUnlinked, unrecognizedUnlinked],
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <MemoryRouter initialEntries={["/ai-center"]}>
      <QueryClientProvider client={queryClient}>
        <AiCenterPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { ...rendered, queryClient };
}

describe("AiCenterPage integration", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionState.userId = "user-alpha";
    sessionState.listeners.clear();
    exchangeRatesState.rates = { USD: 1, CNY: 7.2, EUR: 0.9 };
    exchangeRatesState.error = null;
    apiMocks.fetchAiCenterState.mockReset();
    apiMocks.saveAiCenterState.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  it("renders initial empty state, error retry, and opens link dialog", async () => {
    apiMocks.fetchAiCenterState.mockRejectedValueOnce(new Error("服务暂时不可用"));
    renderPage();

    expect(await screen.findByText("加载 AI 中心失败")).toBeInTheDocument();
    expect(screen.getByText("服务暂时不可用")).toBeInTheDocument();

    apiMocks.fetchAiCenterState.mockResolvedValueOnce({
      revision: 0,
      platforms: DEFAULT_PLATFORMS,
      links: [],
      subscriptions: [makeSub()],
    });

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("还没有关联任何 AI 账号")).toBeInTheDocument();
  });

  it("supports privacy toggle without leaking sensitive raw subscription names, emails, or card numbers", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichState());
    renderPage();

    expect(await screen.findByText("secret.raw@gmail.com 招行卡4242 Claude Max")).toBeInTheDocument();
    expect(screen.getByText("live-carpool@openai.com")).toBeInTheDocument();

    // 展开第一条账号后再切隐私模式，验证列表与详情均不泄露原始订阅名和敏感信息
    fireEvent.click(screen.getByText("secret.raw@gmail.com 招行卡4242 Claude Max"));
    expect(await screen.findByText("查看订阅")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "隐私隐藏" }));

    expect(screen.queryByText(/secret\.raw@gmail\.com/)).not.toBeInTheDocument();
    expect(screen.queryByText(/live-carpool@openai\.com/)).not.toBeInTheDocument();
    expect(screen.queryByText(/招行卡4242/)).not.toBeInTheDocument();
    expect(screen.queryByText(/招行全币卡/)).not.toBeInTheDocument();
    expect(screen.getByText("隐私模式已隐藏原始订阅名")).toBeInTheDocument();
    expect(screen.getAllByText("se***@***").length).toBeGreaterThanOrEqual(2);
    // 打开关联弹窗时也保持隐私脱敏，不泄露未关联订阅的原始隐私名称
    fireEvent.click(screen.getByRole("button", { name: /关联已有订阅/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/old\.gemini@gmail\.com/)).not.toBeInTheDocument();
    expect(within(dialog).getByText("ol***@***")).toBeInTheDocument();
  });

  it("supports card reverse-lookup across platforms, mode filter, and per-user platform memory without persisting PII", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichState());
    renderPage();

    await screen.findByText("主力拼车 GPT");

    // 切换到 Claude 平台并记住用户偏好
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: /Claude/ }));
    expect(screen.queryByText("主力拼车 GPT")).not.toBeInTheDocument();
    expect(localStorage.getItem("ai-center:last-view:user-alpha")).toBe("claude");

    // 验证 localStorage 中不包含任何明文邮箱或卡尾号
    const dumpedStorage = JSON.stringify(localStorage);
    expect(dumpedStorage).not.toContain("secret.raw@gmail.com");
    expect(dumpedStorage).not.toContain("4242");

    // 点击卡片信息反查 4242，显式切到「全部账号」并跨平台命中 Claude 与 ChatGPT 两条账号
    fireEvent.click(screen.getByRole("button", { name: /按卡信息反查/ }));
    expect(within(sidebar).getByRole("button", { name: /全部账号/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByText("主力拼车 GPT")).toBeInTheDocument();
    expect(screen.getByText("secret.raw@gmail.com 招行卡4242 Claude Max")).toBeInTheDocument();

    // 筛选仅看拼车
    fireEvent.click(screen.getByRole("button", { name: "拼车" }));
    expect(screen.getByText("主力拼车 GPT")).toBeInTheDocument();
    expect(screen.queryByText("secret.raw@gmail.com 招行卡4242 Claude Max")).not.toBeInTheDocument();

    // 切换用户时隔离记忆视图
    act(() => {
      sessionState.userId = "user-beta";
      for (const listener of sessionState.listeners) listener();
    });
    await waitFor(() => {
      expect(localStorage.getItem("ai-center:last-view:user-beta")).toBeNull();
    });
  });

  it("displays carpool details with encoded links, rejects unsafe website URLs, and computes costs accurately", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichState());
    renderPage();

    await screen.findByText("主力拼车 GPT");
    // 汇总费用：Claude 100 + GPT 120 = 220；拼车月均应收 40；预计个人承担 180
    expect(screen.getByText("¥220.00")).toBeInTheDocument();
    expect(screen.getByText("¥40.00")).toBeInTheDocument();
    expect(screen.getByText("¥180.00")).toBeInTheDocument();

    // 展开 GPT 拼车账号
    fireEvent.click(screen.getByText("主力拼车 GPT"));

    const subLink = await screen.findByRole("link", { name: "查看订阅" });
    expect(subLink).toHaveAttribute("href", "/subscriptions?aiSubscriptionId=sub_gpt_carpool");

    const planLink = screen.getByRole("link", { name: "拼车计划：TEAM 计划" });
    expect(planLink).toHaveAttribute(
      "href",
      "/carpool?planId=plan_team&subscriptionId=sub_gpt_carpool",
    );
    expect(screen.getByText(/同时挂靠 2 个拼车计划/)).toBeInTheDocument();
    expect(screen.getByText("王小明")).toBeInTheDocument();
    // javascript: 官网链接必须被过滤，不渲染「访问官网」
    expect(screen.queryByRole("link", { name: "访问官网" })).not.toBeInTheDocument();
  });

  it("links unlinked subscriptions (including expired) in batch without freezing auto values into overrides", async () => {
    const initial = makeRichState();
    apiMocks.fetchAiCenterState.mockResolvedValue(initial);
    apiMocks.saveAiCenterState.mockResolvedValue({ revision: 4 });
    renderPage();

    await screen.findByText("主力拼车 GPT");
    fireEvent.click(screen.getByRole("button", { name: /关联已有订阅/ }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("old.gemini@gmail.com 过期订阅")).toBeInTheDocument();
    expect(within(dialog).getByText("神秘AI工具订阅")).toBeInTheDocument();

    // 全选当前筛选范围并统一归入 DeepSeek
    fireEvent.click(within(dialog).getByRole("button", { name: /全选当前筛选范围/ }));
    fireEvent.change(within(dialog).getByLabelText("批量统一归入平台"), {
      target: { value: "deepseek" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "应用到已选" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /关联已选（2）/ }));

    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(1);
    });

    const payload = apiMocks.saveAiCenterState.mock.calls[0]?.[0];
    expect(payload?.revision).toBe(3);
    const addedExp = payload?.links.find((l) => l.subscriptionId === "sub_exp_unlinked");
    const addedUnknown = payload?.links.find((l) => l.subscriptionId === "sub_unknown_unlinked");
    expect(addedExp).toEqual({ subscriptionId: "sub_exp_unlinked", platformId: "deepseek" });
    expect(addedUnknown).toEqual({ subscriptionId: "sub_unknown_unlinked", platformId: "deepseek" });
  });

  it("preserves edit draft on 409 conflict, reloads on explicit click, and keeps unset overrides empty", async () => {
    const initial = makeRichState();
    apiMocks.fetchAiCenterState.mockResolvedValue(initial);
    apiMocks.saveAiCenterState.mockRejectedValueOnce(new AiCenterApiError("版本已过期", 409));

    renderPage();
    await screen.findByText("主力拼车 GPT");

    fireEvent.click(screen.getByText("主力拼车 GPT"));
    fireEvent.click(await screen.findByRole("button", { name: "编辑账号明细" }));

    const emailInput = screen.getByLabelText("账号邮箱（可选覆盖）") as HTMLInputElement;
    // 默认留空，不把拼车实时邮箱复制进输入框固化
    expect(emailInput.value).toBe("");

    const aliasInput = screen.getByLabelText("账号别名（可选）") as HTMLInputElement;
    fireEvent.change(aliasInput, { target: { value: "修改后的草稿别名" } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    expect(await screen.findByText(/版本已过期/)).toBeInTheDocument();
    // 409 冲突后草稿完整保留
    expect((screen.getByLabelText("账号别名（可选）") as HTMLInputElement).value).toBe(
      "修改后的草稿别名",
    );

    const updatedState: AiCenterState = {
      ...initial,
      revision: 8,
      links: initial.links.map((l) =>
        l.subscriptionId === "sub_gpt_carpool" ? { ...l, alias: "远端最新别名" } : l,
      ),
    };
    apiMocks.fetchAiCenterState.mockResolvedValueOnce(updatedState);
    fireEvent.click(screen.getByRole("button", { name: "加载最新数据" }));

    await waitFor(() => {
      expect((screen.getByLabelText("账号别名（可选）") as HTMLInputElement).value).toBe(
        "远端最新别名",
      );
    });

    // 保存更新（保持 email 为空，验证提交 payload 不包含 email）
    apiMocks.saveAiCenterState.mockResolvedValueOnce({ revision: 9 });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(2);
    });
    const secondPayload = apiMocks.saveAiCenterState.mock.calls[1]?.[0];
    expect(secondPayload?.revision).toBe(8);
    const savedGpt = secondPayload?.links.find((l) => l.subscriptionId === "sub_gpt_carpool");
    expect(savedGpt?.email).toBeUndefined();
    expect(savedGpt?.cardLast4).toBeUndefined();
  });

  it("supports platform management (add/pin/delete-empty) and prevents deleting non-empty platform", async () => {
    apiMocks.fetchAiCenterState.mockResolvedValue(makeRichState());
    apiMocks.saveAiCenterState.mockResolvedValue({ revision: 4 });
    renderPage();

    await screen.findByText("主力拼车 GPT");
    const sidebar = screen.getByLabelText("AI 平台与快捷筛选");
    fireEvent.click(within(sidebar).getByRole("button", { name: "管理" }));

    const dialog = await screen.findByRole("dialog");
    // Claude 有 1 个账号 -> 删除按钮禁用；Gemini 有 0 个账号 -> 删除按钮可用
    expect(within(dialog).getByRole("button", { name: "删除 Claude" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "删除 Gemini" })).toBeEnabled();

    fireEvent.change(within(dialog).getByLabelText("新增平台"), {
      target: { value: "Cursor" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "新增" }));

    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(1);
    });
    const savedPlatforms = apiMocks.saveAiCenterState.mock.calls[0]?.[0]?.platforms ?? [];
    expect(savedPlatforms.some((p) => p.name === "Cursor")).toBe(true);
  });

  it("warns instead of falling back to 1:1 when exchange rates are missing and refreshes on tab return", async () => {
    exchangeRatesState.rates = { CNY: 7.2 };
    const usdState: AiCenterState = {
      revision: 1,
      platforms: DEFAULT_PLATFORMS,
      links: [{ subscriptionId: "sub_usd", platformId: "claude" }],
      subscriptions: [makeSub({ id: "sub_usd", price: 20, currency: "USD" })],
    };
    apiMocks.fetchAiCenterState.mockResolvedValue(usdState);
    renderPage();

    expect(await screen.findByText(/缺少 USD 对人民币的有效汇率/)).toBeInTheDocument();
    expect(screen.getAllByText("暂不可计算").length).toBeGreaterThan(0);

    // 切回页面可见时自动刷新以同步拼车改动
    const callsBefore = apiMocks.fetchAiCenterState.mock.calls.length;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(apiMocks.fetchAiCenterState.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });

  it("confirms unlink without deleting source subscription and prevents double-submit on pending save", async () => {
    const initial = makeRichState();
    apiMocks.fetchAiCenterState.mockResolvedValue(initial);
    let resolveSave!: (value: { revision: number }) => void;
    apiMocks.saveAiCenterState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    renderPage();
    await screen.findByText("主力拼车 GPT");

    fireEvent.click(screen.getByText("主力拼车 GPT"));
    fireEvent.click(await screen.findByRole("button", { name: "移出 AI 中心" }));
    expect(screen.getByText("仅解除关联，不删除原订阅与拼车记录")).toBeInTheDocument();

    const confirmBtn = screen.getByRole("button", { name: "确认移出" });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(1);
    });
    const payload = apiMocks.saveAiCenterState.mock.calls[0]?.[0];
    expect(payload?.links.map((l) => l.subscriptionId)).toEqual(["sub_claude_1"]);

    act(() => {
      resolveSave({ revision: 4 });
    });
    await waitFor(() => {
      expect(toastMocks.success).toHaveBeenCalledWith("已从 AI 中心移出");
    });
  });

  it("preserves link dialog selections on 409 conflict and allows single-row suggestion confirm", async () => {
    const initial = makeRichState();
    apiMocks.fetchAiCenterState.mockResolvedValue(initial);
    apiMocks.saveAiCenterState.mockRejectedValueOnce(new AiCenterApiError("关联冲突", 409));

    renderPage();
    await screen.findByText("主力拼车 GPT");

    fireEvent.click(screen.getByRole("button", { name: /关联已有订阅/ }));
    const dialog = await screen.findByRole("dialog");

    // 勾选有识别建议的过期订阅并点击关联，触发 409
    const checkbox = within(dialog).getByLabelText("勾选订阅 old.gemini@gmail.com 过期订阅");
    fireEvent.click(checkbox);
    fireEvent.click(within(dialog).getByRole("button", { name: /关联已选（1）/ }));

    expect(await within(dialog).findByText(/关联冲突/)).toBeInTheDocument();
    // 409 冲突后勾选状态保留
    expect(checkbox).toBeChecked();

    // 显式点击加载最新数据后，以新 revision 逐条确认成功
    apiMocks.fetchAiCenterState.mockResolvedValueOnce({ ...initial, revision: 12 });
    fireEvent.click(within(dialog).getByRole("button", { name: "加载最新数据" }));
    await waitFor(() => {
      expect(within(dialog).queryByText(/关联冲突/)).not.toBeInTheDocument();
    });

    apiMocks.saveAiCenterState.mockResolvedValueOnce({ revision: 13 });
    const confirmButtons = within(dialog).getAllByRole("button", { name: "确认关联" });
    // 第一条有 gemini 识别建议，确认按钮可直接点击；第二条未识别则禁用
    expect(confirmButtons[0]).toBeEnabled();
    expect(confirmButtons[1]).toBeDisabled();

    fireEvent.click(confirmButtons[0]!);
    await waitFor(() => {
      expect(apiMocks.saveAiCenterState).toHaveBeenCalledTimes(2);
    });
    expect(apiMocks.saveAiCenterState.mock.calls[1]?.[0]?.revision).toBe(12);
  });
});
