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
import { AlertTriangle, Link2, Loader2, RefreshCw } from "lucide-react";
import { Header } from "@/components/header";
import { Button } from "@/components/ui/button";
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
  addPlatformItem,
  computeAccountsSummaryCost,
  deleteEmptyPlatformItem,
  filterAccountsByView,
  filterAiAccounts,
  movePlatformItem,
  normalizePlatformOrder,
  readLastSelectedView,
  renamePlatformItem,
  resolveAiAccountView,
  resolveValidViewId,
  sortAiAccounts,
  toAiLinkDraft,
  togglePinPlatformItem,
  validateAndBuildAiLink,
  writeLastSelectedView,
  type AccountModeFilter,
  type AiCenterViewId,
  type AiLinkDraft,
} from "./ai-center-model";
import { AccountRow } from "./account-row";
import {
  AiCenterEmptyState,
  AiCenterHeaderBar,
  AiCenterSearchToolbar,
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
  draft: AiLinkDraft;
}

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

  const [pageConflictMessage, setPageConflictMessage] = useState<string | null>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const submittingRef = useRef(false);

  // 切换登录用户时，恢复对应用户的上次视图并清理内存态隐私与草稿。
  useEffect(() => {
    setSelectedView(readLastSelectedView(userId) ?? "all");
    setSearchQuery("");
    setModeFilter("all");
    setExpandedSubId(null);
    setEditingAccount(null);
    setEditConflictMessage(null);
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

  const handleSelectView = (view: AiCenterViewId) => {
    setSelectedView(view);
    writeLastSelectedView(userId, view);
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

  const filteredAccounts = useMemo(
    () =>
      filterAiAccounts(allAccounts, {
        view: activeView,
        modeFilter,
        searchQuery,
        searchAllPlatforms,
      }),
    [activeView, allAccounts, modeFilter, searchAllPlatforms, searchQuery],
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

  const hasSearch = searchQuery.trim().length > 0;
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
        setEditingAccount({
          subscriptionId: latestLink.subscriptionId,
          revision: latest.revision,
          draft: toAiLinkDraft(latestLink),
        });
        setEditConflictMessage(null);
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

  const startEditingAccount = (subscriptionId: string) => {
    if (!state) return;
    const link = links.find((l) => l.subscriptionId === subscriptionId);
    if (!link) return;
    setEditingAccount({ subscriptionId, revision: state.revision, draft: toAiLinkDraft(link) });
    setEditConflictMessage(null);
  };

  const saveEditingAccount = async () => {
    if (!state || !editingAccount) return;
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

  const handleAddPlatform = async (name: string): Promise<boolean> => {
    if (!state) return false;
    const result = addPlatformItem(platforms, name);
    if (!result.ok) {
      toast.error("新增平台失败", { description: result.message });
      return false;
    }
    const res = await commitState(
      { revision: state.revision, platforms: result.platforms, links },
      {
        successMessage: `已新增平台「${result.created.name}」`,
        onConflict: (msg) => setManageConflictMessage(msg),
      },
    );
    return res.ok;
  };

  const handleRenamePlatform = async (platformId: string, name: string): Promise<boolean> => {
    if (!state) return false;
    const result = renamePlatformItem(platforms, platformId, name);
    if (!result.ok) {
      toast.error("改名失败", { description: result.message });
      return false;
    }
    const res = await commitState(
      { revision: state.revision, platforms: result.platforms, links },
      { successMessage: "已更新平台名称", onConflict: (msg) => setManageConflictMessage(msg) },
    );
    return res.ok;
  };

  const handleTogglePinPlatform = (platformId: string) => {
    if (!state) return;
    void commitState(
      { revision: state.revision, platforms: togglePinPlatformItem(platforms, platformId), links },
      { successMessage: "已更新置顶状态", onConflict: (msg) => setManageConflictMessage(msg) },
    );
  };

  const handleMovePlatform = (platformId: string, direction: "up" | "down") => {
    if (!state) return;
    void commitState(
      {
        revision: state.revision,
        platforms: movePlatformItem(platforms, platformId, direction),
        links,
      },
      { successMessage: "已调整平台顺序", onConflict: (msg) => setManageConflictMessage(msg) },
    );
  };

  const handleDeletePlatform = (platformId: string) => {
    if (!state) return;
    const result = deleteEmptyPlatformItem(platforms, links, platformId);
    if (!result.ok) {
      toast.error("无法删除平台", { description: result.message });
      return;
    }
    void commitState(
      { revision: state.revision, platforms: result.platforms, links },
      { successMessage: "已删除空平台", onConflict: (msg) => setManageConflictMessage(msg) },
    ).then((res) => {
      if (res.ok && activeView === platformId) handleSelectView("all");
    });
  };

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
          <div className="mx-auto my-16 max-w-md rounded-2xl border bg-card p-6 text-center shadow-xs">
            <AlertTriangle className="mx-auto h-8 w-8 text-destructive" />
            <h1 className="mt-3 text-lg font-semibold">加载 AI 中心失败</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {stateQuery.error instanceof Error
                ? stateQuery.error.message
                : "网络或服务异常，请重试"}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={() => void stateQuery.refetch()}
            >
              <RefreshCw className="mr-1.5 h-4 w-4" />
              重试
            </Button>
          </div>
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

            <div className="min-w-0 space-y-4">
              <AiCenterHeaderBar
                privacyMode={privacyMode}
                onTogglePrivacy={() => setPrivacyMode((prev) => !prev)}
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
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
                >
                  <span>{pageConflictMessage}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={reloadingLatest}
                    onClick={() => void reloadLatestState("page")}
                  >
                    {reloadingLatest ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="mr-1 h-3.5 w-3.5" />
                    )}
                    加载最新数据
                  </Button>
                </div>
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
                    searchQuery={searchQuery}
                    onSearchChange={setSearchQuery}
                    searchAllPlatforms={searchAllPlatforms}
                    onToggleSearchScope={() => setSearchAllPlatforms((prev) => !prev)}
                    modeFilter={modeFilter}
                    onModeFilterChange={setModeFilter}
                    activeView={activeView}
                    scopeLabel={scopeLabel}
                    matchedCount={filteredAccounts.length}
                  />

                  {filteredAccounts.length === 0 ? (
                    <div className="rounded-xl border border-dashed py-12 text-center">
                      <p className="text-sm text-muted-foreground">
                        {isFiltered
                          ? "当前筛选条件下没有匹配的 AI 账号。"
                          : `「${scopeLabel}」下暂无关联账号。`}
                      </p>
                      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                        {isFiltered ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setSearchQuery("");
                              setModeFilter("all");
                            }}
                          >
                            重置筛选
                          </Button>
                        ) : null}
                        <Button type="button" variant="outline" size="sm" onClick={openLinkDialog}>
                          <Link2 className="mr-1.5 h-3.5 w-3.5" />
                          关联已有订阅
                        </Button>
                      </div>
                    </div>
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
                            today={today}
                            exchange={exchange}
                            expanded={expandedSubId === account.subscriptionId}
                            onToggleExpand={() =>
                              setExpandedSubId((prev) =>
                                prev === account.subscriptionId ? null : account.subscriptionId,
                              )
                            }
                            onLookupQuery={(query) => {
                              setSearchQuery(query);
                              setSearchAllPlatforms(true);
                            }}
                            editingDraft={isThisEditing ? editingAccount.draft : null}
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
                            onCancelEdit={() => {
                              setEditingAccount(null);
                              setEditConflictMessage(null);
                            }}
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
          onTogglePrivacyMode={() => setPrivacyMode((prev) => !prev)}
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
          onAddPlatform={handleAddPlatform}
          onRenamePlatform={handleRenamePlatform}
          onTogglePin={handleTogglePinPlatform}
          onMovePlatform={handleMovePlatform}
          onDeletePlatform={handleDeletePlatform}
        />
      </main>
    </>
  );
}
