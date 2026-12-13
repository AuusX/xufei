/**
 * AI 中心「套餐标价」管理弹窗。
 *
 * - 展示当前平台或全部账号下已出现的套餐及其平台、来源（默认标价 / 自定义标价 / 未定价）、影响账号数。
 * - 支持修改美元月标价（0..999999.99，最多两位小数）、恢复预设（未知档则清空），只保存手动覆盖。
 * - 明确提示同平台同套餐共用、仅影响筛选排序不修改实付金额与月费统计。
 * - 支持隐私模式隐藏自定义套餐名、409 冲突保留草稿与显式重载、未保存修改放弃确认。
 */
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Eye,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Tag,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { AiPlanPrice, AiPlatform } from "./api";
import {
  buildNextPlanPrices,
  buildPlanPriceManagerEntries,
  formatUsdCents,
  formatUsdInputValue,
  isSafeGenericPlanLabel,
  maskPlanForPrivacy,
  parseUsdToCents,
  type PlanFilterTarget,
  type PlanPriceManagerEntry,
  type PlanPriceOverridePatch,
} from "./ai-center-plan-prices";
import { PlatformIcon } from "./platform-icons";

interface DraftRowEdit {
  raw: string;
  restorePreset: boolean;
}

interface PlanPriceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platforms: readonly AiPlatform[];
  accounts: readonly PlanFilterTarget[];
  planPrices: readonly AiPlanPrice[];
  activePlatform: AiPlatform | null;
  privacyMode: boolean;
  onExitPrivacyMode: () => void;
  saving: boolean;
  conflictMessage: string | null;
  reloadingLatest: boolean;
  reloadVersion: number;
  onReloadLatest: () => void;
  onSavePlanPrices: (nextPlanPrices: AiPlanPrice[]) => Promise<boolean>;
}

function evaluateRowDraft(
  entry: PlanPriceManagerEntry,
  edit: DraftRowEdit | undefined,
): {
  inputValue: string;
  error: string | null;
  patch: PlanPriceOverridePatch | null;
  previewSource: "manual" | "preset" | "none";
  previewUsdCents: number | null;
  canRestorePreset: boolean;
  canClear: boolean;
} {
  if (!edit) {
    return {
      inputValue: formatUsdInputValue(entry.effectiveUsdCents),
      error: null,
      patch: null,
      previewSource: entry.source,
      previewUsdCents: entry.effectiveUsdCents,
      canRestorePreset: entry.presetUsdCents !== null && entry.manualUsdCents !== null,
      canClear: entry.presetUsdCents === null && entry.manualUsdCents !== null,
    };
  }

  if (edit.restorePreset) {
    const needsRemoval = entry.manualUsdCents !== null;
    return {
      inputValue:
        entry.presetUsdCents !== null ? formatUsdInputValue(entry.presetUsdCents) : "",
      error: null,
      patch: needsRemoval
        ? { platformId: entry.platformId, planKey: entry.planKey, usdCents: null }
        : null,
      previewSource: entry.presetUsdCents !== null ? "preset" : "none",
      previewUsdCents: entry.presetUsdCents,
      canRestorePreset: false,
      canClear: false,
    };
  }

  const parsed = parseUsdToCents(edit.raw);
  if (!parsed.ok) {
    return {
      inputValue: edit.raw,
      error: parsed.message,
      patch: null,
      previewSource: entry.source,
      previewUsdCents: entry.effectiveUsdCents,
      canRestorePreset: entry.presetUsdCents !== null,
      canClear: entry.presetUsdCents === null && edit.raw.trim().length > 0,
    };
  }

  // 留空：有预设则恢复预设（移除手动覆盖），无预设则清空为未定价。
  if (parsed.usdCents === null) {
    const needsRemoval = entry.manualUsdCents !== null;
    return {
      inputValue: edit.raw,
      error: null,
      patch: needsRemoval
        ? { platformId: entry.platformId, planKey: entry.planKey, usdCents: null }
        : null,
      previewSource: entry.presetUsdCents !== null ? "preset" : "none",
      previewUsdCents: entry.presetUsdCents,
      canRestorePreset: entry.presetUsdCents !== null,
      canClear: false,
    };
  }

  // 与预设一致时，移除多余手动覆盖，只存真正的手动覆盖。
  if (entry.presetUsdCents !== null && parsed.usdCents === entry.presetUsdCents) {
    const needsRemoval = entry.manualUsdCents !== null;
    return {
      inputValue: edit.raw,
      error: null,
      patch: needsRemoval
        ? { platformId: entry.platformId, planKey: entry.planKey, usdCents: null }
        : null,
      previewSource: "preset",
      previewUsdCents: entry.presetUsdCents,
      canRestorePreset: false,
      canClear: false,
    };
  }

  const unchangedManual =
    entry.manualUsdCents !== null && entry.manualUsdCents === parsed.usdCents;
  return {
    inputValue: edit.raw,
    error: null,
    patch: unchangedManual
      ? null
      : { platformId: entry.platformId, planKey: entry.planKey, usdCents: parsed.usdCents },
    previewSource: "manual",
    previewUsdCents: parsed.usdCents,
    canRestorePreset: entry.presetUsdCents !== null,
    canClear: entry.presetUsdCents === null,
  };
}

