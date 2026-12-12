// AI 中心导航入口（Cloudflare runtime 门控与多语言防溢出）及订阅详情深链集成测试。
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "@/lib/api-client";
import { assertDateOnly } from "@/lib/time/date-only";
import { Header } from "@/components/header";
import Subscriptions from "@/pages/subscriptions";
import {
  DEFAULT_SUBSCRIPTIONS_PAGE_SETTINGS,
  subscriptionFacetsQueryFixture,
  subscriptionIndexQueryFixture,
} from "@/pages/subscriptions.test-fixtures";
import { subscription } from "@/pages/subscriptions.test-support";
import type { SettingsReadModel } from "@/services/settings-service";
import type { Subscription } from "@/types/subscription";

type MockInfiniteSubscriptionsResult = {
  subscriptions: Subscription[];
  total: number;
  isPending: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  error: unknown;
  refetch: () => void;
};

type MockSubscriptionDetailResult = {
  data: Subscription | undefined;
  isPending: boolean;
  error: unknown;
};

const runtimeState = vi.hoisted(() => ({
  isCloudflareRuntime: true,
}));

const mocks = vi.hoisted(() => ({
  useSession: vi.fn(),
  signOut: vi.fn(),
  useSystemVersion: vi.fn(),
  useSystemUpdate: vi.fn(),
  useSystemUpdateStatus: vi.fn(),
  useSystemRestart: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  useInfiniteSubscriptions: vi.fn<() => MockInfiniteSubscriptionsResult>(),
  useSubscriptionIndex: vi.fn<() => ReturnType<typeof subscriptionIndexQueryFixture>>(),
  useSubscriptionFacets: vi.fn<() => ReturnType<typeof subscriptionFacetsQueryFixture>>(),
  useSubscriptionDetail: vi.fn<(id: string | null, enabled?: boolean) => MockSubscriptionDetailResult>(),
  useSettingsEnvelope: vi.fn<() => { data?: SettingsReadModel }>(),
  usePublicStatusPageStatus: vi.fn<() => { data?: { enabled: boolean }; isSuccess?: boolean }>(),
  handleEditSubscription: vi.fn(),
  handleRenewSubscription: vi.fn(),
  navLabels: {
    "nav.dashboard": "Обзор",
    "nav.subscriptions": "Подписки",
    "nav.calendar": "Календарь",
    "nav.statistics": "Статистика",
    "nav.settings": "Настройки",
  } as Record<string, string>,
}));

vi.mock("@/services/runtime", () => ({
  get renewletRuntime() {
    return runtimeState.isCloudflareRuntime ? "cloudflare" : "pocketbase";
  },
  get isCloudflareRuntime() {
    return runtimeState.isCloudflareRuntime;
  },
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: mocks.useSession,
    signOut: mocks.signOut,
  },
}));

vi.mock("@/hooks/use-system-version", () => ({
  useSystemVersion: mocks.useSystemVersion,
  useSystemUpdate: mocks.useSystemUpdate,
  useSystemUpdateStatus: mocks.useSystemUpdateStatus,
  useSystemRestart: mocks.useSystemRestart,
}));

vi.mock("@/components/ui/sonner", () => ({ toast: mocks.toast }));

vi.mock("@/lib/theme-provider", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));

