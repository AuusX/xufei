/**
 * AI 中心顶部标题栏、当前栏目搜索/套餐/标价档筛选与排序工具栏、草稿守卫条与空态卡片。
 */
import {
  AlertTriangle,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Bot,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  formatUsdCents,
  isPlatformView,
  type AccountModeFilter,
  type AiCenterViewId,
  type PlatformPlanFilterOption,
  type PriceSortOrder,
  type PriceTierFilterOption,
} from "./ai-center-model";

interface AiCenterHeaderBarProps {
  privacyMode: boolean;
  onTogglePrivacy: () => void;
  isFetching: boolean;
  onRefresh: () => void;
  unlinkedCount: number;
  onOpenLinkDialog: () => void;
}

export function AiCenterHeaderBar({
  privacyMode,
  onTogglePrivacy,
  isFetching,
  onRefresh,
  unlinkedCount,
  onOpenLinkDialog,
}: AiCenterHeaderBarProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <div className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary sm:flex">
          <Bot className="h-4 w-4" />
        </div>
        <h1 className="truncate text-lg font-semibold tracking-tight sm:text-xl">AI 中心</h1>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
        <Button
          type="button"
          variant={privacyMode ? "secondary" : "outline"}
          size="sm"
          className="h-8 px-2.5 text-xs sm:h-9 sm:px-3"
          aria-pressed={privacyMode}
          onClick={onTogglePrivacy}
        >
          {privacyMode ? (
            <>
              <Eye className="mr-1 h-3.5 w-3.5 sm:mr-1.5 sm:h-4 sm:w-4" />
              显示明文
            </>
          ) : (
            <>
              <EyeOff className="mr-1 h-3.5 w-3.5 sm:mr-1.5 sm:h-4 sm:w-4" />
              隐私隐藏
            </>
          )}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="icon"
          className="h-8 w-8 sm:h-9 sm:w-9"
          aria-label="刷新数据"
          title="刷新数据"
          disabled={isFetching}
          onClick={onRefresh}
        >
          <RefreshCw className={`h-3.5 w-3.5 sm:h-4 sm:w-4 ${isFetching ? "animate-spin" : ""}`} />
        </Button>

        <Button
          type="button"
          size="sm"
          className="h-8 px-2.5 text-xs sm:h-9 sm:px-3"
          onClick={onOpenLinkDialog}
        >
          <Link2 className="mr-1 h-3.5 w-3.5 sm:mr-1.5 sm:h-4 sm:w-4" />
          关联已有订阅
          {unlinkedCount > 0 ? (
            <span className="ml-1 rounded-full bg-primary-foreground/20 px-1.5 py-0.5 text-[10px] leading-none tabular-nums sm:text-[11px]">
              {unlinkedCount}
            </span>
          ) : null}
        </Button>
      </div>
    </div>
  );
}

interface AiCenterSearchToolbarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  modeFilter: AccountModeFilter;
  onModeFilterChange: (mode: AccountModeFilter) => void;
  activeView: AiCenterViewId;
  scopeLabel: string;
  matchedCount: number;
  privacyMode: boolean;
  onExitPrivacyMode: () => void;
  planFilter: string;
  onPlanFilterChange: (value: string) => void;
  platformPlanOptions: readonly PlatformPlanFilterOption[];
  priceTierFilter: string;
  onPriceTierFilterChange: (value: string) => void;
  priceTierOptions: readonly PriceTierFilterOption[];
  priceSortOrder: PriceSortOrder;
  onTogglePriceSort: () => void;
  onOpenPlanPriceDialog: () => void;
  hasActiveNonSearchFilters: boolean;
  onResetAllFilters: () => void;
}

