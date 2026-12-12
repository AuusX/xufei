/**
 * AI 中心顶部标题栏、全平台搜索与自用/拼车筛选工具栏、空态卡片。
 */
import { Bot, Eye, EyeOff, Link2, RefreshCw, Search, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AccountModeFilter, AiCenterViewId } from "./ai-center-model";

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
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
          <Bot className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold tracking-tight">AI 中心</h1>
          <p className="truncate text-xs text-muted-foreground sm:text-sm">
            多平台 AI 账号归档、卡号反查、有效到期与拼车费用核算
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant={privacyMode ? "secondary" : "outline"}
          size="sm"
          aria-pressed={privacyMode}
          onClick={onTogglePrivacy}
        >
          {privacyMode ? (
            <>
              <Eye className="mr-1.5 h-4 w-4" />
              显示明文
            </>
          ) : (
            <>
              <EyeOff className="mr-1.5 h-4 w-4" />
              隐私隐藏
            </>
          )}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="icon"
          className="h-9 w-9"
          aria-label="刷新数据"
          title="刷新数据"
          disabled={isFetching}
          onClick={onRefresh}
        >
          <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
        </Button>

        <Button type="button" size="sm" onClick={onOpenLinkDialog}>
          <Link2 className="mr-1.5 h-4 w-4" />
          关联已有订阅
          {unlinkedCount > 0 ? (
            <span className="ml-1.5 rounded-full bg-primary-foreground/20 px-1.5 py-0.5 text-[11px] leading-none tabular-nums">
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
  searchAllPlatforms: boolean;
  onToggleSearchScope: () => void;
  modeFilter: AccountModeFilter;
  onModeFilterChange: (mode: AccountModeFilter) => void;
  activeView: AiCenterViewId;
  scopeLabel: string;
  matchedCount: number;
}

export function AiCenterSearchToolbar({
  searchQuery,
  onSearchChange,
  searchAllPlatforms,
  onToggleSearchScope,
  modeFilter,
  onModeFilterChange,
  activeView,
  scopeLabel,
  matchedCount,
}: AiCenterSearchToolbarProps) {
  const hasSearch = searchQuery.trim().length > 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="搜索 AI 账号"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="全平台搜索邮箱、别名、信用卡名/尾号、产品或套餐…"
            className="h-9 pr-8 pl-9 text-sm"
          />
          {hasSearch ? (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => onSearchChange("")}
              className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        <div
          role="group"
          aria-label="自用或拼车筛选"
          className="inline-flex shrink-0 rounded-lg border bg-muted/40 p-0.5"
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
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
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

      {hasSearch ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-primary/5 px-3 py-1.5 text-xs">
          <span className="min-w-0 truncate text-foreground">
            {searchAllPlatforms ? "全平台搜索" : `在「${scopeLabel}」内搜索`}「
            <strong className="font-medium">{searchQuery.trim()}</strong>」· 命中 {matchedCount}{" "}
            个账号
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {activeView !== "all" ? (
              <button
                type="button"
                onClick={onToggleSearchScope}
                className="text-primary underline-offset-2 hover:underline"
              >
                {searchAllPlatforms ? `仅看${scopeLabel}` : "切换全平台搜索"}
              </button>
            ) : null}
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

export function AiCenterEmptyState({
  unlinkedCount,
  onOpenLinkDialog,
}: {
  unlinkedCount: number;
  onOpenLinkDialog: () => void;
}) {
  return (
    <div className="rounded-2xl border border-dashed bg-card/60 px-6 py-14 text-center">
      <Sparkles className="mx-auto h-9 w-9 text-primary/80" />
      <h2 className="mt-3 text-base font-semibold">还没有关联任何 AI 账号</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">
        点击「关联已有订阅」，自动提取订阅中的平台、套餐、邮箱与拼车卡尾号，统一管理所有 AI 账号与分摊支出。
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <Button type="button" onClick={onOpenLinkDialog}>
          <Link2 className="mr-1.5 h-4 w-4" />
          关联已有订阅
          {unlinkedCount > 0 ? `（${unlinkedCount} 条待关联）` : ""}
        </Button>
      </div>
    </div>
  );
}