vi.mock("@/i18n/I18nProvider", () => ({
  useI18n: () => ({
    locale: "zh-CN",
    t: (key: string) => {
      const messages: Record<string, string> = {
        ...mocks.navLabels,
        "header.logout": "退出登录",
        "header.toggleTheme": "切换主题",
        "common.close": "关闭",
        "common.edit": "编辑",
        "common.loading": "加载中",
        "subscription.renew": "续订",
        "subscription.detailFallbackTitle": "订阅详情",
        "subscription.detailFallbackDescription": "查看订阅详情",
        "subscription.detailDescription": "订阅详情",
        "subscription.detail.category": "分类",
        "subscription.detail.nextBilling": "下次续费",
        "subscription.detail.reminder": "提醒",
        "subscription.detail.paymentType": "续费方式",
        "subscription.detail.publicVisibility": "公开状态",
        "subscription.publicVisibilityVisible": "公开",
        "subscription.publicVisibilityHidden": "隐藏",
        "subscription.renewal.auto": "自动续费",
        "subscription.renewal.manual": "手动续费",
        "subscription.addToCalendar": "添加到日历",
        "subscriptions.allStatuses": "全部状态",
        "subscriptions.searchPlaceholder": "搜索订阅",
        "subscriptions.sort.label": "排序",
        "subscriptions.sort.default": "默认排序",
        "subscriptions.paymentTypeFilter.label": "付款方式",
        "subscriptions.paymentTypeFilter.all": "全部",
        "subscriptions.aiRecognizeAdd": "AI 识别添加",
        "subscriptions.exportMenu": "导出",
        "subscriptions.importData": "导入",
        "error.generic": "操作失败，请稍后重试",
        "error.invalidParams": "请求参数无效",
      };
      return messages[key] ?? key;
    },
    label: (value: { "zh-CN": string; "en-US": string }) => value["zh-CN"],
    formatDateOnly: (value: string) => value,
    formatCurrency: (amount: number | string, currency: string) => `${amount} ${currency}`,
    formatDateTime: (value: string) => value,
  }),
}));

vi.mock("@/hooks/use-subscriptions", () => ({
  prefetchSubscriptionDetail: vi.fn(),
  useInfiniteSubscriptions: () => mocks.useInfiniteSubscriptions(),
  useSubscriptionIndex: () => mocks.useSubscriptionIndex(),
  useSubscriptionFacets: () => mocks.useSubscriptionFacets(),
  useSubscriptionDetail: (id: string | null, enabled?: boolean) => mocks.useSubscriptionDetail(id, enabled),
}));

vi.mock("@/hooks/use-settings", () => ({
  useSettingsEnvelope: () => mocks.useSettingsEnvelope(),
  useSettings: () => ({ data: mocks.useSettingsEnvelope().data?.settings }),
}));

vi.mock("@/hooks/use-public-status-page", () => ({
  usePublicStatusPageStatus: () => mocks.usePublicStatusPageStatus(),
}));

vi.mock("@/hooks/use-exchange-rates", () => ({
  useExchangeRates: () => ({
    convert: (amount: number) => amount,
    loading: false,
    sourceDate: "2026-08-01",
  }),
}));

vi.mock("@/contexts/CustomConfigContext", () => ({
  useCustomConfigState: () => ({
    config: {
      categories: [{ id: "productivity", value: "productivity", labels: { "zh-CN": "生产力", "en-US": "Productivity" }, color: "#3b82f6" }],
      statuses: [{ id: "active", value: "active", labels: { "zh-CN": "活跃", "en-US": "Active" }, color: "#22c55e" }],
      currencies: [{ id: "usd", value: "USD", code: "USD", symbol: "$", labels: { "zh-CN": "美元", "en-US": "USD" }, enabled: true }],
      paymentMethods: [],
    },
  }),
}));

vi.mock("@/modules/subscriptions/application/use-subscription-crud", () => ({
  useSubscriptionCrud: () => ({
    editingSubscription: null,
    editingCollectionItem: null,
    editDialogOpen: false,
    resumeEdit: false,
    editRestoreFocusRef: { current: null },
    handlePauseSubscription: vi.fn(),
    cloningSubscription: null,
    cloningCollectionItem: null,
    cloneDialogOpen: false,
    renewingSubscription: null,
    renewingCollectionItem: null,
    renewDialogOpen: false,
    editDetailPending: false,
    cloneDetailPending: false,
    renewDetailPending: false,
    renewError: null,
    renewSubmitting: false,
    renewRestoreFocusRef: { current: null },
    handlePrefetchSubscription: vi.fn(),
    handleAddSubscription: vi.fn(),
    handleDeleteSubscription: vi.fn(),
    handleCloneSubscription: vi.fn(),
    handleEditSubscription: mocks.handleEditSubscription,
    handleTogglePinnedSubscription: vi.fn(),
    handleTogglePublicHiddenSubscription: vi.fn(),
    handleRenewSubscription: mocks.handleRenewSubscription,
    handleSubmitRenewSubscription: vi.fn(),
    handleRefreshRenewSubscription: vi.fn(),
    handleEditRenewSubscription: vi.fn(),
    handleSaveSubscription: vi.fn(),
    handleSaveClonedSubscription: vi.fn(),
    handleEditDialogOpenChange: vi.fn(),
    handleCloneDialogOpenChange: vi.fn(),
    handleRenewDialogOpenChange: vi.fn(),
  }),
}));