export function PlanPriceDialog({
  open,
  onOpenChange,
  platforms,
  accounts,
  planPrices,
  activePlatform,
  privacyMode,
  onExitPrivacyMode,
  saving,
  conflictMessage,
  reloadingLatest,
  reloadVersion,
  onReloadLatest,
  onSavePlanPrices,
}: PlanPriceDialogProps) {
  const [scope, setScope] = useState<"platform" | "all">(() =>
    activePlatform ? "platform" : "all",
  );
  const [draftEdits, setDraftEdits] = useState<Record<string, DraftRowEdit>>({});
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // 打开弹窗时按当前页面上下文重置默认范围并清空旧草稿。
  useEffect(() => {
    if (open) {
      setScope(activePlatform ? "platform" : "all");
      setDraftEdits({});
      setConfirmDiscard(false);
    }
  }, [open, activePlatform?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 显式点击「加载最新数据」成功后再重置草稿到远端最新值。
  useEffect(() => {
    if (reloadVersion > 0) {
      setDraftEdits({});
      setConfirmDiscard(false);
    }
  }, [reloadVersion]);

  const allEntries = useMemo(
    () => buildPlanPriceManagerEntries(platforms, accounts, planPrices, null),
    [accounts, planPrices, platforms],
  );

  const visibleEntries = useMemo(() => {
    if (scope === "platform" && activePlatform) {
      return allEntries.filter((entry) => entry.platformId === activePlatform.id);
    }
    return allEntries;
  }, [activePlatform, allEntries, scope]);

  const evaluatedAll = useMemo(() => {
    const map = new Map<string, ReturnType<typeof evaluateRowDraft>>();
    const patches: PlanPriceOverridePatch[] = [];
    let hasError = false;
    for (const entry of allEntries) {
      const evaluated = evaluateRowDraft(entry, draftEdits[entry.compositeKey]);
      map.set(entry.compositeKey, evaluated);
      if (evaluated.error) hasError = true;
      if (evaluated.patch) patches.push(evaluated.patch);
    }
    return { map, patches, hasError };
  }, [allEntries, draftEdits]);

  const hasDirtyChanges = evaluatedAll.patches.length > 0 || evaluatedAll.hasError;

  const hasHiddenCustomPlans = useMemo(
    () => privacyMode && visibleEntries.some((entry) => !isSafeGenericPlanLabel(entry.planDisplay)),
    [privacyMode, visibleEntries],
  );

  const requestClose = () => {
    if (saving) return;
    if (hasDirtyChanges && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    setDraftEdits({});
    setConfirmDiscard(false);
    onOpenChange(false);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || reloadingLatest || evaluatedAll.hasError || evaluatedAll.patches.length === 0) {
      return;
    }
    const validPlatformIds = new Set(platforms.map((p) => p.id));
    const nextPlanPrices = buildNextPlanPrices(planPrices, validPlatformIds, evaluatedAll.patches);
    const ok = await onSavePlanPrices(nextPlanPrices);
    if (ok) {
      setDraftEdits({});
      setConfirmDiscard(false);
      onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          requestClose();
          return;
        }
        onOpenChange(true);
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] max-w-2xl flex-col overflow-hidden p-4 sm:p-6"
        dismissMode="explicit"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Tag className="h-4 w-4 text-primary" />
            <span>套餐标价</span>
          </DialogTitle>
          <DialogDescription>
            同平台同套餐共用一条美元标价（月），仅影响列表筛选与排序，不会修改实付金额、月费或拼车分摊统计。
          </DialogDescription>
        </DialogHeader>

        {activePlatform ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="切换套餐标价范围"
              className="inline-flex rounded-lg border bg-muted/40 p-0.5"
            >
              <button
                type="button"
                aria-pressed={scope === "platform"}
                onClick={() => setScope("platform")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition",
                  scope === "platform"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                当前平台（{activePlatform.name}）
              </button>
              <button
                type="button"
                aria-pressed={scope === "all"}
                onClick={() => setScope("all")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition",
                  scope === "all"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                全部账号（{allEntries.length}）
              </button>
            </div>
            <span className="text-[11px] text-muted-foreground">
              仅保存手动覆盖 · 单位 USD
            </span>
          </div>
        ) : (
          <div className="flex shrink-0 items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>共 {visibleEntries.length} 个已出现套餐</span>
            <span>仅保存手动覆盖 · 单位 USD</span>
          </div>
        )}

        {privacyMode ? (
          <div
            role="status"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>
                {hasHiddenCustomPlans
                  ? "隐私模式已隐藏自定义套餐名，相关行暂停编辑。"
                  : "当前处于隐私模式，自定义套餐名不会明文展示。"}
              </span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2 text-xs"
              onClick={onExitPrivacyMode}
            >
              <Eye className="mr-1 h-3.5 w-3.5" />
              退出隐私模式
            </Button>
          </div>
        ) : null}

        {conflictMessage ? (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <span>{conflictMessage}（当前修改草稿已保留）</span>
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

        {confirmDiscard ? (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>有未保存的套餐标价修改，确定放弃并关闭吗？</span>
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={() => setConfirmDiscard(false)}
              >
                继续编辑
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setDraftEdits({});
                  setConfirmDiscard(false);
                  onOpenChange(false);
                }}
              >
                放弃修改
              </Button>
            </div>
          </div>
        ) : null}

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
            {visibleEntries.length === 0 ? (
              <div className="rounded-xl border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">
                {scope === "platform" && activePlatform
                  ? `「${activePlatform.name}」下暂无已设置套餐名的账号。请先在账号明细中填写或同步套餐名称。`
                  : "当前暂无已设置套餐名的账号。请先关联订阅或在账号明细中填写套餐名称。"}
              </div>
            ) : (
              visibleEntries.map((entry, idx) => {
                const isCustomMasked = privacyMode && !isSafeGenericPlanLabel(entry.planDisplay);
                const displayPlan = isCustomMasked
                  ? maskPlanForPrivacy(entry.planDisplay)
                  : entry.planDisplay;
                const evaluated = evaluatedAll.map.get(entry.compositeKey)!;
                const safeInputLabel = isCustomMasked
                  ? `${entry.platformName} 隐藏套餐 #${idx + 1} 美元标价`
                  : `${entry.platformName} ${entry.planDisplay} 美元标价`;

                return (
                  <div
                    key={entry.compositeKey}
                    className="flex flex-col gap-2 rounded-xl border bg-card p-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-3 sm:py-2.5"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <PlatformIcon
                          platformId={entry.platformId}
                          platformName={entry.platformName}
                          size="sm"
                        />
                        <span className="truncate text-xs font-medium text-muted-foreground">
                          {entry.platformName}
                        </span>
                        <span className="text-muted-foreground/50">·</span>
                        <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                          {displayPlan}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium",
                            evaluated.previewSource === "manual"
                              ? "border-primary/30 bg-primary/10 text-primary"
                              : evaluated.previewSource === "preset"
                                ? "border-border bg-muted/60 text-muted-foreground"
                                : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                          )}
                        >
                          {evaluated.previewSource === "manual"
                            ? "自定义标价"
                            : evaluated.previewSource === "preset"
                              ? "默认标价"
                              : "未定价"}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted-foreground">
                        <span>影响 {entry.accountCount} 个账号</span>
                        {entry.presetUsdCents !== null ? (
                          <span className="tabular-nums">
                            预设标价 {formatUsdCents(entry.presetUsdCents)}
                          </span>
                        ) : (
                          <span>无离线预设</span>
                        )}
                      </div>

                      {evaluated.error ? (
                        <p className="text-[11px] text-destructive">{evaluated.error}</p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <div className="relative w-28 sm:w-32">
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-xs font-medium text-muted-foreground"
                        >
                          $
                        </span>
                        <Input
                          aria-label={safeInputLabel}
                          value={evaluated.inputValue}
                          disabled={saving || isCustomMasked}
                          inputMode="decimal"
                          placeholder="未定价"
                          onChange={(e) => {
                            setConfirmDiscard(false);
                            setDraftEdits((prev) => ({
                              ...prev,
                              [entry.compositeKey]: {
                                raw: e.target.value,
                                restorePreset: false,
                              },
                            }));
                          }}
                          className="h-8 pl-6 text-right text-sm tabular-nums"
                        />
                      </div>

                      {entry.presetUsdCents !== null ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={saving || isCustomMasked || !evaluated.canRestorePreset}
                          aria-label={
                            isCustomMasked
                              ? `恢复预设 ${entry.platformName} 隐藏套餐 #${idx + 1}`
                              : `恢复预设 ${entry.platformName} ${entry.planDisplay}`
                          }
                          onClick={() => {
                            setConfirmDiscard(false);
                            setDraftEdits((prev) => {
                              if (entry.manualUsdCents === null) {
                                const next = { ...prev };
                                delete next[entry.compositeKey];
                                return next;
                              }
                              return {
                                ...prev,
                                [entry.compositeKey]: {
                                  raw: formatUsdInputValue(entry.presetUsdCents),
                                  restorePreset: true,
                                },
                              };
                            });
                          }}
                        >
                          <RotateCcw className="mr-1 h-3.5 w-3.5" />
                          恢复预设
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive"
                          disabled={saving || isCustomMasked || !evaluated.canClear}
                          aria-label={
                            isCustomMasked
                              ? `清空标价 ${entry.platformName} 隐藏套餐 #${idx + 1}`
                              : `清空标价 ${entry.platformName} ${entry.planDisplay}`
                          }
                          onClick={() => {
                            setConfirmDiscard(false);
                            setDraftEdits((prev) => {
                              if (entry.manualUsdCents === null) {
                                const next = { ...prev };
                                delete next[entry.compositeKey];
                                return next;
                              }
                              return {
                                ...prev,
                                [entry.compositeKey]: {
                                  raw: "",
                                  restorePreset: true,
                                },
                              };
                            });
                          }}
                        >
                          <Trash2 className="mr-1 h-3.5 w-3.5" />
                          清空
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-3">
            <span className="text-xs text-muted-foreground">
              {evaluatedAll.hasError
                ? "请先修正标价输入格式"
                : evaluatedAll.patches.length > 0
                  ? `待保存 ${evaluatedAll.patches.length} 项标价修改`
                  : "未作修改"}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={requestClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={
                  saving ||
                  reloadingLatest ||
                  evaluatedAll.hasError ||
                  evaluatedAll.patches.length === 0
                }
              >
                {saving ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="mr-1.5 h-3.5 w-3.5" />
                )}
                保存标价
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