export function AiCenterSearchToolbar({
  searchQuery,
  onSearchChange,
  modeFilter,
  onModeFilterChange,
  activeView,
  scopeLabel,
  matchedCount,
  privacyMode,
  onExitPrivacyMode,
  planFilter,
  onPlanFilterChange,
  platformPlanOptions,
  priceTierFilter,
  onPriceTierFilterChange,
  priceTierOptions,
  priceSortOrder,
  onTogglePriceSort,
  onOpenPlanPriceDialog,
  hasActiveNonSearchFilters,
  onResetAllFilters,
}: AiCenterSearchToolbarProps) {
  const effectiveQuery = privacyMode ? "" : searchQuery;
  const hasSearch = effectiveQuery.trim().length > 0;
  const onPlatformView = isPlatformView(activeView);

  return (
    <div className="space-y-1.5 sm:space-y-2">
      {/* 小屏使用 2 列 grid 让「套餐标价」与「全部/自用/拼车」同行、下行为套餐/标价档与排序；sm 及以上维持原双行 flex */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 sm:flex sm:flex-col sm:items-stretch sm:gap-2">
        <div className="contents sm:flex sm:items-center sm:gap-2">
          <div className="relative col-span-2 row-start-1 min-w-0 sm:flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索 AI 账号"
              value={effectiveQuery}
              disabled={privacyMode}
              onChange={(e) => {
                if (privacyMode) return;
                onSearchChange(e.target.value);
              }}
              placeholder={
                privacyMode
                  ? "隐私模式已隐藏搜索，点击「显示明文」恢复"
                  : activeView === "all"
                    ? "搜索全部账号的邮箱、别名、卡名/尾号或套餐…"
                    : `在「${scopeLabel}」内搜索邮箱、别名、卡名/尾号或套餐…`
              }
              className="h-9 pr-8 pl-8 text-sm"
            />
            {hasSearch ? (
              <button
                type="button"
                aria-label="清除搜索"
                onClick={() => onSearchChange("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>

          <div
            role="group"
            aria-label="自用或拼车筛选"
            className="col-start-1 row-start-2 inline-flex shrink-0 justify-self-start rounded-lg border bg-muted/40 p-0.5"
          >
            {(
              [
                ["all", "全部"],
                ["solo", "自用"],
                ["carpool", "拼车"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={modeFilter === value}
                onClick={() => onModeFilterChange(value)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-3 sm:py-1.5 ${
                  modeFilter === value
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* 紧凑筛选与标价排序条：平台视图按实际套餐精确筛选，总览/快捷视图按美元标价档筛选 */}
        <div className="contents sm:flex sm:flex-wrap sm:items-center sm:gap-2">
          <div className="col-start-1 row-start-3 min-w-0 sm:max-w-64 sm:flex-initial">
            {onPlatformView ? (
              <select
                aria-label="按套餐筛选"
                value={planFilter}
                onChange={(e) => onPlanFilterChange(e.target.value)}
                className="h-8 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="all">全部套餐</option>
                {platformPlanOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.isUnset || opt.isHiddenCustom
                      ? `${opt.label}（${opt.count}）`
                      : opt.usdCents !== null
                        ? `${opt.label} · 标价 ${formatUsdCents(opt.usdCents)}（${opt.count}）`
                        : `${opt.label} · 未定价（${opt.count}）`}
                  </option>
                ))}
              </select>
            ) : (
              <select
                aria-label="按标价档筛选"
                value={priceTierFilter}
                onChange={(e) => onPriceTierFilterChange(e.target.value)}
                className="h-8 w-full min-w-0 rounded-lg border border-input bg-card px-2.5 text-xs font-medium text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="all">全部标价</option>
                {priceTierOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}（{opt.count}）
                  </option>
                ))}
              </select>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="切换套餐标价排序"
            title="正常账号按套餐美元标价排序（已过期与7天临期优先，未定价双向置后）"
            className="col-start-2 row-start-3 h-8 shrink-0 justify-self-end px-2.5 text-xs"
            onClick={onTogglePriceSort}
          >
            {priceSortOrder === "desc" ? (
              <>
                <ArrowDownWideNarrow className="mr-1 h-3.5 w-3.5" />
                标价高→低
              </>
            ) : (
              <>
                <ArrowUpNarrowWide className="mr-1 h-3.5 w-3.5" />
                标价低→高
              </>
            )}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="col-start-2 row-start-2 h-8 shrink-0 justify-self-end px-2.5 text-xs"
            title="管理同平台同套餐的共享美元标价（仅用于筛选与排序）"
            onClick={onOpenPlanPriceDialog}
          >
            <Tag className="mr-1 h-3.5 w-3.5" />
            套餐标价
          </Button>

          {hasActiveNonSearchFilters ? (
            <button
              type="button"
              onClick={onResetAllFilters}
              className="col-span-2 row-start-4 shrink-0 justify-self-start px-1.5 py-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              重置筛选
            </button>
          ) : null}
        </div>
      </div>

      {privacyMode ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          <span>隐私模式已清空搜索词，并暂停编辑、复制与外链跳转。</span>
          <button
            type="button"
            onClick={onExitPrivacyMode}
            className="shrink-0 font-medium text-primary underline-offset-2 hover:underline"
          >
            恢复明文查看
          </button>
        </div>
      ) : hasSearch ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-primary/5 px-3 py-1.5 text-xs">
          <span className="min-w-0 truncate text-foreground">
            在「{scopeLabel}」内搜索「
            <strong className="font-medium">{effectiveQuery.trim()}</strong>」· 命中 {matchedCount}{" "}
            个账号
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onSearchChange("")}
              className="text-muted-foreground hover:text-foreground"
            >
              清除
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function UnsavedDraftGuardBanner({
  message,
  confirmLabel,
  onKeepEditing,
  onDiscardAndContinue,
}: {
  message: string;
  confirmLabel: string;
  onKeepEditing: () => void;
  onDiscardAndContinue: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <span>{message}</span>
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs"
          onClick={onKeepEditing}
        >
          继续编辑
        </Button>
        <Button
          type="button"
          size="sm"
          variant="destructive"
          className="h-7 px-2.5 text-xs"
          onClick={onDiscardAndContinue}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

export function AiCenterErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto my-16 max-w-md rounded-2xl border bg-card p-6 text-center shadow-xs">
      <AlertTriangle className="mx-auto h-8 w-8 text-destructive" />
      <h1 className="mt-3 text-lg font-semibold">加载 AI 中心失败</h1>
      <p className="mt-1 text-sm text-muted-foreground">{message}</p>
      <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onRetry}>
        <RefreshCw className="mr-1.5 h-4 w-4" />
        重试
      </Button>
    </div>
  );
}

export function AiCenterConflictBanner({
  message,
  reloading,
  onReload,
}: {
  message: string;
  reloading: boolean;
  onReload: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
    >
      <span>{message}</span>
      <Button type="button" size="sm" variant="outline" disabled={reloading} onClick={onReload}>
        {reloading ? (
          <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
        ) : (
          <RefreshCw className="mr-1 h-3.5 w-3.5" />
        )}
        加载最新数据
      </Button>
    </div>
  );
}

export function AiCenterFilteredEmptyState({
  isFiltered,
  scopeLabel,
  onResetFilters,
  onOpenLinkDialog,
}: {
  isFiltered: boolean;
  scopeLabel: string;
  onResetFilters: () => void;
  onOpenLinkDialog: () => void;
}) {
  return (
    <div className="rounded-xl border border-dashed py-12 text-center">
      <p className="text-sm text-muted-foreground">
        {isFiltered ? "当前筛选条件下没有匹配的 AI 账号。" : `「${scopeLabel}」下暂无关联账号。`}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
        {isFiltered ? (
          <Button type="button" variant="outline" size="sm" onClick={onResetFilters}>
            重置筛选
          </Button>
        ) : null}
        <Button type="button" variant="outline" size="sm" onClick={onOpenLinkDialog}>
          <Link2 className="mr-1.5 h-3.5 w-3.5" />
          关联已有订阅
        </Button>
      </div>
    </div>
  );
}

export function AiCenterEmptyState({
  unlinkedCount,
  onOpenLinkDialog,
}: {
  unlinkedCount: number;
  onOpenLinkDialog: () => void;
}) {
  return (
    <div className="rounded-2xl border border-dashed bg-card/60 px-6 py-12 text-center">
      <Sparkles className="mx-auto h-8 w-8 text-primary/80" />
      <h2 className="mt-3 text-base font-semibold">还没有关联任何 AI 账号</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">
        点击「关联已有订阅」，自动同步平台、套餐、邮箱与拼车卡尾号。
      </p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <Button type="button" onClick={onOpenLinkDialog}>
          <Link2 className="mr-1.5 h-4 w-4" />
          关联已有订阅
          {unlinkedCount > 0 ? `（${unlinkedCount} 条待关联）` : ""}
        </Button>
      </div>
    </div>
  );
}