vi.mock("@/modules/subscriptions/application/use-subscription-export", () => ({
  useSubscriptionExport: () => ({
    exportToJSON: vi.fn(),
    exportToJSONWithSecrets: vi.fn(),
    exportToCSV: vi.fn(),
    exporting: false,
  }),
}));

vi.mock("@/components/add-subscription-dialog", () => ({
  AddSubscriptionDialog: () => <button type="button">Add</button>,
}));

vi.mock("@/components/edit-subscription-dialog", () => ({ EditSubscriptionDialog: () => null }));
vi.mock("@/components/subscription-dialog", () => ({ SubscriptionDialog: () => null }));
vi.mock("@/components/renew-subscription-dialog-loader", () => ({
  DeferredRenewSubscriptionDialog: () => null,
  preloadRenewSubscriptionDialog: vi.fn(),
}));
vi.mock("@/components/import-data-dialog-loader", () => ({
  DeferredImportDataDialog: () => null,
  preloadImportDataDialog: vi.fn(),
}));
vi.mock("@/components/ai-recognize-subscription-dialog-loader", () => ({
  DeferredAIRecognizeSubscriptionDialog: () => null,
  preloadAIRecognizeSubscriptionDialog: vi.fn(),
}));
vi.mock("@/components/add-to-calendar-dialog", () => ({ AddToCalendarDialog: () => null }));
vi.mock("@/components/subscription-grid", () => ({
  SubscriptionGrid: ({ subscriptions }: { subscriptions: Subscription[] }) => (
    <div data-testid="subscription-grid">{subscriptions.map((s) => s.name).join(",")}</div>
  ),
}));
vi.mock("@/components/system-update-dialog", () => ({ SystemUpdateDialog: () => null }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => false }));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}${location.hash}`}</div>;
}

function renderWithProviders(ui: ReactNode, initialEntry = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <TooltipProvider delayDuration={0}>{ui}</TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Header AI Center entry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useSession.mockReturnValue({
      data: {
        session: { expiresAt: "2026-07-01T00:00:00.000Z" },
        user: { id: "u1", email: "a@example.com", name: "Alice", role: "user", banned: false },
      },
      isPending: false,
    });
  });

  it("shows AI Center and Carpool in desktop and mobile navs on Cloudflare runtime with overflow-safe layout classes", () => {
    runtimeState.isCloudflareRuntime = true;
    renderWithProviders(<Header />);

    const desktopNav = screen.getByTestId("app-header-desktop-nav");
    const mobileNav = screen.getByTestId("app-header-mobile-nav");
    expect(desktopNav).toHaveClass("overflow-x-auto");
    expect(mobileNav).toHaveClass("overflow-x-auto");

    const desktopAiLink = within(desktopNav).getByRole("link", { name: "AI 中心" });
    const mobileAiLink = within(mobileNav).getByRole("link", { name: "AI 中心" });
    expect(desktopAiLink).toHaveAttribute("href", "/ai-center");
    expect(mobileAiLink).toHaveAttribute("href", "/ai-center");
    expect(desktopAiLink).toHaveClass("shrink-0");
    expect(mobileAiLink).toHaveClass("shrink-0", "whitespace-nowrap", "min-w-12");

    // 保留拼车入口与多语言长标签导航
    expect(within(desktopNav).getByRole("link", { name: "拼车" })).toHaveAttribute("href", "/carpool");
    expect(within(mobileNav).getByRole("link", { name: "拼车" })).toHaveAttribute("href", "/carpool");
    expect(within(desktopNav).getByRole("link", { name: "Статистика" })).toHaveClass("shrink-0");
  });

  it("hides AI Center outside Cloudflare runtime while keeping Carpool", () => {
    runtimeState.isCloudflareRuntime = false;
    renderWithProviders(<Header />);

    const desktopNav = screen.getByTestId("app-header-desktop-nav");
    const mobileNav = screen.getByTestId("app-header-mobile-nav");
    expect(within(desktopNav).queryByRole("link", { name: "AI 中心" })).not.toBeInTheDocument();
    expect(within(mobileNav).queryByRole("link", { name: "AI 中心" })).not.toBeInTheDocument();
    expect(within(desktopNav).getByRole("link", { name: "拼车" })).toBeInTheDocument();
    expect(within(mobileNav).getByRole("link", { name: "拼车" })).toBeInTheDocument();
  });
});

describe("Subscriptions AI Center deep link", () => {
  const firstPageSub = subscription({ id: "sub_page1", name: "First Page Sub" });
  const offPageSub = subscription({
    id: "sub:offpage-2",
    name: "Off-Page Claude Pro",
    autoRenew: false,
    nextBillingDate: assertDateOnly("2026-09-01"),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    runtimeState.isCloudflareRuntime = true;
    mocks.useSession.mockReturnValue({ data: { user: { id: "u1", role: "user" } }, isPending: false });
    mocks.useSettingsEnvelope.mockReturnValue({ data: DEFAULT_SUBSCRIPTIONS_PAGE_SETTINGS });
    mocks.usePublicStatusPageStatus.mockReturnValue({ data: { enabled: true }, isSuccess: true });
    mocks.useInfiniteSubscriptions.mockReturnValue({
      subscriptions: [firstPageSub],
      total: 2,
      isPending: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
      error: null,
      refetch: vi.fn(),
    });
    mocks.useSubscriptionFacets.mockReturnValue(subscriptionFacetsQueryFixture([firstPageSub]));
    mocks.useSubscriptionIndex.mockReturnValue(subscriptionIndexQueryFixture([firstPageSub]));
    mocks.useSubscriptionDetail.mockImplementation((id: string | null) => ({
      data: id === offPageSub.id ? offPageSub : id === firstPageSub.id ? firstPageSub : undefined,
      isPending: false,
      error: id && id !== offPageSub.id && id !== firstPageSub.id ? new ApiError("Subscription not found", 404) : null,
    }));
  });

  it("opens an off-page subscription detail once by ID, supports edit/renew, preserves other URL params, and does not reopen on close", async () => {
    renderWithProviders(
      <Subscriptions />,
      `/subscriptions?foo=bar&aiSubscriptionId=${encodeURIComponent(offPageSub.id)}&publicVisibility=manage#top`,
    );

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Off-Page Claude Pro")).toBeInTheDocument();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/subscriptions?foo=bar&publicVisibility=manage#top");

    // 现有续订动作可用
    fireEvent.click(within(dialog).getByRole("button", { name: "续订" }));
    expect(mocks.handleRenewSubscription).toHaveBeenCalledWith(offPageSub.id, null);

    // 关闭后不重开
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("supports triggering edit from a deep-linked subscription detail", async () => {
    renderWithProviders(<Subscriptions />, `/subscriptions?aiSubscriptionId=${encodeURIComponent(offPageSub.id)}`);

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "编辑" }));
    expect(mocks.handleEditSubscription).toHaveBeenCalledWith(offPageSub.id);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("falls back cleanly to list on invalid or missing subscription ID without opening an empty dialog", async () => {
    renderWithProviders(<Subscriptions />, "/subscriptions?aiSubscriptionId=sub_missing&keep=1");

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Subscription not found"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/subscriptions?keep=1");
    expect(screen.getByTestId("subscription-grid")).toHaveTextContent("First Page Sub");
  });

  it("rejects empty or path-traversal aiSubscriptionId safely while preserving other params", async () => {
    renderWithProviders(<Subscriptions />, "/subscriptions?aiSubscriptionId=..%2Fbad&keep=2");

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("请求参数无效"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("location-probe")).toHaveTextContent("/subscriptions?keep=2");
  });
});
