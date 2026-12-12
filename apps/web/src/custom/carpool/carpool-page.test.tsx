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

const RATES_TO_CNY: Record<string, number> = { CNY: 1, USD: 7.2, EUR: 7.6 };

vi.mock("@/components/header", () => ({ Header: () => <div data-testid="header" /> }));
vi.mock("@/custom/carpool/notification-dialog", () => ({ NotificationDialog: () => null }));
vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    convert: (amount: number, from: string, to: string) =>
      (amount * (RATES_TO_CNY[from] ?? 1)) / (RATES_TO_CNY[to] ?? 1),
    error: null,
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
});
