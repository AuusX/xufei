/**
 * 「关联已有订阅」弹窗。
 *
 * 核心约束：
 * - 列出所有未关联的原订阅（包括已过期、暂停、取消、一次性买断）。
 * - 提取建议来自服务端 hints 与拼车实时 account/cardLast4，且仅用于展示与平台推荐，
 *   确认关联时只写入 `{ subscriptionId, platformId }`，绝不把自动值复制固化到覆盖字段。
 * - 支持检索、批量勾选/全选当前筛选范围、指定平台统一归入、逐条按识别建议确认、未识别手选。
 * - 遵循隐私模式开关，不泄露敏感原始名称；409 冲突保留勾选与平台草稿并支持显式重载。
 */
import { useEffect, useMemo, useState } from "react";
import {
  CarFront,
  Check,
  CreditCard,
  Eye,
  EyeOff,
  Loader2,
  Mail,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { DateOnly } from "@/lib/time/date-only";
import { cn } from "@/lib/utils";
import type { AiLink, AiPlatform, AiSourceSubscription } from "./api";
import {
  FIELD_SOURCE_LABELS,
  SUBSCRIPTION_STATUS_LABELS,
  computeEffectiveStatus,
  formatCardSourceSummary,
  formatMoney,
  getMaskedSubscriptionTitle,
  isAiCarpoolActive,
  isSubscriptionBuyout,
  maskCardLast4,
  maskCardName,
  maskEmail,
  maskPlanForPrivacy,
  resolveAutoExtractedPreview,
} from "./ai-center-model";

type CandidateFilter = "all" | "suggested" | "unrecognized" | "expired";

interface LinkSubscriptionsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unlinkedSubscriptions: readonly AiSourceSubscription[];
  platforms: readonly AiPlatform[];
  today: DateOnly | string;
  privacyMode: boolean;
  onTogglePrivacyMode: () => void;
  saving: boolean;
  conflictMessage: string | null;
  reloadingLatest: boolean;
  onReloadLatest: () => void;
  onCommitLinks: (newLinks: AiLink[]) => Promise<boolean>;
}

