/**
 * AI 中心服务端状态查询、全量提交（revision 乐观锁 + 防双提交）与显式重载 Hook。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/components/ui/sonner";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import type { DateOnly } from "@/lib/time/date-only";
import { getProductCurrentUserId, subscribeProductSession } from "@/services/product-session";
import {
  aiCenterStateQueryKey,
  fetchAiCenterState,
  isAiCenterConflictError,
  saveAiCenterState,
  type AiCenterState,
  type AiLink,
  type AiPlanPrice,
  type AiPlatform,
  type AiSourceSubscription,
  type SaveAiCenterStateInput,
} from "./api";
import {
  buildPlanPriceOverrideMap,
  buildPlatformPlanFilterOptions,
  buildPriceTierFilterOptions,
  computeAccountsSummaryCost,
  filterAccountsByView,
  filterAiAccounts,
  isPlatformView,
  normalizePlatformOrder,
  resolveAiAccountView,
  sortAiAccounts,
  type AccountModeFilter,
  type AiCenterViewId,
  type PriceSortOrder,
} from "./ai-center-model";
import type { SidebarCounts } from "./platform-sidebar";

export const DEFAULT_CONFLICT_MESSAGE =
  "数据已被其他页面或操作更新，请先加载最新数据后再保存";

export function useCurrentUserId(): string | null {
  return useSyncExternalStore(
    subscribeProductSession,
    getProductCurrentUserId,
    () => null,
  );
}

export function getScopeLabel(view: AiCenterViewId, platforms: readonly AiPlatform[]): string {
  if (view === "all") return "全部账号";
  if (view === "carpool") return "全部拼车";
  if (view === "expiring") return "7天临期";
  if (view === "expired") return "已过期";
  return platforms.find((p) => p.id === view)?.name ?? "当前平台";
}

export function useAiCenterState(userId: string | null) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => aiCenterStateQueryKey(userId), [userId]);

  const stateQuery = useQuery({
    queryKey,
    queryFn: fetchAiCenterState,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void queryClient.invalidateQueries({ queryKey });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [queryClient, queryKey]);

  const saveMutation = useMutation({
    mutationFn: (input: SaveAiCenterStateInput) => saveAiCenterState(input),
  });

  const [pageConflictMessage, setPageConflictMessage] = useState<string | null>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const submittingRef = useRef(false);

  const state = stateQuery.data;
  const platforms = useMemo(
    () => normalizePlatformOrder(state?.platforms ?? []),
    [state?.platforms],
  );
  const links = useMemo(() => state?.links ?? [], [state?.links]);
  const subscriptions = useMemo(() => state?.subscriptions ?? [], [state?.subscriptions]);
  const planPrices = useMemo(() => state?.planPrices ?? [], [state?.planPrices]);

  const applySavedStateLocally = (
    nextPlatforms: AiPlatform[],
    nextLinks: AiLink[],
    nextRevision: number,
    nextPlanPrices?: AiPlanPrice[],
  ) => {
    const survivingPlatformIds = new Set(nextPlatforms.map((p) => p.id));
    queryClient.setQueryData<AiCenterState>(queryKey, (current) => {
      if (!current) return current;
      const resolvedPlanPrices =
        nextPlanPrices !== undefined
          ? nextPlanPrices
          : (current.planPrices ?? []).filter((item) =>
              survivingPlatformIds.has(item.platformId),
            );
      return {
        ...current,
        revision: nextRevision,
        platforms: nextPlatforms,
        links: nextLinks,
        planPrices: resolvedPlanPrices,
      };
    });
    void queryClient.invalidateQueries({ queryKey });
  };

  const commitState = async (
    input: SaveAiCenterStateInput,
    options: { successMessage: string; onConflict: (message: string) => void },
  ): Promise<{ ok: true; revision: number } | { ok: false }> => {
    if (submittingRef.current || saveMutation.isPending) return { ok: false };
    submittingRef.current = true;
    try {
      const result = await saveMutation.mutateAsync(input);
      applySavedStateLocally(input.platforms, input.links, result.revision, input.planPrices);
      setPageConflictMessage(null);
      toast.success(options.successMessage);
      return { ok: true, revision: result.revision };
    } catch (error: unknown) {
      if (isAiCenterConflictError(error)) {
        const message = error.message || DEFAULT_CONFLICT_MESSAGE;
        options.onConflict(message);
        toast.error("保存冲突", { description: message });
        return { ok: false };
      }
      toast.error("保存失败", {
        description: error instanceof Error ? error.message : "请稍后重试",
      });
      return { ok: false };
    } finally {
      submittingRef.current = false;
    }
  };

  const fetchAndSyncLatest = async (): Promise<AiCenterState | null> => {
    if (reloadingLatest) return null;
    setReloadingLatest(true);
    try {
      const latest = await fetchAiCenterState();
      queryClient.setQueryData(queryKey, latest);
      setPageConflictMessage(null);
      return latest;
    } catch (error: unknown) {
      toast.error("刷新失败", {
        description: error instanceof Error ? error.message : "请稍后重试",
      });
      return null;
    } finally {
      setReloadingLatest(false);
    }
  };

  return {
    stateQuery,
    state,
    platforms,
    links,
    subscriptions,
    planPrices,
    saving: saveMutation.isPending,
    pageConflictMessage,
    setPageConflictMessage,
    reloadingLatest,
    commitState,
    fetchAndSyncLatest,
  };
}

export interface UseAiCenterDerivedViewParams {
  platforms: readonly AiPlatform[];
  links: readonly AiLink[];
  subscriptions: readonly AiSourceSubscription[];
  planPrices: readonly AiPlanPrice[];
  today: DateOnly | string;
  exchange: CarpoolCurrencyRates;
  activeView: AiCenterViewId;
  privacyMode: boolean;
  searchQuery: string;
  modeFilter: AccountModeFilter;
  planFilter: string;
  priceTierFilter: string;
  priceSortOrder: PriceSortOrder;
}

/** 计算派生账号视图、侧栏计数、动态套餐/标价档选项、组合筛选结果与实时费用汇总。 */
export function useAiCenterDerivedView({
  platforms,
  links,
  subscriptions,
  planPrices,
  today,
  exchange,
  activeView,
  privacyMode,
  searchQuery,
  modeFilter,
  planFilter,
  priceTierFilter,
  priceSortOrder,
}: UseAiCenterDerivedViewParams) {
  const onPlatformView = isPlatformView(activeView);
  const platformById = useMemo(
    () => new Map(platforms.map((platform) => [platform.id, platform])),
    [platforms],
  );
  const subscriptionById = useMemo(
    () => new Map(subscriptions.map((sub) => [sub.id, sub])),
    [subscriptions],
  );
  const planPriceOverrideMap = useMemo(
    () => buildPlanPriceOverrideMap(planPrices),
    [planPrices],
  );

  const allAccounts = useMemo(() => {
    const resolved = [];
    for (const link of links) {
      const sub = subscriptionById.get(link.subscriptionId);
      if (!sub) continue;
      resolved.push(
        resolveAiAccountView(
          link,
          sub,
          platformById.get(link.platformId),
          today,
          planPriceOverrideMap,
        ),
      );
    }
    return sortAiAccounts(resolved, priceSortOrder);
  }, [links, planPriceOverrideMap, platformById, priceSortOrder, subscriptionById, today]);

  const unlinkedSubscriptions = useMemo(() => {
    const linkedIds = new Set(links.map((l) => l.subscriptionId));
    return subscriptions.filter((sub) => !linkedIds.has(sub.id));
  }, [links, subscriptions]);

  const sidebarCounts: SidebarCounts = useMemo(() => {
    const byPlatform: Record<string, number> = {};
    for (const platform of platforms) {
      byPlatform[platform.id] = 0;
    }
    let carpool = 0;
    let expiring = 0;
    let expired = 0;
    for (const account of allAccounts) {
      byPlatform[account.platformId] = (byPlatform[account.platformId] ?? 0) + 1;
      if (account.isCarpoolActive) carpool += 1;
      if (account.isExpiringSoon) expiring += 1;
      if (account.effectiveStatus === "expired") expired += 1;
    }
    return { all: allAccounts.length, carpool, expiring, expired, byPlatform };
  }, [allAccounts, platforms]);

  const scopeAccounts = useMemo(
    () => filterAccountsByView(allAccounts, activeView),
    [activeView, allAccounts],
  );

  const platformPlanOptions = useMemo(
    () => (onPlatformView ? buildPlatformPlanFilterOptions(scopeAccounts, privacyMode) : []),
    [onPlatformView, privacyMode, scopeAccounts],
  );

  const priceTierOptions = useMemo(
    () => (!onPlatformView ? buildPriceTierFilterOptions(scopeAccounts) : []),
    [onPlatformView, scopeAccounts],
  );

  // 修改套餐或标价后若旧筛选值已不存在于当前范围，立即回落到 all，避免筛选卡死。
  const effectivePlanFilter =
    onPlatformView &&
    planFilter !== "all" &&
    platformPlanOptions.some((opt) => opt.value === planFilter)
      ? planFilter
      : "all";

  const effectivePriceTierFilter =
    !onPlatformView &&
    priceTierFilter !== "all" &&
    priceTierOptions.some((opt) => opt.value === priceTierFilter)
      ? priceTierFilter
      : "all";

  const effectiveSearchQuery = privacyMode ? "" : searchQuery;

  const filteredAccounts = useMemo(
    () =>
      filterAiAccounts(allAccounts, {
        view: activeView,
        modeFilter,
        searchQuery: effectiveSearchQuery,
        planFilter: effectivePlanFilter,
        priceTierFilter: effectivePriceTierFilter,
      }),
    [
      activeView,
      allAccounts,
      effectivePlanFilter,
      effectivePriceTierFilter,
      effectiveSearchQuery,
      modeFilter,
    ],
  );

  const scopeSummary = useMemo(
    () => computeAccountsSummaryCost(scopeAccounts, exchange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeAccounts, exchange.rates, exchange.convert],
  );

  const filteredSummary = useMemo(
    () => computeAccountsSummaryCost(filteredAccounts, exchange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filteredAccounts, exchange.rates, exchange.convert],
  );

  const hasSearch = effectiveSearchQuery.trim().length > 0;
  const hasActiveNonSearchFilters =
    modeFilter !== "all" || effectivePlanFilter !== "all" || effectivePriceTierFilter !== "all";

  return {
    onPlatformView,
    activePlatform: onPlatformView ? (platformById.get(activeView) ?? null) : null,
    allAccounts,
    unlinkedSubscriptions,
    sidebarCounts,
    platformPlanOptions,
    priceTierOptions,
    effectivePlanFilter,
    effectivePriceTierFilter,
    effectiveSearchQuery,
    filteredAccounts,
    scopeSummary,
    filteredSummary,
    hasActiveNonSearchFilters,
    isFiltered: hasSearch || hasActiveNonSearchFilters,
    showPlatformTag: !onPlatformView,
  };
}
