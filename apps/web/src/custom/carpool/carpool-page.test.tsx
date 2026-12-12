// 拼车页面草稿冻结、冲突保留、显式刷新、单人续费版本推进与相关订阅缓存失效测试。
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { subscriptionQueryKeys } from "@/hooks/subscription-query-cache";
import {
  CarpoolApiError,
  type CarpoolPlanDetail,
  type CarpoolPlanSummary,
  type CarpoolSubscription,
} from "@/custom/carpool/api";
import CarpoolPage from "./carpool-page";

const apiMocks = vi.hoisted(() => ({
  fetchCarpoolPlans: vi.fn(),
  fetchCarpoolPlanDetail: vi.fn(),
  fetchCarpoolSubscriptions: vi.fn(),
  saveCarpoolMembers: vi.fn(),
  renewCarpoolMember: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

const DEFAULT_RATES: Record<string, number> = {
  USD: 1,
  CNY: 7.2,
  EUR: 7.2 / 7.6,
};

const exchangeRatesState = vi.hoisted(() => ({
  rates: {
    USD: 1,
    CNY: 7.2,
    EUR: 7.2 / 7.6,
  } as Record<string, number>,
  error: null as string | null,
}));

vi.mock("@/components/header", () => ({ Header: () => <div data-testid="header" /> }));
vi.mock("@/custom/carpool/notification-dialog", () => ({ NotificationDialog: () => null }));
vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    rates: exchangeRatesState.rates,
    // 复刻真实 useExchangeRates().convert 缺币种按 || 1 兜底的行为，验证页面侧不会显示 1:1 错账。
    convert: (amount: number, from: string, to: string) => {
      if (from === to) return amount;
      const fromRate = exchangeRatesState.rates[from] || 1;
      const toRate = exchangeRatesState.rates[to] || 1;
      return (amount / fromRate) * toRate;
    },
    error: exchangeRatesState.error,
  }),
}));
vi.mock("@/components/ui/sonner", () => ({ toast: toastMocks }));
vi.mock("@/custom/carpool/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/custom/carpool/api")>()),
  fetchCarpoolPlans: apiMocks.fetchCarpoolPlans,
  fetchCarpoolPlanDetail: apiMocks.fetchCarpoolPlanDetail,
  fetchCarpoolSubscriptions: apiMocks.fetchCarpoolSubscriptions,
  saveCarpoolMembers: apiMocks.saveCarpoolMembers,
  renewCarpoolMember: apiMocks.renewCarpoolMember,
}));

const PLAN_ID = "plan_1";
const SUB_ID = "sub_1";
const V1 = "2026-08-17T00:00:00.000Z";
const V2 = "2026-08-17T00:05:00.000Z";
const V3 = "2026-08-17T00:10:00.000Z";

function makeSubscription(overrides: Partial<CarpoolSubscription> = {}): CarpoolSubscription {
  return {
    id: SUB_ID,
    name: "ChatGPT Team",
    logo: null,
    price: 20,
    currency: "CNY",
    status: "active",
    nextBillingDate: "2026-09-15",
    updatedAt: V1,
    account: "old@example.com",
    cardLast4: "1234",
    enabled: true,
    splitMode: "custom",
    yourShare: 10,
    members: [
      {
        id: "m1",
        name: "张三",
        amount: 10,
        customAmount: 10,
        joinDate: "2026-07-05",
        expiryDate: "2026-08-05",
        status: "expired",
        billingCycle: "monthly",
        customDays: null,
        autoCalcExpiry: false,
        effectiveExpiry: "2026-08-05",
        reminderDays: 5,
        wechat: "wx_old",
        email: null,
        amountCny: 10,
        monthlyAmountCny: 10,
        collectible: false,
      },
    ],
    ...overrides,
  };
}

function makePlanDetail(sub: CarpoolSubscription): CarpoolPlanDetail {
  return {
    id: PLAN_ID,
    name: "TEAM 计划",
    stats: { totalCars: 1, activeCars: 1, emptyCars: 0, receivableByCurrency: { CNY: 10 } },
    subscriptions: [sub],
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CarpoolPage />
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient };
}

