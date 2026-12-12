/**
 * AI 中心页面（/ai-center，默认导出）。
 *
 * 架构与约束：
 * - 自己渲染全站 <Header />，布局参考拼车页并适配浅深主题。
 * - 桌面左侧 sticky 平台侧栏 + 快捷筛选（全部拼车 / 7天临期 / 已过期），手机顶部下拉切换平台。
 * - React Query 缓存与上次所选平台均按当前登录用户隔离，不本地持久化明文隐私。
 * - 切回页面 / 窗口重新聚焦自动刷新，确保拼车与订阅页改动及时同步。
 * - 409 乐观锁冲突保留草稿并提供显式重载；写入使用 ref + mutation 双重防双提交。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Header } from "@/components/header";
import { toast } from "@/components/ui/sonner";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import { useExchangeRates } from "@/hooks/use-exchange-rates";
import { useSettings } from "@/hooks/use-settings";
import { useZonedToday } from "@/hooks/use-zoned-today";
import { getProductCurrentUserId, subscribeProductSession } from "@/services/product-session";
import {
  aiCenterStateQueryKey,
  fetchAiCenterState,
  isAiCenterConflictError,
  saveAiCenterState,
  type AiCenterState,
  type AiLink,
  type AiPlatform,
  type SaveAiCenterStateInput,
} from "./api";
import {
  computeAccountsSummaryCost,
  filterAccountsByView,
  filterAiAccounts,
  isAiLinkDraftDirty,
  normalizePlatformOrder,
  readLastSelectedView,
  resolveAiAccountView,
  resolveValidViewId,
  sortAiAccounts,
  toAiLinkDraft,
  validateAndBuildAiLink,
  writeLastSelectedView,
  type AccountModeFilter,
  type AiCenterViewId,
  type AiLinkDraft,
} from "./ai-center-model";
import {
  runAddPlatform,
  runDeletePlatform,
  runMovePlatform,
  runRenamePlatform,
  runTogglePinPlatform,
} from "./use-ai-center-platform-actions";
import { AccountRow } from "./account-row";
import {
  AiCenterConflictBanner,
  AiCenterEmptyState,
  AiCenterErrorState,
  AiCenterFilteredEmptyState,
  AiCenterHeaderBar,
  AiCenterSearchToolbar,
  UnsavedDraftGuardBanner,
} from "./ai-center-toolbar";
import { CostSummaryBar } from "./cost-summary-bar";
import { LinkSubscriptionsDialog } from "./link-subscriptions-dialog";
import {
  MobilePlatformBar,
  PlatformManageDialog,
  PlatformSidebar,
  type SidebarCounts,
} from "./platform-sidebar";

const DEFAULT_CONFLICT_MESSAGE = "数据已被其他页面或操作更新，请先加载最新数据后再保存";

interface EditingAccountSession {
  subscriptionId: string;
  revision: number;
  initialDraft: AiLinkDraft;
  draft: AiLinkDraft;
}

type PendingDraftAction =
  | { type: "switch-view"; view: AiCenterViewId }
  | { type: "lookup"; query: string }
  | { type: "edit-other"; subscriptionId: string }
  | { type: "collapse-row"; subscriptionId: string }
  | { type: "cancel-edit" };

function useCurrentUserId(): string | null {
  return useSyncExternalStore(
    subscribeProductSession,
    getProductCurrentUserId,
    () => null,
  );
}

function getScopeLabel(view: AiCenterViewId, platforms: readonly AiPlatform[]): string {
  if (view === "all") return "全部账号";
  if (view === "carpool") return "全部拼车";
  if (view === "expiring") return "7天临期";
  if (view === "expired") return "已过期";
  return platforms.find((p) => p.id === view)?.name ?? "当前平台";
}

export default function AiCenterPage() {
  const queryClient = useQueryClient();
  const userId = useCurrentUserId();
  const { data: settings } = useSettings();
  const timeZone = settings?.timezone ?? "UTC";
  const today = useZonedToday(timeZone);
  const { rates, convert, error: ratesError } = useExchangeRates();
  const exchange: CarpoolCurrencyRates = { rates, convert };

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

  const [selectedView, setSelectedView] = useState<AiCenterViewId>(
    () => readLastSelectedView(userId) ?? "all",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [searchAllPlatforms, setSearchAllPlatforms] = useState(true);
  const [modeFilter, setModeFilter] = useState<AccountModeFilter>("all");
  const [privacyMode, setPrivacyMode] = useState(false);
  const [expandedSubId, setExpandedSubId] = useState<string | null>(null);

  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkDialogRevision, setLinkDialogRevision] = useState<number | null>(null);
  const [linkConflictMessage, setLinkConflictMessage] = useState<string | null>(null);

  const [manageDialogOpen, setManageDialogOpen] = useState(false);
  const [manageConflictMessage, setManageConflictMessage] = useState<string | null>(null);

  const [editingAccount, setEditingAccount] = useState<EditingAccountSession | null>(null);
  const [editConflictMessage, setEditConflictMessage] = useState<string | null>(null);
  const [pendingDraftAction, setPendingDraftAction] = useState<PendingDraftAction | null>(null);

  const [pageConflictMessage, setPageConflictMessage] = useState<string | null>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const submittingRef = useRef(false);

  const hasUnsavedDraft = Boolean(
    editingAccount && isAiLinkDraftDirty(editingAccount.draft, editingAccount.initialDraft),
  );

  useEffect(() => {
    if (!hasUnsavedDraft) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsavedDraft]);

  // 切换登录用户时，恢复对应用户的上次视图并清理内存态隐私与草稿。
  useEffect(() => {
    setSelectedView(readLastSelectedView(userId) ?? "all");
    setSearchQuery("");
    setModeFilter("all");
    setExpandedSubId(null);
    setEditingAccount(null);
    setEditConflictMessage(null);
    setPendingDraftAction(null);
    setLinkDialogOpen(false);
    setLinkConflictMessage(null);
    setManageDialogOpen(false);
    setManageConflictMessage(null);
    setPageConflictMessage(null);
  }, [userId]);

  const saveMutation = useMutation({
    mutationFn: (input: SaveAiCenterStateInput) => saveAiCenterState(input),
  });

  const state = stateQuery.data;
  const platforms = useMemo(
    () => normalizePlatformOrder(state?.platforms ?? []),
    [state?.platforms],
  );
  const links = useMemo(() => state?.links ?? [], [state?.links]);
  const subscriptions = useMemo(() => state?.subscriptions ?? [], [state?.subscriptions]);

  const activeView = useMemo(
    () => resolveValidViewId(selectedView, platforms),
    [platforms, selectedView],
  );

  const applyViewSelection = (view: AiCenterViewId) => {
    setSelectedView(view);
    writeLastSelectedView(userId, view);
    // 切换平台或快捷筛选时清理全局搜索与冲突的自用/拼车过滤，确保看到目标视图下的全部账号。
    setSearchQuery("");
    setModeFilter("all");
  };

  const handleSelectView = (view: AiCenterViewId) => {
    if (hasUnsavedDraft && view !== activeView) {
      setPendingDraftAction({ type: "switch-view", view });
      return;
    }
    setPendingDraftAction(null);
    applyViewSelection(view);
  };

  const applyLookupQuery = (query: string) => {
    if (privacyMode) return;
    setSearchQuery(query);
    setSearchAllPlatforms(true);
    // 卡号反查应覆盖自用与拼车全部账号，清除原有用途限制。
    setModeFilter("all");
  };

  const handleLookupQuery = (query: string) => {
    if (privacyMode) return;
    if (hasUnsavedDraft) {
      setPendingDraftAction({ type: "lookup", query });
      return;
    }
    setPendingDraftAction(null);
    applyLookupQuery(query);
  };

  const handleTogglePrivacy = () => {
    setPrivacyMode((prev) => {
      const next = !prev;
      if (next) {
        setSearchQuery("");
        setPendingDraftAction(null);
      }
      return next;
    });
  };

  const platformById = useMemo(
    () => new Map(platforms.map((platform) => [platform.id, platform])),
    [platforms],
  );
  const subscriptionById = useMemo(
    () => new Map(subscriptions.map((sub) => [sub.id, sub])),
    [subscriptions],
  );

  const allAccounts = useMemo(() => {
    const resolved = [];
    for (const link of links) {
      const sub = subscriptionById.get(link.subscriptionId);
      if (!sub) continue;
      resolved.push(resolveAiAccountView(link, sub, platformById.get(link.platformId), today));
    }
    return sortAiAccounts(resolved);
  }, [links, platformById, subscriptionById, today]);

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

  const effectiveSearchQuery = privacyMode ? "" : searchQuery;

  const filteredAccounts = useMemo(
    () =>
      filterAiAccounts(allAccounts, {
        view: activeView,
        modeFilter,
        searchQuery: effectiveSearchQuery,
        searchAllPlatforms,
      }),
    [activeView, allAccounts, effectiveSearchQuery, modeFilter, searchAllPlatforms],
  );

  const scopeSummary = useMemo(
    () => computeAccountsSummaryCost(scopeAccounts, exchange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeAccounts, rates, convert],
  );

  const filteredSummary = useMemo(
    () => computeAccountsSummaryCost(filteredAccounts, exchange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filteredAccounts, rates, convert],
  );

  const hasSearch = effectiveSearchQuery.trim().length > 0;
  const isFiltered = hasSearch || modeFilter !== "all";
  const showPlatformTag =
    activeView === "all" ||
    activeView === "carpool" ||
    activeView === "expiring" ||
    activeView === "expired" ||
    (hasSearch && searchAllPlatforms);

  const applySavedStateLocally = (
    nextPlatforms: AiPlatform[],
    nextLinks: AiLink[],
    nextRevision: number,
  ) => {
    queryClient.setQueryData<AiCenterState>(queryKey, (current) =>
      current
        ? { ...current, revision: nextRevision, platforms: nextPlatforms, links: nextLinks }
        : current,
    );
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
      applySavedStateLocally(input.platforms, input.links, result.revision);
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

  const reloadLatestState = async (context: "edit" | "link" | "manage" | "page") => {
    if (reloadingLatest) return;
    setReloadingLatest(true);
    try {
      const latest = await fetchAiCenterState();
      queryClient.setQueryData(queryKey, latest);
      setPageConflictMessage(null);

      if (context === "edit" && editingAccount) {
        const latestLink = latest.links.find((l) => l.subscriptionId === editingAccount.subscriptionId);
        if (!latestLink) {
          setEditingAccount(null);
          setEditConflictMessage(null);
          toast.error("账号已不在 AI 中心", { description: "该账号已被其他操作移出，已退出编辑。" });
          return;
        }
        const latestDraft = toAiLinkDraft(latestLink);
        setEditingAccount({
          subscriptionId: latestLink.subscriptionId,
          revision: latest.revision,
          initialDraft: latestDraft,
          draft: latestDraft,
        });
        setEditConflictMessage(null);
        setPendingDraftAction(null);
      }

      if (context === "link") {
        setLinkDialogRevision(latest.revision);
        setLinkConflictMessage(null);
      }
      if (context === "manage") {
        setManageConflictMessage(null);
      }
      toast.success("已加载最新数据");
    } catch (error: unknown) {
      toast.error("刷新失败", {
        description: error instanceof Error ? error.message : "请稍后重试",
      });
    } finally {
      setReloadingLatest(false);
    }
  };

  const openEditSession = (subscriptionId: string) => {
    if (!state || privacyMode) return;
    const link = links.find((l) => l.subscriptionId === subscriptionId);
    if (!link) return;
    const draft = toAiLinkDraft(link);
    setExpandedSubId(subscriptionId);
    setEditingAccount({ subscriptionId, revision: state.revision, initialDraft: draft, draft });
    setEditConflictMessage(null);
    setPendingDraftAction(null);
  };

  const startEditingAccount = (subscriptionId: string) => {
    if (!state || privacyMode) return;
    if (hasUnsavedDraft && editingAccount?.subscriptionId !== subscriptionId) {
      setPendingDraftAction({ type: "edit-other", subscriptionId });
      return;
    }
    openEditSession(subscriptionId);
  };

  const handleToggleExpand = (subscriptionId: string) => {
    const isCollapsing = expandedSubId === subscriptionId;
    if (isCollapsing && editingAccount?.subscriptionId === subscriptionId && hasUnsavedDraft) {
      setPendingDraftAction({ type: "collapse-row", subscriptionId });
      return;
    }
    setExpandedSubId(isCollapsing ? null : subscriptionId);
  };

  const handleCancelEdit = () => {
    if (hasUnsavedDraft) {
      setPendingDraftAction({ type: "cancel-edit" });
      return;
    }
    setEditingAccount(null);
    setEditConflictMessage(null);
    setPendingDraftAction(null);
  };

  const confirmDiscardAndContinue = () => {
    const action = pendingDraftAction;
    setEditingAccount(null);
    setEditConflictMessage(null);
    setPendingDraftAction(null);
    if (!action) return;
    if (action.type === "switch-view") {
      applyViewSelection(action.view);
    } else if (action.type === "lookup") {
      applyLookupQuery(action.query);
    } else if (action.type === "edit-other") {
      openEditSession(action.subscriptionId);
    } else if (action.type === "collapse-row") {
      setExpandedSubId((prev) => (prev === action.subscriptionId ? null : prev));
    }
  };

  const saveEditingAccount = async () => {
    if (!state || !editingAccount || privacyMode) return;
    const validPlatformIds = new Set(platforms.map((p) => p.id));
    const validated = validateAndBuildAiLink(editingAccount.draft, validPlatformIds);
    if (!validated.ok) {
      toast.error("无法保存", { description: validated.message });
      return;
    }
    const nextLinks = links.map((item) =>
      item.subscriptionId === validated.link.subscriptionId ? validated.link : item,
    );
    const res = await commitState(
      { revision: editingAccount.revision, platforms, links: nextLinks },
      { successMessage: "已保存账号明细", onConflict: (msg) => setEditConflictMessage(msg) },
    );
    if (res.ok) {
      setEditingAccount(null);
      setEditConflictMessage(null);
      setPendingDraftAction(null);
    }
  };

  const unlinkAccount = async (subscriptionId: string) => {
    if (!state) return;
    const nextLinks = links.filter((l) => l.subscriptionId !== subscriptionId);
    const res = await commitState(
      { revision: state.revision, platforms, links: nextLinks },
      { successMessage: "已从 AI 中心移出", onConflict: (msg) => setPageConflictMessage(msg) },
    );
    if (res.ok) {
      if (expandedSubId === subscriptionId) setExpandedSubId(null);
      if (editingAccount?.subscriptionId === subscriptionId) {
        setEditingAccount(null);
        setEditConflictMessage(null);
      }
    }
  };

  const openLinkDialog = () => {
    setLinkDialogRevision(state?.revision ?? 0);
    setLinkConflictMessage(null);
    setLinkDialogOpen(true);
  };

  const handleCommitNewLinks = async (newLinks: AiLink[]): Promise<boolean> => {
    if (!state || newLinks.length === 0) return false;
    const existingIds = new Set(links.map((l) => l.subscriptionId));
    const toAppend = newLinks.filter((l) => !existingIds.has(l.subscriptionId));
    if (toAppend.length === 0) return true;

    const revision = linkDialogRevision ?? state.revision;
    const res = await commitState(
      { revision, platforms, links: [...links, ...toAppend] },
      {
        successMessage: `已关联 ${toAppend.length} 个订阅`,
        onConflict: (msg) => setLinkConflictMessage(msg),
      },
    );
    if (res.ok) {
      setLinkDialogRevision(res.revision);
      setLinkConflictMessage(null);
    }
    return res.ok;
  };

  const getPlatformActionCtx = () => ({
    revision: state?.revision,
    platforms,
    links,
    activeView,
    commitState,
    onConflict: (msg: string) => setManageConflictMessage(msg),
    onResetToAll: () => handleSelectView("all"),
  });

  const scopeLabel = getScopeLabel(activeView, platforms);

  return (
    <>
      <Header />
      <main className="app-main mx-auto max-w-7xl overflow-x-clip px-3 pb-20 sm:px-4 lg:px-6">
        {stateQuery.isPending ? (
          <div className="flex items-center justify-center py-24 text-muted-foreground">
            <Loader2 className="mr-2 h-5 w-5 animate-spin" />
            <span>正在加载 AI 中心…</span>
          </div>
        ) : stateQuery.isError ? (
          <AiCenterErrorState
            message={
              stateQuery.error instanceof Error ? stateQuery.error.message : "网络或服务异常，请重试"
            }
            onRetry={() => void stateQuery.refetch()}
          />
        ) : (
          <div className="mt-2 space-y-4 lg:grid lg:grid-cols-[240px_minmax(0,1fr)] lg:items-start lg:gap-6 lg:space-y-0">
            <PlatformSidebar
              platforms={platforms}
              activeView={activeView}
              counts={sidebarCounts}
              onSelectView={handleSelectView}
              onOpenManage={() => {
                setManageConflictMessage(null);
                setManageDialogOpen(true);
              }}
            />

            <div className="min-w-0 space-y-2.5 sm:space-y-3.5">
              <AiCenterHeaderBar
                privacyMode={privacyMode}
                onTogglePrivacy={handleTogglePrivacy}
                isFetching={stateQuery.isFetching}
                onRefresh={() => void stateQuery.refetch()}
                unlinkedCount={unlinkedSubscriptions.length}
                onOpenLinkDialog={openLinkDialog}
              />

              <MobilePlatformBar
                platforms={platforms}
                activeView={activeView}
                counts={sidebarCounts}
                onSelectView={handleSelectView}
                onOpenManage={() => {
                  setManageConflictMessage(null);
                  setManageDialogOpen(true);
                }}
              />

              {pageConflictMessage ? (
                <AiCenterConflictBanner
                  message={pageConflictMessage}
                  reloading={reloadingLatest}
                  onReload={() => void reloadLatestState("page")}
                />
              ) : null}

              {allAccounts.length === 0 ? (
                <AiCenterEmptyState
                  unlinkedCount={unlinkedSubscriptions.length}
                  onOpenLinkDialog={openLinkDialog}
                />
              ) : (
                <>
                  <CostSummaryBar
                    scopeLabel={scopeLabel}
                    scopeSummary={scopeSummary}
                    filteredSummary={filteredSummary}
                    isFiltered={isFiltered}
                    ratesError={ratesError}
                  />

                  <AiCenterSearchToolbar
                    searchQuery={effectiveSearchQuery}
                    onSearchChange={setSearchQuery}
                    searchAllPlatforms={searchAllPlatforms}
                    onToggleSearchScope={() => setSearchAllPlatforms((prev) => !prev)}
                    modeFilter={modeFilter}
                    onModeFilterChange={setModeFilter}
                    activeView={activeView}
                    scopeLabel={scopeLabel}
                    matchedCount={filteredAccounts.length}
                    privacyMode={privacyMode}
                    onExitPrivacyMode={() => setPrivacyMode(false)}
                  />

                  {pendingDraftAction && hasUnsavedDraft ? (
                    <UnsavedDraftGuardBanner
                      message="当前账号有未保存的编辑草稿，继续操作将丢失修改。"
                      confirmLabel="放弃草稿并继续"
                      onKeepEditing={() => {
                        setPendingDraftAction(null);
                        if (editingAccount) setExpandedSubId(editingAccount.subscriptionId);
                      }}
                      onDiscardAndContinue={confirmDiscardAndContinue}
                    />
                  ) : hasUnsavedDraft &&
                    editingAccount &&
                    !filteredAccounts.some((a) => a.subscriptionId === editingAccount.subscriptionId) ? (
                    <UnsavedDraftGuardBanner
                      message="当前有未保存的账号编辑草稿（已被当前筛选隐藏）。"
                      confirmLabel="放弃草稿"
                      onKeepEditing={() => {
                        setSearchQuery("");
                        setModeFilter("all");
                        setSelectedView("all");
                        setExpandedSubId(editingAccount.subscriptionId);
                      }}
                      onDiscardAndContinue={() => {
                        setEditingAccount(null);
                        setEditConflictMessage(null);
                      }}
                    />
                  ) : null}

                  {filteredAccounts.length === 0 ? (
                    <AiCenterFilteredEmptyState
                      isFiltered={isFiltered}
                      scopeLabel={scopeLabel}
                      onResetFilters={() => {
                        setSearchQuery("");
                        setModeFilter("all");
                      }}
                      onOpenLinkDialog={openLinkDialog}
                    />
                  ) : (
                    <div className="space-y-2.5" aria-label="AI 账号列表">
                      {filteredAccounts.map((account, idx) => {
                        const isThisEditing =
                          editingAccount?.subscriptionId === account.subscriptionId;
                        return (
                          <AccountRow
                            key={account.subscriptionId}
                            account={account}
                            index={idx}
                            platforms={platforms}
                            showPlatformTag={showPlatformTag}
                            privacyMode={privacyMode}
                            onExitPrivacyMode={() => setPrivacyMode(false)}
                            today={today}
                            exchange={exchange}
                            expanded={expandedSubId === account.subscriptionId}
                            onToggleExpand={() => handleToggleExpand(account.subscriptionId)}
                            onLookupQuery={handleLookupQuery}
                            editingDraft={isThisEditing ? editingAccount.draft : null}
                            hasUnsavedDraft={isThisEditing && hasUnsavedDraft}
                            saving={saveMutation.isPending}
                            conflictMessage={isThisEditing ? editConflictMessage : null}
                            reloadingLatest={reloadingLatest}
                            onStartEdit={() => startEditingAccount(account.subscriptionId)}
                            onChangeDraft={(patch) =>
                              setEditingAccount((prev) =>
                                prev && prev.subscriptionId === account.subscriptionId
                                  ? { ...prev, draft: { ...prev.draft, ...patch } }
                                  : prev,
                              )
                            }
                            onSaveEdit={() => void saveEditingAccount()}
                            onCancelEdit={handleCancelEdit}
                            onReloadLatest={() => void reloadLatestState("edit")}
                            onConfirmUnlink={() => void unlinkAccount(account.subscriptionId)}
                          />
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <LinkSubscriptionsDialog
          open={linkDialogOpen}
          onOpenChange={(open) => {
            setLinkDialogOpen(open);
            if (!open) setLinkConflictMessage(null);
          }}
          unlinkedSubscriptions={unlinkedSubscriptions}
          platforms={platforms}
          today={today}
          privacyMode={privacyMode}
          onTogglePrivacyMode={handleTogglePrivacy}
          saving={saveMutation.isPending}
          conflictMessage={linkConflictMessage}
          reloadingLatest={reloadingLatest}
          onReloadLatest={() => void reloadLatestState("link")}
          onCommitLinks={handleCommitNewLinks}
        />

        <PlatformManageDialog
          open={manageDialogOpen}
          onOpenChange={(open) => {
            setManageDialogOpen(open);
            if (!open) setManageConflictMessage(null);
          }}
          platforms={platforms}
          countsByPlatform={sidebarCounts.byPlatform}
          saving={saveMutation.isPending}
          conflictMessage={manageConflictMessage}
          reloadingLatest={reloadingLatest}
          onReloadLatest={() => void reloadLatestState("manage")}
          onAddPlatform={(name) => runAddPlatform(getPlatformActionCtx(), name)}
          onRenamePlatform={(id, name) => runRenamePlatform(getPlatformActionCtx(), id, name)}
          onTogglePin={(id) => runTogglePinPlatform(getPlatformActionCtx(), id)}
          onMovePlatform={(id, direction) => runMovePlatform(getPlatformActionCtx(), id, direction)}
          onDeletePlatform={(id) => runDeletePlatform(getPlatformActionCtx(), id)}
        />
      </main>
    </>
  );
}
