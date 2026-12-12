// 拼车深链解析、自动进入计划定位车辆、失效/不匹配回退及草稿保护定向测试。
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CarpoolApiError,
  type CarpoolPlanDetail,
  type CarpoolPlanSummary,
  type CarpoolSubscription,
} from "@/custom/carpool/api";
import {
  isCarpoolPlanNotFoundError,
  parseCarpoolDeepLink,
  stripCarpoolDeepLinkSearch,
} from "@/custom/carpool/carpool-deep-link";
import CarpoolPage from "@/custom/carpool/carpool-page";

const apiMocks = vi.hoisted(() => ({
  fetchCarpoolPlans: vi.fn(),
  fetchCarpoolPlanDetail: vi.fn(),
  fetchCarpoolSubscriptions: vi.fn(),
  saveCarpoolMembers: vi.fn(),
  renewCarpoolMember: vi.fn(),
  addSubscriptionToPlan: vi.fn(),
  removeSubscriptionFromPlan: vi.fn(),
  deleteCarpoolPlan: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/components/header", () => ({ Header: () => <div data-testid="header" /> }));
vi.mock("@/custom/carpool/notification-dialog", () => ({ NotificationDialog: () => null }));
vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    rates: { USD: 1, CNY: 7.2 },
    convert: (amount: number, from: string, to: string) => {
      if (from === to) return amount;
      if (from === "USD" && to === "CNY") return amount * 7.2;
      if (from === "CNY" && to === "USD") return amount / 7.2;
      return amount;
    },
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
  addSubscriptionToPlan: apiMocks.addSubscriptionToPlan,
  removeSubscriptionFromPlan: apiMocks.removeSubscriptionFromPlan,
  deleteCarpoolPlan: apiMocks.deleteCarpoolPlan,
}));

const V1 = "2026-08-17T00:00:00.000Z";
const V2 = "2026-08-17T00:05:00.000Z";

function makeSub(id: string, name: string, overrides: Partial<CarpoolSubscription> = {}): CarpoolSubscription {
  return {
    id,
    name,
    logo: null,
    price: 20,
    currency: "CNY",
    status: "active",
    nextBillingDate: "2026-09-15",
    updatedAt: V1,
    account: `${id}@example.com`,
    cardLast4: "4242",
    enabled: true,
    splitMode: "custom",
    yourShare: 10,
    members: [],
    ...overrides,
  };
}

function makePlan(id: string, name: string, subscriptions: CarpoolSubscription[]): CarpoolPlanDetail {
  return {
    id,
    name,
    stats: {
      totalCars: subscriptions.length,
      activeCars: subscriptions.length,
      emptyCars: 0,
      receivableByCurrency: { CNY: 10 },
    },
    subscriptions,
  };
}

function LocationProbe({
  onNavigateReady,
}: {
  onNavigateReady?: ((nav: ReturnType<typeof useNavigate>) => void) | undefined;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  onNavigateReady?.(navigate);
  return <div data-testid="location-probe">{`${location.pathname}${location.search}${location.hash}`}</div>;
}

function renderRoutedCarpool(initialEntry: string, onNavigateReady?: (nav: ReturnType<typeof useNavigate>) => void) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe onNavigateReady={onNavigateReady} />
        <CarpoolPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient };
}

describe("carpool deep-link helpers", () => {
  it("parses valid, encoded, missing, and malformed deep-link params safely", () => {
    expect(parseCarpoolDeepLink("")).toEqual({ kind: "none" });
    expect(parseCarpoolDeepLink("?foo=bar")).toEqual({ kind: "none" });
    expect(parseCarpoolDeepLink("?planId=plan%3A1&subscriptionId=sub%3A2")).toEqual({
      kind: "plan",
      planId: "plan:1",
      subscriptionId: "sub:2",
      invalidSubscriptionParam: false,
    });
    expect(parseCarpoolDeepLink("?planId=plan_1")).toEqual({
      kind: "plan",
      planId: "plan_1",
      subscriptionId: null,
      invalidSubscriptionParam: false,
    });
    expect(parseCarpoolDeepLink("?subscriptionId=sub_1")).toEqual({
      kind: "invalid",
      reason: "missing_plan",
    });
    expect(parseCarpoolDeepLink("?planId=..%2Fsecret&subscriptionId=sub_1")).toEqual({
      kind: "invalid",
      reason: "invalid_plan",
    });
    expect(parseCarpoolDeepLink("?planId=plan_1&subscriptionId=bad%2Fid")).toEqual({
      kind: "plan",
      planId: "plan_1",
      subscriptionId: null,
      invalidSubscriptionParam: true,
    });
  });

  it("strips only planId and subscriptionId while preserving other query parameters", () => {
    expect(stripCarpoolDeepLinkSearch("?planId=p1&subscriptionId=s1&keep=yes&tag=a")).toBe("?keep=yes&tag=a");
    expect(stripCarpoolDeepLinkSearch("?planId=p1&subscriptionId=s1")).toBe("");
    expect(isCarpoolPlanNotFoundError(new CarpoolApiError("Not found", 404))).toBe(true);
    expect(isCarpoolPlanNotFoundError(new CarpoolApiError("Server error", 500))).toBe(false);
  });
});