export function LinkSubscriptionsDialog({
  open,
  onOpenChange,
  unlinkedSubscriptions,
  platforms,
  today,
  privacyMode,
  onTogglePrivacyMode,
  saving,
  conflictMessage,
  reloadingLatest,
  onReloadLatest,
  onCommitLinks,
}: LinkSubscriptionsDialogProps) {
  const [search, setSearch] = useState("");
  const [filterTab, setFilterTab] = useState<CandidateFilter>("all");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [platformOverrides, setPlatformOverrides] = useState<Record<string, string>>({});
  const [batchPlatformId, setBatchPlatformId] = useState("");
  const [batchControlsExpanded, setBatchControlsExpanded] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  // 开启隐私模式时立即清空弹窗搜索词，避免搜索框或筛选结果残留明文。
  useEffect(() => {
    if (privacyMode) {
      setSearch("");
    }
  }, [privacyMode]);

  const validPlatformIds = useMemo(() => new Set(platforms.map((p) => p.id)), [platforms]);
  const platformNameById = useMemo(
    () => new Map(platforms.map((p) => [p.id, p.name])),
    [platforms],
  );

  const candidates = useMemo(() => {
    return unlinkedSubscriptions.map((sub, idx) => {
      const preview = resolveAutoExtractedPreview(sub, validPlatformIds);
      const effectiveStatus = computeEffectiveStatus(sub, today);
      const isBuyout = isSubscriptionBuyout(sub);
      const carpoolActive = isAiCarpoolActive(sub);
      const overridePlatform = platformOverrides[sub.id];
      const assignedPlatformId =
        overridePlatform !== undefined
          ? overridePlatform
          : preview.suggestedPlatformId ?? "";

      const suggestedName = preview.suggestedPlatformId
        ? platformNameById.get(preview.suggestedPlatformId) ?? ""
        : "";

      const searchHaystack = [
        sub.name,
        preview.email.value,
        preview.cardName.value,
        preview.cardLast4.value,
        preview.plan.value,
        suggestedName,
      ]
        .join(" ")
        .toLowerCase();

      return {
        sub,
        index: idx,
        preview,
        effectiveStatus,
        isBuyout,
        carpoolActive,
        assignedPlatformId,
        searchHaystack,
      };
    });
  }, [platformNameById, platformOverrides, today, unlinkedSubscriptions, validPlatformIds]);

  const filteredCandidates = useMemo(() => {
    const query = privacyMode ? "" : search.trim().toLowerCase();
    return candidates.filter((item) => {
      if (filterTab === "suggested" && !item.preview.suggestedPlatformId) return false;
      if (filterTab === "unrecognized" && item.preview.suggestedPlatformId) return false;
      if (filterTab === "expired" && item.effectiveStatus !== "expired") return false;
      if (query && !item.searchHaystack.includes(query)) return false;
      return true;
    });
  }, [candidates, filterTab, privacyMode, search]);

  const unlinkedIdSet = useMemo(
    () => new Set(unlinkedSubscriptions.map((s) => s.id)),
    [unlinkedSubscriptions],
  );

  const activeSelectedIds = useMemo(
    () => new Set([...selectedIds].filter((id) => unlinkedIdSet.has(id))),
    [selectedIds, unlinkedIdSet],
  );

  const filteredSelectedCount = useMemo(
    () => filteredCandidates.filter((item) => activeSelectedIds.has(item.sub.id)).length,
    [activeSelectedIds, filteredCandidates],
  );

  const allFilteredSelected =
    filteredCandidates.length > 0 && filteredSelectedCount === filteredCandidates.length;

  const toggleSelectOne = (subId: string) => {
    setValidationError(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(subId)) next.delete(subId);
      else next.add(subId);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    setValidationError(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const item of filteredCandidates) next.delete(item.sub.id);
      } else {
        for (const item of filteredCandidates) next.add(item.sub.id);
      }
      return next;
    });
  };

  const applyBatchPlatform = () => {
    if (!batchPlatformId || activeSelectedIds.size === 0) return;
    setValidationError(null);
    setPlatformOverrides((prev) => {
      const next = { ...prev };
      for (const id of activeSelectedIds) {
        next[id] = batchPlatformId;
      }
      return next;
    });
  };

  const commitBatchSelected = async () => {
    if (saving || activeSelectedIds.size === 0) return;
    const selectedItems = candidates.filter((item) => activeSelectedIds.has(item.sub.id));
    const missingPlatform = selectedItems.filter(
      (item) => !item.assignedPlatformId || !validPlatformIds.has(item.assignedPlatformId),
    );
    if (missingPlatform.length > 0) {
      setValidationError(
        `有 ${missingPlatform.length} 条已选订阅尚未指定所属平台，请先为其选择平台或使用「统一归入」。`,
      );
      return;
    }

    setValidationError(null);
    // 仅提交 subscriptionId 与 platformId，不复制 hints/拼车自动值到覆盖字段。
    const newLinks: AiLink[] = selectedItems.map((item) => ({
      subscriptionId: item.sub.id,
      platformId: item.assignedPlatformId,
    }));
    const ok = await onCommitLinks(newLinks);
    if (ok) {
      setSelectedIds(new Set());
      setBatchPlatformId("");
    }
  };

  const commitSingle = async (subId: string, platformId: string) => {
    if (saving || !platformId || !validPlatformIds.has(platformId)) return;
    setValidationError(null);
    const ok = await onCommitLinks([{ subscriptionId: subId, platformId }]);
    if (ok) {
      setSelectedIds((prev) => {
        if (!prev.has(subId)) return prev;
        const next = new Set(prev);
        next.delete(subId);
        return next;
      });
    }
  };

  const counts = useMemo(() => {
    let suggested = 0;
    let unrecognized = 0;
    let expired = 0;
    for (const item of candidates) {
      if (item.preview.suggestedPlatformId) suggested += 1;
      else unrecognized += 1;
      if (item.effectiveStatus === "expired") expired += 1;
    }
    return { all: candidates.length, suggested, unrecognized, expired };
  }, [candidates]);

  const showBatchActions = activeSelectedIds.size > 0 || batchControlsExpanded;
  const effectiveSearch = privacyMode ? "" : search;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[92vh] supports-[height:1dvh]:max-h-[92dvh] max-w-4xl flex-col gap-2 overflow-y-auto overscroll-contain p-3.5 sm:max-h-[88vh] sm:gap-3 sm:overflow-hidden sm:p-5"
        dismissMode="explicit"
      >
        <DialogHeader className="space-y-1 text-left">
          <div className="flex items-center justify-between gap-2 pr-8">
            <DialogTitle className="text-base sm:text-lg">关联已有订阅</DialogTitle>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 shrink-0 px-2 text-xs sm:h-8 sm:px-2.5"
              aria-pressed={privacyMode}
              onClick={onTogglePrivacyMode}
            >
              {privacyMode ? (
                <>
                  <Eye className="mr-1 h-3.5 w-3.5" />
                  显示明文
                </>
              ) : (
                <>
                  <EyeOff className="mr-1 h-3.5 w-3.5" />
                  隐私隐藏
                </>
              )}
            </Button>
          </div>
          <DialogDescription className="text-xs">
            含已过期订阅，邮箱、卡号与套餐自动同步。
          </DialogDescription>
        </DialogHeader>

        {conflictMessage ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span>{conflictMessage}（当前勾选与平台选择已保留）</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={reloadingLatest}
              onClick={onReloadLatest}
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

        {validationError ? (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/35 bg-amber-500/12 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {validationError}
          </div>
        ) : null}

        {/* 检索与筛选栏 */}
        <div className="shrink-0 space-y-1.5 sm:space-y-2">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground sm:h-4 sm:w-4" />
              <Input
                aria-label="检索未关联订阅"
                value={effectiveSearch}
                disabled={privacyMode}
                onChange={(e) => {
                  if (privacyMode) return;
                  setSearch(e.target.value);
                }}
                placeholder={
                  privacyMode
                    ? "隐私模式已隐藏搜索，点击「显示明文」恢复"
                    : "搜索订阅名、邮箱、卡名、尾号或平台…"
                }
                className="h-8 pr-7 pl-8 text-xs sm:h-9 sm:text-sm"
              />
              {effectiveSearch.trim().length > 0 ? (
                <button
                  type="button"
                  aria-label="清除弹窗搜索"
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
            <div
              className="flex items-center gap-1 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0"
              role="group"
              aria-label="候选订阅筛选"
            >
              {(
                [
                  ["all", `全部 (${counts.all})`],
                  ["suggested", `有建议 (${counts.suggested})`],
                  ["unrecognized", `待手选 (${counts.unrecognized})`],
                  ["expired", `已过期 (${counts.expired})`],
                ] as const
              ).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={filterTab === key ? "default" : "outline"}
                  className="h-7 shrink-0 px-2 text-[11px] sm:h-8 sm:px-2.5 sm:text-xs"
                  onClick={() => setFilterTab(key)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>

          {/* 批量操作条：未勾选时默认折叠以释放小屏候选列表空间，勾选后自动展开 */}
          <div className="rounded-lg border bg-muted/30 px-2.5 py-1.5 sm:px-3 sm:py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-[11px] sm:h-8 sm:px-2.5 sm:text-xs"
                  disabled={filteredCandidates.length === 0}
                  onClick={toggleSelectAllFiltered}
                >
                  {allFilteredSelected ? "取消全选当前筛选范围" : "全选当前筛选范围"}
                  （{filteredCandidates.length}）
                </Button>
                <span className="text-xs text-muted-foreground">
                  已勾选 {activeSelectedIds.size} 条
                </span>
              </div>

              {activeSelectedIds.size === 0 ? (
                <button
                  type="button"
                  aria-expanded={batchControlsExpanded}
                  onClick={() => setBatchControlsExpanded((prev) => !prev)}
                  className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline sm:hidden"
                >
                  {batchControlsExpanded ? "收起批量" : "批量选项"}
                </button>
              ) : null}

              <div
                className={cn(
                  "flex-wrap items-center gap-1.5 sm:gap-2",
                  showBatchActions ? "flex w-full pt-1.5 sm:w-auto sm:pt-0" : "hidden sm:flex",
                )}
              >
                <select
                  aria-label="批量统一归入平台"
                  value={batchPlatformId}
                  disabled={saving || activeSelectedIds.size === 0}
                  onChange={(e) => setBatchPlatformId(e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:flex-initial"
                >
                  <option value="">指定平台统一归入…</option>
                  {platforms.map((platform) => (
                    <option key={platform.id} value={platform.id}>
                      {platform.name}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 px-2.5 text-xs"
                  disabled={saving || !batchPlatformId || activeSelectedIds.size === 0}
                  onClick={applyBatchPlatform}
                >
                  应用到已选
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 shrink-0 px-2.5 text-xs"
                  disabled={saving || activeSelectedIds.size === 0}
                  onClick={() => void commitBatchSelected()}
                >
                  {saving ? (
                    <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="mr-1 h-3.5 w-3.5" />
                  )}
                  关联已选（{activeSelectedIds.size}）
                </Button>
              </div>
            </div>
          </div>
        </div>

        {/* 候选订阅列表：小屏与矮屏/软键盘下保留最小可读高度，并配合外层弹窗滚动可达全部控件 */}
        <div className="min-h-[168px] flex-1 space-y-2 overflow-y-auto pr-0.5 sm:min-h-0 sm:pr-1">
          {unlinkedSubscriptions.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
              所有现有订阅均已关联至 AI 中心，暂无待关联订阅。
            </div>
          ) : filteredCandidates.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
              当前筛选条件下没有匹配的未关联订阅。
            </div>
          ) : (
            filteredCandidates.map((item) => {
              const { sub, preview, effectiveStatus, isBuyout, carpoolActive, assignedPlatformId } =
                item;
              const isChecked = activeSelectedIds.has(sub.id);
              const assignedPlatformName = assignedPlatformId
                ? platformNameById.get(assignedPlatformId) ?? "AI"
                : "待归类";
              const displaySubTitle = privacyMode
                ? getMaskedSubscriptionTitle(assignedPlatformName, preview.plan.value, item.index + 1)
                : sub.name;
              const displayEmail = preview.email.value
                ? privacyMode
                  ? maskEmail(preview.email.value)
                  : preview.email.value
                : "";
              const displayCardName = preview.cardName.value
                ? privacyMode
                  ? maskCardName(preview.cardName.value)
                  : preview.cardName.value
                : "";
              const displayLast4 = preview.cardLast4.value
                ? privacyMode
                  ? maskCardLast4(preview.cardLast4.value)
                  : preview.cardLast4.value
                : "";
              const displayPlan = preview.plan.value
                ? privacyMode
                  ? maskPlanForPrivacy(preview.plan.value)
                  : preview.plan.value
                : "";
              const cardSourceLabel = formatCardSourceSummary(preview.cardName, preview.cardLast4);

              return (
                <div
                  key={sub.id}
                  className={cn(
                    "flex flex-col gap-2 rounded-xl border bg-card p-2.5 sm:flex-row sm:items-center sm:justify-between sm:p-3",
                    isChecked && "border-primary/45 bg-primary/5",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <input
                      type="checkbox"
                      aria-label={`勾选订阅 ${displaySubTitle}`}
                      checked={isChecked}
                      disabled={saving}
                      onChange={() => toggleSelectOne(sub.id)}
                      className="mt-1 h-4 w-4 shrink-0 rounded border-input accent-primary"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="max-w-full truncate text-sm font-medium text-foreground"
                          title={privacyMode ? undefined : sub.name}
                        >
                          {displaySubTitle}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
                            effectiveStatus === "expired"
                              ? "bg-destructive/12 text-destructive"
                              : isBuyout
                                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                : effectiveStatus === "paused" || effectiveStatus === "cancelled"
                                  ? "bg-muted text-muted-foreground"
                                  : "bg-primary/10 text-primary",
                          )}
                        >
                          {isBuyout ? "一次性买断" : SUBSCRIPTION_STATUS_LABELS[effectiveStatus]}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {formatMoney(sub.price, sub.currency)}/月
                        </span>
                        {carpoolActive ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                            <CarFront className="h-3 w-3" />
                            拼车 · {sub.members.length}人
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                        {displayEmail ? (
                          <span className="flex max-w-full min-w-0 items-center gap-1">
                            <Mail className="h-3 w-3 shrink-0" />
                            <span
                              className="max-w-44 truncate font-mono sm:max-w-52"
                              title={privacyMode ? undefined : preview.email.value}
                            >
                              {displayEmail}
                            </span>
                            <span className="shrink-0 text-[10px]">
                              ({FIELD_SOURCE_LABELS[preview.email.source]})
                            </span>
                          </span>
                        ) : null}
                        {displayCardName || displayLast4 ? (
                          <span className="flex max-w-full min-w-0 items-center gap-1">
                            <CreditCard className="h-3 w-3 shrink-0" />
                            <span className="max-w-40 truncate sm:max-w-48">
                              {[displayCardName, displayLast4 ? `尾号 ${displayLast4}` : ""]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            <span className="shrink-0 text-[10px]">({cardSourceLabel})</span>
                          </span>
                        ) : null}
                        {displayPlan ? (
                          <span className="max-w-32 truncate">套餐：{displayPlan}</span>
                        ) : null}
                        {preview.suggestedPlatformId ? (
                          <span className="inline-flex shrink-0 items-center gap-1 text-primary">
                            <Sparkles className="h-3 w-3" />
                            建议：{platformNameById.get(preview.suggestedPlatformId)}
                          </span>
                        ) : (
                          <span className="shrink-0 text-amber-600 dark:text-amber-400">
                            待手动选平台
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 pl-6 sm:pl-0">
                    <select
                      aria-label={`选择平台 ${displaySubTitle}`}
                      value={assignedPlatformId}
                      disabled={saving}
                      onChange={(e) => {
                        setValidationError(null);
                        setPlatformOverrides((prev) => ({ ...prev, [sub.id]: e.target.value }));
                      }}
                      className={cn(
                        "h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-32 sm:flex-initial",
                        !assignedPlatformId ? "border-amber-500/60" : "border-input",
                      )}
                    >
                      <option value="">选择平台…</option>
                      {platforms.map((platform) => (
                        <option key={platform.id} value={platform.id}>
                          {platform.name}
                        </option>
                      ))}
                    </select>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 shrink-0 px-2.5 text-xs"
                      disabled={saving || !assignedPlatformId}
                      onClick={() => void commitSingle(sub.id, assignedPlatformId)}
                    >
                      确认关联
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