describe("CarpoolPage draft version freeze, conflict preservation, and cache invalidation", () => {
  beforeEach(() => {
    exchangeRatesState.rates = { ...DEFAULT_RATES };
    exchangeRatesState.error = null;
    const summary: CarpoolPlanSummary = {
      id: PLAN_ID,
      name: "TEAM 计划",
      stats: { totalCars: 1, activeCars: 1, emptyCars: 0, receivableByCurrency: { CNY: 10 } },
    };
    apiMocks.fetchCarpoolPlans.mockResolvedValue([summary]);
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue([makeSubscription()]);
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(makePlanDetail(makeSubscription()));
    apiMocks.saveCarpoolMembers.mockResolvedValue({ updatedAt: V2 });
    apiMocks.renewCarpoolMember.mockResolvedValue({ newExpiry: "2026-09-05", updatedAt: V2 });
  });

  async function openPlanAndEditor() {
    const result = renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "进入" }));
    fireEvent.click(await screen.findByText("ChatGPT Team"));
    await screen.findByText("管理拼车 · ChatGPT Team");
    return result;
  }

  it("freezes expectedUpdatedAt at open time, preserves draft on 409 even after background refresh, and only reloads on explicit click", async () => {
    const { queryClient } = await openPlanAndEditor();

    // 模拟用户编辑账号草稿
    const accountInput = screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱");
    fireEvent.change(accountInput, { target: { value: "my-unsaved-draft@example.com" } });

    // 模拟后台刷新返回了更新后的服务端版本 V2：草稿不得被覆盖，且冻结版本必须仍是 V1！
    const refreshedSub = makeSubscription({ updatedAt: V2, account: "remote-v2@example.com" });
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(makePlanDetail(refreshedSub));
    await queryClient.invalidateQueries({ queryKey: ["carpool", "plan", PLAN_ID] });
    await waitFor(() => expect(apiMocks.fetchCarpoolPlanDetail).toHaveBeenCalledTimes(2));
    expect((accountInput as HTMLInputElement).value).toBe("my-unsaved-draft@example.com");

    // 后端返回 409 冲突
    apiMocks.saveCarpoolMembers.mockRejectedValueOnce(
      new CarpoolApiError("该订阅已被其他页面或操作更新，请先刷新最新数据后再保存", 409, "CARPOOL_EDIT_CONFLICT", {
        currentUpdatedAt: V2,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    // 校验提交的是打开时冻结的 V1，而不是后台刷出的 V2
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    expect(apiMocks.saveCarpoolMembers).toHaveBeenLastCalledWith(
      SUB_ID,
      expect.objectContaining({
        expectedUpdatedAt: V1,
        account: "my-unsaved-draft@example.com",
      }),
    );

    // 冲突后弹窗保持打开、草稿内容未丢失、展示冲突告警条
    expect(await screen.findByRole("alert")).toHaveTextContent("当前未保存草稿已保留");
    expect((screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱") as HTMLInputElement).value).toBe(
      "my-unsaved-draft@example.com",
    );

    // 未点「加载最新数据」就重试保存，仍携带旧版本 V1（绝不悄悄接受 V2 覆盖他人修改）
    apiMocks.saveCarpoolMembers.mockRejectedValueOnce(
      new CarpoolApiError("版本冲突", 409, "CARPOOL_EDIT_CONFLICT", { currentUpdatedAt: V2 }),
    );
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(2));
    expect(apiMocks.saveCarpoolMembers).toHaveBeenLastCalledWith(
      SUB_ID,
      expect.objectContaining({ expectedUpdatedAt: V1 }),
    );

    // 用户显式点击「加载最新数据」后，草稿切换到最新 V2 并清除冲突条，再次保存携带 V2 成功
    apiMocks.saveCarpoolMembers.mockResolvedValueOnce({ updatedAt: V3 });
    fireEvent.click(screen.getByRole("button", { name: "加载最新数据" }));
    await waitFor(() =>
      expect((screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱") as HTMLInputElement).value).toBe(
        "remote-v2@example.com",
      ),
    );
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(3));
    expect(apiMocks.saveCarpoolMembers).toHaveBeenLastCalledWith(
      SUB_ID,
      expect.objectContaining({ expectedUpdatedAt: V2, account: "remote-v2@example.com" }),
    );
  });

  it("advances draft version on in-editor member renewal and invalidates carpool + upstream subscription caches", async () => {
    const { queryClient } = await openPlanAndEditor();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    // 编辑其他未保存字段，然后点成员「续费」
    const accountInput = screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱");
    fireEvent.change(accountInput, { target: { value: "edited-before-renew@example.com" } });

    fireEvent.click(screen.getByRole("button", { name: "续费" }));
    await waitFor(() => expect(apiMocks.renewCarpoolMember).toHaveBeenCalledWith(SUB_ID, "m1", { expectedUpdatedAt: V1 }));

    // 续费成功后同步刷新了拼车缓存与上游订阅集合/详情缓存
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: subscriptionQueryKeys.collections });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: subscriptionQueryKeys.detail(SUB_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["carpool", "plan"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["carpool", "plans"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["carpool", "active-subscriptions"] });

    // 未保存的账号修改仍在，且草稿版本已推进为 V2，后续点击保存携带 V2 和新到期日 2026-09-05
    expect((accountInput as HTMLInputElement).value).toBe("edited-before-renew@example.com");
    apiMocks.saveCarpoolMembers.mockResolvedValueOnce({ updatedAt: V3 });
    invalidateSpy.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledWith(
      SUB_ID,
      expect.objectContaining({
        expectedUpdatedAt: V2,
        account: "edited-before-renew@example.com",
        members: [expect.objectContaining({ id: "m1", expiryDate: "2026-09-05", status: "active" })],
      }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: subscriptionQueryKeys.collections });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: subscriptionQueryKeys.detail(SUB_ID) });
  });

  it("preserves draft and frozen version when in-editor member renewal hits a 409 conflict", async () => {
    await openPlanAndEditor();
    const accountInput = screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱");
    fireEvent.change(accountInput, { target: { value: "keep-on-renew-conflict@example.com" } });

    apiMocks.renewCarpoolMember.mockRejectedValueOnce(
      new CarpoolApiError("该订阅已被其他页面或操作更新，请先刷新最新数据后再保存", 409, "CARPOOL_EDIT_CONFLICT", {
        currentUpdatedAt: V2,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "续费" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前未保存草稿已保留");
    expect((accountInput as HTMLInputElement).value).toBe("keep-on-renew-conflict@example.com");

    // 冲突后若直接点保存，仍使用冻结的 V1，不会被后台刷新改成 V2。
    apiMocks.saveCarpoolMembers.mockRejectedValueOnce(
      new CarpoolApiError("版本冲突", 409, "CARPOOL_EDIT_CONFLICT", { currentUpdatedAt: V2 }),
    );
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledWith(
      SUB_ID,
      expect.objectContaining({ expectedUpdatedAt: V1, account: "keep-on-renew-conflict@example.com" }),
    );
  });

  it("preserves EUR 6-decimal amount on contact-only save and converts explicit CNY edits using member currency with matching preview", async () => {
    const usdSub = makeSubscription({
      currency: "USD",
      price: 30,
      collectionReminderEnabled: true,
      members: [
        {
          id: "m_eur_cny",
          name: "Alice",
          currency: "EUR",
          customAmount: 10.123456,
          amount: 10.12,
          joinDate: "2026-07-05",
          expiryDate: "2026-09-05",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-09-05",
          reminderDays: 5,
          wechat: "alice_old",
          email: null,
          amountCny: 72,
          monthlyAmountCny: 72,
          collectible: true,
        },
        {
          id: "m_eur_null",
          name: "Bob",
          currency: "EUR",
          customAmount: 5.555555,
          amount: 5.56,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(makePlanDetail(usdSub));
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue([usdSub]);

    const { unmount } = await openPlanAndEditor();

    // 卡片外与弹窗内：未修改金额时展示保留原值（含六位精度与 EUR 币种），不出现错误 USD 换算
    expect(screen.getByText("保持原值 10.123456 EUR")).toBeInTheDocument();
    expect(screen.getByText("保持原值 5.555555 EUR")).toBeInTheDocument();

    // 仅改 Alice 微信号并保存 -> payload 省略两位成员的 customAmount 和 amountCny
    const wechatInputs = screen.getAllByPlaceholderText("微信号");
    fireEvent.change(wechatInputs[0]!, { target: { value: "alice_new" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    const untouchedPayload = apiMocks.saveCarpoolMembers.mock.calls[0]?.[1] as {
      members: Array<Record<string, unknown>>;
    };
    expect(untouchedPayload.members[0]).toMatchObject({ id: "m_eur_cny", wechat: "alice_new" });
    expect(untouchedPayload.members[0]).not.toHaveProperty("customAmount");
    expect(untouchedPayload.members[0]).not.toHaveProperty("amountCny");
    expect(untouchedPayload.members[1]).not.toHaveProperty("customAmount");
    expect(untouchedPayload.members[1]).not.toHaveProperty("amountCny");

    // 重新打开弹窗，显式修改 Alice 为 76 CNY（按 EUR 7.6 预览并提交 10.00 EUR），显式清零 Bob 为 0
    unmount();
    apiMocks.saveCarpoolMembers.mockClear();
    await openPlanAndEditor();

    const amountInputs = screen.getAllByPlaceholderText("¥ 0.00");
    fireEvent.change(amountInputs[0]!, { target: { value: "76" } });
    fireEvent.change(amountInputs[1]!, { target: { value: "0" } });

    expect(screen.getByText("≈ 10.00 EUR")).toBeInTheDocument();
    expect(screen.getByText("≈ 0.00 EUR")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    const editedPayload = apiMocks.saveCarpoolMembers.mock.calls[0]?.[1] as {
      members: Array<Record<string, unknown>>;
    };
    expect(editedPayload.members[0]).toMatchObject({ id: "m_eur_cny", amountCny: 76, customAmount: 10 });
    expect(editedPayload.members[1]).toMatchObject({ id: "m_eur_null", amountCny: 0, customAmount: 0 });
  });

  it("warns explicitly about disabling family collection reminder when turning carpool off, and renders equal-split and member-currency amounts accurately on cards", async () => {
    const equalSub = makeSubscription({
      currency: "USD",
      price: 30,
      splitMode: "equal",
      yourShare: 15,
      collectionReminderEnabled: true,
      members: [
        {
          id: "m_equal",
          name: "Alice",
          currency: "EUR",
          customAmount: 10.123456,
          amount: 15,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: 72,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(makePlanDetail(equalSub));
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue([equalSub]);

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "进入" }));

    // 均摊卡片展示订阅币种均摊价 15.00 USD/月，不展示历史 ¥72.00/月 或 EUR
    expect(await screen.findByText("15.00 USD/月")).toBeInTheDocument();
    expect(screen.queryByText("¥72.00/月")).toBeNull();

    // 打开弹窗并关闭「启用拼车」，必须明确提示同时关闭家庭收款提醒、保留提前天数且重新启用需去订阅页手动打开
    fireEvent.click(screen.getByText("ChatGPT Team"));
    await screen.findByText("管理拼车 · ChatGPT Team");

    const enableSwitch = screen.getByRole("switch", { name: "启用拼车" });
    fireEvent.click(enableSwitch);

    const warningText = await screen.findByText(/同时关闭该订阅已开启的家庭收款提醒/);
    expect(warningText).toHaveTextContent("保留提前天数");
    expect(warningText).toHaveTextContent("订阅页手动打开");
  });

  it("converts cross-currency and CNY-paid member receivables on cards to subscription currency with proper rounding and floor", async () => {
    // 1. 30 USD - 10 EUR（76/7.2 USD ≈ 10.5556 USD）=> 19.44 USD/月（绝不能是 20.00 USD/月）
    const crossEurSub = makeSubscription({
      id: "sub_eur",
      name: "Cross EUR Car",
      currency: "USD",
      price: 30,
      splitMode: "custom",
      yourShare: null,
      members: [
        {
          id: "m_eur",
          name: "Alice",
          currency: "EUR",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });

    // 2. 30 USD 订阅，实付人民币 72 CNY（优先于成员币种 EUR 10）=> 72/7.2 = 10 USD => 你承担 20.00 USD/月
    //    外加一位实付 0 CNY 的车友（优先 monthlyAmountCny=0，不扣 customAmount=10）
    const cnyPaidSub = makeSubscription({
      id: "sub_cny_paid",
      name: "CNY Paid Car",
      currency: "USD",
      price: 30,
      splitMode: "custom",
      yourShare: null,
      members: [
        {
          id: "m_cny_72",
          name: "Bob",
          currency: "EUR",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: 72,
          monthlyAmountCny: 72,
          collectible: true,
        },
        {
          id: "m_cny_0",
          name: "Charlie",
          currency: "EUR",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: 0,
          monthlyAmountCny: 0,
          collectible: true,
        },
      ],
    });

    // 3. 10 USD 订阅，20 EUR 车友超额覆盖 => 下限截断 0.00 USD/月
    const floorSub = makeSubscription({
      id: "sub_floor",
      name: "Floor Car",
      currency: "USD",
      price: 10,
      splitMode: "custom",
      yourShare: null,
      members: [
        {
          id: "m_over",
          name: "Dave",
          currency: "EUR",
          customAmount: 20,
          amount: 20,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });

    const detail: CarpoolPlanDetail = {
      id: PLAN_ID,
      name: "跨币种计划",
      stats: { totalCars: 3, activeCars: 3, emptyCars: 0, receivableByCurrency: { EUR: 30, CNY: 72 } },
      subscriptions: [crossEurSub, cnyPaidSub, floorSub],
    };
    apiMocks.fetchCarpoolPlans.mockResolvedValue([{ id: detail.id, name: detail.name, stats: detail.stats }]);
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(detail);
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue(detail.subscriptions);

    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "进入" }));

    expect(await screen.findByText(/总价 30\.00 USD\/月 · 你承担 19\.44 USD\/月/)).toBeInTheDocument();
    expect(screen.getByText(/总价 30\.00 USD\/月 · 你承担 20\.00 USD\/月/)).toBeInTheDocument();
    expect(screen.getByText(/总价 10\.00 USD\/月 · 你承担 0\.00 USD\/月/)).toBeInTheDocument();
    // 30 EUR (= 228 CNY) + 72 CNY = ¥300.00
    expect(screen.getByText("¥300.00")).toBeInTheDocument();
  });

  it("shows explicit uncomputable state on card yourShare and plan receivable when exchange rates are missing, while keeping same-currency and disabled cars accurate", async () => {
    // 故意缺少 EUR 汇率：若直接调 convert(10, "EUR", "USD") 会按 1:1 错算成 20.00 USD 和 ¥10.00
    exchangeRatesState.rates = { USD: 1, CNY: 7.2 };

    const missingRateSub = makeSubscription({
      id: "sub_missing_eur",
      name: "Missing EUR Car",
      currency: "USD",
      price: 30,
      splitMode: "custom",
      yourShare: null,
      members: [
        {
          id: "m_eur",
          name: "Alice",
          currency: "EUR",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });

    const disabledSub = makeSubscription({
      id: "sub_disabled",
      name: "Disabled EUR Car",
      currency: "USD",
      price: 25,
      enabled: false,
      splitMode: "custom",
      yourShare: 25,
      members: [
        {
          id: "m_disabled",
          name: "Bob",
          currency: "EUR",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: false,
        },
      ],
    });

    const sameCurrencySub = makeSubscription({
      id: "sub_same_usd",
      name: "Same USD Car",
      currency: "USD",
      price: 40,
      enabled: true,
      splitMode: "custom",
      yourShare: 28,
      members: [
        {
          id: "m_usd",
          name: "Charlie",
          currency: "USD",
          customAmount: 12,
          amount: 12,
          joinDate: null,
          expiryDate: "2026-10-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-10-01",
          reminderDays: 5,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    });

    const detail: CarpoolPlanDetail = {
      id: PLAN_ID,
      name: "缺汇率计划",
      stats: { totalCars: 3, activeCars: 2, emptyCars: 1, receivableByCurrency: { EUR: 10, USD: 12 } },
      subscriptions: [missingRateSub, disabledSub, sameCurrencySub],
    };
    apiMocks.fetchCarpoolPlans.mockResolvedValue([{ id: detail.id, name: detail.name, stats: detail.stats }]);
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(detail);
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue(detail.subscriptions);

    renderPage();

    // 计划列表页同样不能按 1:1 误导展示应收
    expect(await screen.findByText("暂不可计算")).toBeInTheDocument();
    expect(screen.getByText(/缺少 EUR 汇率，外币月应收暂不可计算/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "进入" }));

    // 详情页：缺汇率卡片明确不可计算，绝不出现 20.00 USD/月 错账
    expect(await screen.findByText("暂不可计算（缺 EUR 汇率）")).toBeInTheDocument();
    expect(screen.queryByText(/你承担 20\.00 USD\/月/)).toBeNull();
    // 禁用车与同币种车不依赖 EUR 汇率，仍正常显示准确数值
    expect(screen.getByText(/总价 25\.00 USD\/月 · 你承担 25\.00 USD\/月/)).toBeInTheDocument();
    expect(screen.getByText(/总价 40\.00 USD\/月 · 你承担 28\.00 USD\/月/)).toBeInTheDocument();
    // 详情页统计条同样明确不可计算，不出现 1:1 误导金额
    expect(screen.getByText("暂不可计算")).toBeInTheDocument();
    expect(screen.getByText(/缺少 EUR 汇率，外币月应收暂不可计算/)).toBeInTheDocument();
  });

  it("blocks missing-rate non-zero edits in editor with Chinese warning, preserves draft/contact-only saves, and allows zero or CNY edits", async () => {
    exchangeRatesState.rates = { USD: 1, CNY: 7.2 };
    const baseMember = makeSubscription().members[0]!;
    const missingRateSub = makeSubscription({
      currency: "USD",
      price: 30,
      members: [
        { ...baseMember, id: "m_xyz_null", name: "Alice", currency: "XYZ", customAmount: 10.123456, amount: 10.12, status: "active", wechat: "alice_old", amountCny: null, monthlyAmountCny: null, collectible: true },
        { ...baseMember, id: "m_xyz_cny", name: "Bob", currency: "XYZ", customAmount: 8.654321, amount: 8.65, status: "active", wechat: null, amountCny: 60, monthlyAmountCny: 60, collectible: true },
        { ...baseMember, id: "m_cny", name: "Charlie", currency: "CNY", customAmount: 30, amount: 30, status: "active", wechat: null, amountCny: 30, monthlyAmountCny: 30, collectible: true },
      ],
    });
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(makePlanDetail(missingRateSub));
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue([missingRateSub]);

    const { unmount } = await openPlanAndEditor();
    const amountInputs = screen.getAllByPlaceholderText("¥ 0.00") as HTMLInputElement[];
    // 缺汇率且无实付人民币时输入框必须留空，绝不按默认汇率 1 生成虚假人民币
    expect(amountInputs[0]?.value).toBe("");
    expect(amountInputs[1]?.value).toBe("60");
    expect(screen.getByText("保持原值 10.123456 XYZ（缺少 CNY/XYZ 汇率，暂不折算人民币）")).toBeInTheDocument();
    expect(screen.getByText("保持原值 8.654321 XYZ")).toBeInTheDocument();

    // 未改金额仅改联系人 -> 允许保存并保留原始精度与实付
    const wechatInputs = screen.getAllByPlaceholderText("微信号") as HTMLInputElement[];
    fireEvent.change(wechatInputs[0]!, { target: { value: "alice_contact" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    const contactPayload = apiMocks.saveCarpoolMembers.mock.calls[0]?.[1] as { members: Array<Record<string, unknown>> };
    expect(contactPayload.members[0]).toMatchObject({ id: "m_xyz_null", wechat: "alice_contact" });
    expect(contactPayload.members[0]).not.toHaveProperty("customAmount");
    expect(contactPayload.members[0]).not.toHaveProperty("amountCny");
    expect(contactPayload.members[1]).not.toHaveProperty("customAmount");
    expect(contactPayload.members[1]).not.toHaveProperty("amountCny");

    // 重新打开：手填非零人民币 -> 无虚假反算预览，拦截提交并给中文提示且保留草稿
    unmount();
    apiMocks.saveCarpoolMembers.mockClear();
    toastMocks.error.mockClear();
    await openPlanAndEditor();
    const nextAmountInputs = screen.getAllByPlaceholderText("¥ 0.00") as HTMLInputElement[];
    const nextWechatInputs = screen.getAllByPlaceholderText("微信号") as HTMLInputElement[];
    fireEvent.change(nextWechatInputs[0]!, { target: { value: "keep_draft_wx" } });
    fireEvent.change(nextAmountInputs[0]!, { target: { value: "80" } });

    expect(screen.getByText(/缺少 CNY\/XYZ 汇率，无法反算为 XYZ/)).toBeInTheDocument();
    expect(screen.queryByText(/≈ .* XYZ/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(apiMocks.saveCarpoolMembers).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    const [toastTitle, toastOptions] = toastMocks.error.mock.calls[0] as [string, { description?: string }];
    expect(toastTitle).toBe("还不能保存");
    expect(toastOptions.description).toMatch(/Alice.*XYZ.*汇率/);
    expect(nextAmountInputs[0]?.value).toBe("80");
    expect(nextWechatInputs[0]?.value).toBe("keep_draft_wx");

    // 改为 0 与编辑 CNY 同币种非零值均不依赖汇率，可正常保存
    fireEvent.change(nextAmountInputs[0]!, { target: { value: "0" } });
    fireEvent.change(nextAmountInputs[2]!, { target: { value: "45" } });
    expect(screen.getByText("≈ 0.00 XYZ")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(apiMocks.saveCarpoolMembers).toHaveBeenCalledTimes(1));
    const savedPayload = apiMocks.saveCarpoolMembers.mock.calls[0]?.[1] as { members: Array<Record<string, unknown>> };
    expect(savedPayload.members[0]).toMatchObject({ id: "m_xyz_null", amountCny: 0, customAmount: 0, wechat: "keep_draft_wx" });
    expect(savedPayload.members[1]).not.toHaveProperty("customAmount");
    expect(savedPayload.members[2]).toMatchObject({ id: "m_cny", amountCny: 45, customAmount: 45 });
  });
});
