/**
 * AI 中心页面（/ai-center，默认导出）。
 *
 * 架构与约束：
 * - 自己渲染全站 <Header />，布局参考拼车页并适配浅深主题。
 * - 桌面左侧 sticky 平台侧栏 + 快捷筛选（全部拼车 / 7天临期 / 已过期），手机顶部下拉切换平台。
 * - 手动搜索始终限制在当前平台/快捷栏目；全部账号为全局搜索；点击卡名/尾号反查显式切到「全部账号」并清除套餐/用途筛选。
 * - 平台视图动态列出实际套餐精确筛选，总览/快捷视图按美元标价档筛选；支持「套餐标价」共享覆盖弹窗与标价排序切换。
 * - React Query 缓存与上次所选平台均按当前登录用户隔离，不本地持久化明文隐私。
 * - 409 乐观锁冲突保留草稿并提供显式重载；写入使用 ref + mutation 双重防双提交。
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Header } from "@/components/header";
import { toast } from "@/components/ui/sonner";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import { useExchangeRates } from "@/hooks/use-exchange-rates";
import { useSettings } from "@/hooks/use-settings";
import { useZonedToday } from "@/hooks/use-zoned-today";
import type { AiLink, AiPlanPrice } from "./api";
import {
  isAiLinkDraftDirty,
  readLastSelectedView,
  resolveValidViewId,
  toAiLinkDraft,
  validateAndBuildAiLink,
  writeLastSelectedView,
  type AccountModeFilter,
  type AiCenterViewId,
  type AiLinkDraft,
  type PriceSortOrder,
} from "./ai-center-model";
import {
  runAddPlatform,
  runDeletePlatform,
  runMovePlatform,
  runRenamePlatform,
  runTogglePinPlatform,
} from "./use-ai-center-platform-actions";
import {
  getScopeLabel,
  useAiCenterDerivedView,
  useAiCenterState,
  useCurrentUserId,
} from "./use-ai-center-state";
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
import { PlanPriceDialog } from "./plan-price-dialog";
import { MobilePlatformBar, PlatformManageDialog, PlatformSidebar } from "./platform-sidebar";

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
  | { type: "cancel-edit" }
  | { type: "open-plan-prices" };

export default function AiCenterPage() {
  const userId = useCurrentUserId();
  const { data: settings } = useSettings();
  const timeZone = settings?.timezone ?? "UTC";
  const today = useZonedToday(timeZone);
  const { rates, convert, error: ratesError } = useExchangeRates();
  const exchange: CarpoolCurrencyRates = { rates, convert };

  const {
    stateQuery,
    state,
    platforms,
    links,
    subscriptions,
    planPrices,
    saving,
    pageConflictMessage,
    setPageConflictMessage,
    reloadingLatest,
    commitState,
    fetchAndSyncLatest,
  } = useAiCenterState(userId);

  const [selectedView, setSelectedView] = useState<AiCenterViewId>(
    () => readLastSelectedView(userId) ?? "all",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<AccountModeFilter>("all");
  const [planFilter, setPlanFilter] = useState("all");
  const [priceTierFilter, setPriceTierFilter] = useState("all");
  const [priceSortOrder, setPriceSortOrder] = useState<PriceSortOrder>("desc");
  const [privacyMode, setPrivacyMode] = useState(false);
  const [expandedSubId, setExpandedSubId] = useState<string | null>(null);

  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkDialogRevision, setLinkDialogRevision] = useState<number | null>(null);
  const [linkConflictMessage, setLinkConflictMessage] = useState<string | null>(null);

  const [manageDialogOpen, setManageDialogOpen] = useState(false);
  const [manageConflictMessage, setManageConflictMessage] = useState<string | null>(null);

  const [planPriceDialogOpen, setPlanPriceDialogOpen] = useState(false);
  const [planPriceDialogRevision, setPlanPriceDialogRevision] = useState<number | null>(null);
  const [planPriceConflictMessage, setPlanPriceConflictMessage] = useState<string | null>(null);
  const [planPriceReloadVersion, setPlanPriceReloadVersion] = useState(0);

  const [editingAccount, setEditingAccount] = useState<EditingAccountSession | null>(null);
  const [editConflictMessage, setEditConflictMessage] = useState<string | null>(null);
  const [pendingDraftAction, setPendingDraftAction] = useState<PendingDraftAction | null>(null);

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

  // 切换登录用户时，恢复对应用户的上次视图并清理内存态隐私、筛选与草稿。
  useEffect(() => {
    setSelectedView(readLastSelectedView(userId) ?? "all");
    setSearchQuery("");
    setModeFilter("all");
    setPlanFilter("all");
    setPriceTierFilter("all");
    setExpandedSubId(null);
    setEditingAccount(null);
    setEditConflictMessage(null);
    setPendingDraftAction(null);
    setLinkDialogOpen(false);
    setLinkConflictMessage(null);
    setManageDialogOpen(false);
    setManageConflictMessage(null);
    setPlanPriceDialogOpen(false);
    setPlanPriceConflictMessage(null);
    setPageConflictMessage(null);
  }, [userId, setPageConflictMessage]);

  const activeView = useMemo(
    () => resolveValidViewId(selectedView, platforms),
    [platforms, selectedView],
  );

  const resetAllFilters = () => {
    setSearchQuery("");
    setModeFilter("all");
    setPlanFilter("all");
    setPriceTierFilter("all");
  };

  const applyViewSelection = (view: AiCenterViewId) => {
    setSelectedView(view);
    writeLastSelectedView(userId, view);
    // 切换平台或快捷筛选时清空查询和所有筛选条件，确保无残留过滤。
    resetAllFilters();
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
    // 点击卡名/尾号执行跨平台反查：显式切到「全部账号」并清除套餐、标价档与用途限制。
    setSelectedView("all");
    writeLastSelectedView(userId, "all");
    setSearchQuery(query);
    setModeFilter("all");
    setPlanFilter("all");
    setPriceTierFilter("all");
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
        setPlanFilter("all");
        setPendingDraftAction(null);
      }
      return next;
    });
  };

  const {
    activePlatform,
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
    isFiltered,
    showPlatformTag,
  } = useAiCenterDerivedView({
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
  });

  useEffect(() => {
    if (!state) return;
    if (planFilter !== "all" && effectivePlanFilter === "all") {
      setPlanFilter("all");
    }
    if (priceTierFilter !== "all" && effectivePriceTierFilter === "all") {
      setPriceTierFilter("all");
    }
  }, [effectivePlanFilter, effectivePriceTierFilter, planFilter, priceTierFilter, state]);

  const reloadLatestState = async (
    context: "edit" | "link" | "manage" | "plan-prices" | "page",
  ) => {
    const latest = await fetchAndSyncLatest();
    if (!latest) return;

    if (context === "edit" && editingAccount) {
      const latestLink = latest.links.find((l) => l.subscriptionId === editingAccount.subscriptionId);
      if (!latestLink) {
        setEditingAccount(null);
        setEditConflictMessage(null);
        toast.error("账号已不在 AI 中心", {
          description: "该账号已被其他操作移出，已退出编辑。",
        });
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
    if (context === "plan-prices") {
      setPlanPriceDialogRevision(latest.revision);
      setPlanPriceConflictMessage(null);
      setPlanPriceReloadVersion((prev) => prev + 1);
    }
    toast.success("已加载最新数据");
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

  const openPlanPriceDialogNow = () => {
    setEditingAccount(null);
    setEditConflictMessage(null);
    setPlanPriceDialogRevision(state?.revision ?? 0);
    setPlanPriceConflictMessage(null);
    setPlanPriceDialogOpen(true);
  };

  const handleOpenPlanPriceDialog = () => {
    if (hasUnsavedDraft) {
      setPendingDraftAction({ type: "open-plan-prices" });
      return;
    }
    setPendingDraftAction(null);
    openPlanPriceDialogNow();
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
    } else if (action.type === "open-plan-prices") {
      openPlanPriceDialogNow();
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

  const handleSavePlanPrices = async (nextPlanPrices: AiPlanPrice[]): Promise<boolean> => {
    if (!state) return false;
    const revision = planPriceDialogRevision ?? state.revision;
    const res = await commitState(
      { revision, platforms, links, planPrices: nextPlanPrices },
      {
        successMessage: "已保存套餐标价",
        onConflict: (msg) => setPlanPriceConflictMessage(msg),
      },
    );
    if (res.ok) {
      setPlanPriceDialogRevision(res.revision);
      setPlanPriceConflictMessage(null);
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
              stateQuery.error instanceof Error
                ? stateQuery.error.message
                : "网络或服务异常，请重试"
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
                    modeFilter={modeFilter}
                    onModeFilterChange={setModeFilter}
                    activeView={activeView}
                    scopeLabel={scopeLabel}
                    matchedCount={filteredAccounts.length}
                    privacyMode={privacyMode}
                    onExitPrivacyMode={() => setPrivacyMode(false)}
                    planFilter={effectivePlanFilter}
                    onPlanFilterChange={setPlanFilter}
                    platformPlanOptions={platformPlanOptions}
                    priceTierFilter={effectivePriceTierFilter}
                    onPriceTierFilterChange={setPriceTierFilter}
                    priceTierOptions={priceTierOptions}
                    priceSortOrder={priceSortOrder}
                    onTogglePriceSort={() =>
                      setPriceSortOrder((prev) => (prev === "desc" ? "asc" : "desc"))
                    }
                    onOpenPlanPriceDialog={handleOpenPlanPriceDialog}
                    hasActiveNonSearchFilters={hasActiveNonSearchFilters}
                    onResetAllFilters={resetAllFilters}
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
                    !filteredAccounts.some(
                      (a) => a.subscriptionId === editingAccount.subscriptionId,
                    ) ? (
                    <UnsavedDraftGuardBanner
                      message="当前有未保存的账号编辑草稿（已被当前筛选隐藏）。"
                      confirmLabel="放弃草稿"
                      onKeepEditing={() => {
                        resetAllFilters();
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
                      onResetFilters={resetAllFilters}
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
                            saving={saving}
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
          saving={saving}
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
          saving={saving}
          conflictMessage={manageConflictMessage}
          reloadingLatest={reloadingLatest}
          onReloadLatest={() => void reloadLatestState("manage")}
          onAddPlatform={(name) => runAddPlatform(getPlatformActionCtx(), name)}
          onRenamePlatform={(id, name) => runRenamePlatform(getPlatformActionCtx(), id, name)}
          onTogglePin={(id) => runTogglePinPlatform(getPlatformActionCtx(), id)}
          onMovePlatform={(id, direction) => runMovePlatform(getPlatformActionCtx(), id, direction)}
          onDeletePlatform={(id) => runDeletePlatform(getPlatformActionCtx(), id)}
        />

        <PlanPriceDialog
          open={planPriceDialogOpen}
          onOpenChange={(open) => {
            setPlanPriceDialogOpen(open);
            if (!open) setPlanPriceConflictMessage(null);
          }}
          platforms={platforms}
          accounts={allAccounts}
          planPrices={planPrices}
          activePlatform={activePlatform}
          privacyMode={privacyMode}
          onExitPrivacyMode={() => setPrivacyMode(false)}
          saving={saving}
          conflictMessage={planPriceConflictMessage}
          reloadingLatest={reloadingLatest}
          reloadVersion={planPriceReloadVersion}
          onReloadLatest={() => void reloadLatestState("plan-prices")}
          onSavePlanPrices={handleSavePlanPrices}
        />
      </main>
    </>
  );
}
