/**
 * AI 中心平台导航栏（桌面左侧 sticky 侧栏 + 手机顶部下拉切平台）及平台管理弹窗。
 *
 * 支持：全部、快捷筛选（全部拼车 / 7天临期 / 已过期）、各内置与自定义平台切换，
 * 以及平台新增、改名、置顶/取消置顶、上移/下移、空平台删除。
 */
import { useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CarFront,
  Check,
  Clock,
  Layers,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { AiPlatform } from "./api";
import {
  canMovePlatform,
  LINK_FIELD_LIMITS,
  type AiCenterViewId,
} from "./ai-center-model";
import { PlatformIcon } from "./platform-icons";

export interface SidebarCounts {
  all: number;
  carpool: number;
  expiring: number;
  expired: number;
  byPlatform: Record<string, number>;
}

interface PlatformSidebarProps {
  platforms: readonly AiPlatform[];
  activeView: AiCenterViewId;
  counts: SidebarCounts;
  onSelectView: (view: AiCenterViewId) => void;
  onOpenManage: () => void;
}

export function PlatformSidebar({
  platforms,
  activeView,
  counts,
  onSelectView,
  onOpenManage,
}: PlatformSidebarProps) {
  return (
    <aside
      aria-label="AI 平台与快捷筛选"
      className="hidden lg:sticky lg:top-20 lg:block lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto"
    >
      <div className="space-y-4 rounded-2xl border bg-card p-3 shadow-xs">
        <nav aria-label="总览" className="space-y-1">
          <button
            type="button"
            onClick={() => onSelectView("all")}
            aria-current={activeView === "all" ? "page" : undefined}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeView === "all"
                ? "bg-primary/12 font-semibold text-primary"
                : "text-foreground hover:bg-muted",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Layers className="h-4 w-4 shrink-0" />
              <span className="truncate">全部账号</span>
            </span>
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
              {counts.all}
            </span>
          </button>
        </nav>

        <div className="space-y-1 border-t pt-3">
          <div className="px-2.5 text-[11px] font-medium text-muted-foreground">快捷筛选</div>
          <button
            type="button"
            onClick={() => onSelectView("carpool")}
            aria-current={activeView === "carpool" ? "page" : undefined}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeView === "carpool"
                ? "bg-primary/12 font-semibold text-primary"
                : "text-foreground hover:bg-muted",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <CarFront className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span className="truncate">全部拼车</span>
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{counts.carpool}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectView("expiring")}
            aria-current={activeView === "expiring" ? "page" : undefined}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeView === "expiring"
                ? "bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300"
                : "text-foreground hover:bg-muted",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Clock className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate">7天临期</span>
            </span>
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-xs tabular-nums",
                counts.expiring > 0
                  ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                  : "text-muted-foreground",
              )}
            >
              {counts.expiring}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectView("expired")}
            aria-current={activeView === "expired" ? "page" : undefined}
            className={cn(
              "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeView === "expired"
                ? "bg-destructive/12 font-semibold text-destructive"
                : "text-foreground hover:bg-muted",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
              <span className="truncate">已过期</span>
            </span>
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-xs tabular-nums",
                counts.expired > 0
                  ? "bg-destructive/12 font-medium text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {counts.expired}
            </span>
          </button>
        </div>

        <div className="space-y-1 border-t pt-3">
          <div className="flex items-center justify-between gap-2 px-2.5">
            <span className="text-[11px] font-medium text-muted-foreground">AI 平台</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={onOpenManage}
            >
              <Settings2 className="mr-1 h-3.5 w-3.5" />
              管理
            </Button>
          </div>

          <div className="space-y-0.5">
            {platforms.map((platform) => {
              const count = counts.byPlatform[platform.id] ?? 0;
              const isSelected = activeView === platform.id;
              return (
                <button
                  key={platform.id}
                  type="button"
                  onClick={() => onSelectView(platform.id)}
                  aria-current={isSelected ? "page" : undefined}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isSelected
                      ? "bg-primary/12 font-semibold text-primary"
                      : "text-foreground hover:bg-muted",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PlatformIcon platformId={platform.id} platformName={platform.name} size="sm" />
                    <span className="truncate">{platform.name}</span>
                    {platform.pinned ? (
                      <Pin
                        className="h-3 w-3 shrink-0 text-muted-foreground"
                        aria-label="已置顶"
                      />
                    ) : null}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </aside>
  );
}

export function MobilePlatformBar({
  platforms,
  activeView,
  counts,
  onSelectView,
  onOpenManage,
}: PlatformSidebarProps) {
  return (
    <div className="flex items-center gap-2 lg:hidden">
      <div className="min-w-0 flex-1">
        <label htmlFor="ai-center-mobile-view" className="sr-only">
          切换平台或快捷筛选
        </label>
        <select
          id="ai-center-mobile-view"
          aria-label="切换平台或快捷筛选"
          value={activeView}
          onChange={(e) => onSelectView(e.target.value)}
          className="h-9 w-full rounded-lg border border-input bg-card px-2.5 text-sm font-medium text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <optgroup label="总览与快捷筛选">
            <option value="all">全部账号（{counts.all}）</option>
            <option value="carpool">全部拼车（{counts.carpool}）</option>
            <option value="expiring">7天临期（{counts.expiring}）</option>
            <option value="expired">已过期（{counts.expired}）</option>
          </optgroup>
          <optgroup label="AI 平台">
            {platforms.map((platform) => {
              const count = counts.byPlatform[platform.id] ?? 0;
              return (
                <option key={platform.id} value={platform.id}>
                  {platform.pinned ? "★ " : ""}
                  {platform.name}（{count}）
                </option>
              );
            })}
          </optgroup>
        </select>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 shrink-0 px-2.5 text-xs"
        onClick={onOpenManage}
      >
        <Settings2 className="mr-1 h-3.5 w-3.5" />
        管理平台
      </Button>
    </div>
  );
}

interface PlatformManageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platforms: readonly AiPlatform[];
  countsByPlatform: Record<string, number>;
  saving: boolean;
  conflictMessage: string | null;
  reloadingLatest: boolean;
  onReloadLatest: () => void;
  onAddPlatform: (name: string) => Promise<boolean>;
  onRenamePlatform: (platformId: string, name: string) => Promise<boolean>;
  onTogglePin: (platformId: string) => void;
  onMovePlatform: (platformId: string, direction: "up" | "down") => void;
  onDeletePlatform: (platformId: string) => void;
}

export function PlatformManageDialog({
  open,
  onOpenChange,
  platforms,
  countsByPlatform,
  saving,
  conflictMessage,
  reloadingLatest,
  onReloadLatest,
  onAddPlatform,
  onRenamePlatform,
  onTogglePin,
  onMovePlatform,
  onDeletePlatform,
}: PlatformManageDialogProps) {
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || !newName.trim()) return;
    const ok = await onAddPlatform(newName);
    if (ok) setNewName("");
  };

  const handleRenameSubmit = async (platformId: string) => {
    if (saving || !editingName.trim()) return;
    const ok = await onRenamePlatform(platformId, editingName);
    if (ok) {
      setEditingId(null);
      setEditingName("");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto" dismissMode="explicit">
        <DialogHeader>
          <DialogTitle>管理 AI 平台</DialogTitle>
          <DialogDescription>
            新增自定义平台、调整展示顺序、置顶常用平台；仅允许删除没有关联账号的空平台。
          </DialogDescription>
        </DialogHeader>

        {conflictMessage ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span>{conflictMessage}</span>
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

        <form onSubmit={(e) => void handleAdd(e)} className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor="ai-new-platform-name" className="text-xs">
              新增平台
            </Label>
            <Input
              id="ai-new-platform-name"
              value={newName}
              maxLength={LINK_FIELD_LIMITS.platformName}
              placeholder="例如：Cursor、Perplexity、Grok"
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <Button type="submit" size="sm" disabled={saving || newName.trim().length === 0}>
            {saving ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Plus className="mr-1 h-4 w-4" />}
            新增
          </Button>
        </form>

        <div className="space-y-2">
          {platforms.map((platform) => {
            const accountCount = countsByPlatform[platform.id] ?? 0;
            const isEditing = editingId === platform.id;
            const canUp = canMovePlatform(platforms, platform.id, "up");
            const canDown = canMovePlatform(platforms, platform.id, "down");

            return (
              <div
                key={platform.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <PlatformIcon platformId={platform.id} platformName={platform.name} size="sm" />
                  {isEditing ? (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Input
                        aria-label={`编辑平台名称 ${platform.name}`}
                        value={editingName}
                        maxLength={LINK_FIELD_LIMITS.platformName}
                        className="h-8 text-sm"
                        onChange={(e) => setEditingName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleRenameSubmit(platform.id);
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                            setEditingName("");
                          }
                        }}
                      />
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8 shrink-0"
                        aria-label={`保存平台名称 ${platform.name}`}
                        disabled={saving || editingName.trim().length === 0}
                        onClick={() => void handleRenameSubmit(platform.id)}
                      >
                        <Check className="h-4 w-4 text-emerald-600" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8 shrink-0"
                        aria-label="取消改名"
                        onClick={() => {
                          setEditingId(null);
                          setEditingName("");
                        }}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : (
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{platform.name}</span>
                        {platform.pinned ? (
                          <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                            置顶
                          </span>
                        ) : null}
                      </div>
                      <div className="text-xs text-muted-foreground">{accountCount} 个账号</div>
                    </div>
                  )}
                </div>

                {!isEditing ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      aria-label={`改名 ${platform.name}`}
                      title="改名"
                      disabled={saving}
                      onClick={() => {
                        setEditingId(platform.id);
                        setEditingName(platform.name);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      aria-label={`${platform.pinned ? "取消置顶" : "置顶"} ${platform.name}`}
                      title={platform.pinned ? "取消置顶" : "置顶"}
                      disabled={saving}
                      onClick={() => onTogglePin(platform.id)}
                    >
                      {platform.pinned ? (
                        <PinOff className="h-3.5 w-3.5 text-primary" />
                      ) : (
                        <Pin className="h-3.5 w-3.5" />
                      )}
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      aria-label={`上移 ${platform.name}`}
                      title="上移"
                      disabled={saving || !canUp}
                      onClick={() => onMovePlatform(platform.id, "up")}
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      aria-label={`下移 ${platform.name}`}
                      title="下移"
                      disabled={saving || !canDown}
                      onClick={() => onMovePlatform(platform.id, "down")}
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      aria-label={`删除 ${platform.name}`}
                      title={accountCount > 0 ? "仅可删除空平台" : "删除平台"}
                      disabled={saving || accountCount > 0}
                      onClick={() => onDeletePlatform(platform.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