describe("CarpoolPage deep links", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const subA = makeSub("sub_a", "Claude Team");
    const subB = makeSub("sub_b", "ChatGPT Team");
    const plan1 = makePlan("plan_1", "AI 拼车计划", [subA, subB]);
    const summary: CarpoolPlanSummary = { id: plan1.id, name: plan1.name, stats: plan1.stats };
    apiMocks.fetchCarpoolPlans.mockResolvedValue([summary]);
    apiMocks.fetchCarpoolSubscriptions.mockResolvedValue([subA, subB]);
    apiMocks.fetchCarpoolPlanDetail.mockImplementation((id: string) =>
      Promise.resolve(id === "plan_1" ? plan1 : null),
    );
  });

  it("auto-enters plan, highlights target car, opens editor once, preserves other URL params, and allows one-click reopen after close", async () => {
    renderRoutedCarpool("/carpool?planId=plan_1&subscriptionId=sub_b&keep=1#section");

    expect(await screen.findByText("管理拼车 · ChatGPT Team")).toBeInTheDocument();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/carpool?keep=1#section");

    const highlightedCard = screen.getByText("ChatGPT Team").closest("[data-deep-link-target='true']");
    expect(highlightedCard).not.toBeNull();
    expect(screen.getByText("已定位到目标车辆：ChatGPT Team")).toBeInTheDocument();

    // 关闭编辑器后不自动重开，但可从定位条一键再次打开
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("管理拼车 · ChatGPT Team")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "打开拼车管理" }));
    expect(await screen.findByText("管理拼车 · ChatGPT Team")).toBeInTheDocument();

    // 关闭并返回列表后不会反弹回计划详情
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "返回计划列表" }));
    expect(await screen.findByRole("button", { name: "进入" })).toBeInTheDocument();
    expect(apiMocks.saveCarpoolMembers).not.toHaveBeenCalled();
    expect(apiMocks.addSubscriptionToPlan).not.toHaveBeenCalled();
  });

  it("protects unsaved editor draft from background refresh and from incoming deep links", async () => {
    const navHolder: { current: ReturnType<typeof useNavigate> | null } = { current: null };
    const { queryClient } = renderRoutedCarpool("/carpool?planId=plan_1&subscriptionId=sub_b", (n) => {
      navHolder.current = n;
    });

    await screen.findByText("管理拼车 · ChatGPT Team");
    const accountInput = screen.getByPlaceholderText("例如：共享的 GPT 账号 / 登录邮箱") as HTMLInputElement;
    fireEvent.change(accountInput, { target: { value: "unsaved-draft@example.com" } });

    // 后台刷新不得重置草稿
    const refreshed = makePlan("plan_1", "AI 拼车计划", [
      makeSub("sub_a", "Claude Team"),
      makeSub("sub_b", "ChatGPT Team", { updatedAt: V2, account: "server-v2@example.com" }),
    ]);
    apiMocks.fetchCarpoolPlanDetail.mockResolvedValue(refreshed);
    await queryClient.invalidateQueries({ queryKey: ["carpool", "plan", "plan_1"] });
    await waitFor(() => expect(apiMocks.fetchCarpoolPlanDetail).toHaveBeenCalledTimes(2));
    expect(accountInput.value).toBe("unsaved-draft@example.com");

    // 编辑期间新深链到来不得切换计划或覆盖草稿
    void navHolder.current?.("/carpool?planId=plan_2&subscriptionId=sub_a");
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining("已保留草稿")));
    expect(screen.getByText("管理拼车 · ChatGPT Team")).toBeInTheDocument();
    expect(accountInput.value).toBe("unsaved-draft@example.com");
    expect(apiMocks.saveCarpoolMembers).not.toHaveBeenCalled();
  });

  it("handles mismatched subscriptionId safely without opening editor or writing, and allows returning to list", async () => {
    renderRoutedCarpool("/carpool?planId=plan_1&subscriptionId=sub_missing");

    expect(await screen.findByRole("alert")).toHaveTextContent("未在该计划中找到目标订阅");
    expect(screen.queryByText(/管理拼车/)).not.toBeInTheDocument();
    expect(apiMocks.saveCarpoolMembers).not.toHaveBeenCalled();
    expect(apiMocks.addSubscriptionToPlan).not.toHaveBeenCalled();

    const backButtons = screen.getAllByRole("button", { name: "返回计划列表" });
    fireEvent.click(backButtons[backButtons.length - 1]!);
    expect(await screen.findByRole("button", { name: "进入" })).toBeInTheDocument();
  });

  it("handles missing or 404 planId safely and allows returning to list", async () => {
    apiMocks.fetchCarpoolPlanDetail.mockRejectedValueOnce(new CarpoolApiError("Not found", 404));
    renderRoutedCarpool("/carpool?planId=plan_deleted&subscriptionId=sub_b");

    expect(await screen.findByRole("alert")).toHaveTextContent("计划不存在或已被删除");
    expect(screen.queryByText(/管理拼车/)).not.toBeInTheDocument();
    expect(apiMocks.saveCarpoolMembers).not.toHaveBeenCalled();

    const backButtons = screen.getAllByRole("button", { name: "返回计划列表" });
    fireEvent.click(backButtons[backButtons.length - 1]!);
    expect(await screen.findByRole("button", { name: "进入" })).toBeInTheDocument();
  });

  it("stays on plan list with a warning when planId is missing or invalid", async () => {
    renderRoutedCarpool("/carpool?subscriptionId=sub_b&keep=ok");

    expect(await screen.findByRole("alert")).toHaveTextContent("拼车跳转缺少计划标识");
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/carpool?keep=ok");
    expect(apiMocks.fetchCarpoolPlanDetail).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "进入" })).toBeInTheDocument();
  });

  it("keeps working when rendered without a Router", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CarpoolPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("button", { name: "进入" })).toBeInTheDocument();
  });
});
