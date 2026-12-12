/**
 * AI 中心费用汇总条。
 *
 * 展示：有效月费、拼车月均应收（非已收）、预计个人承担。
 * 同时区分「平台合计」（当前平台/视图基线）与「筛选后合计」（检索/自用/拼车筛选后的子集），
 * 过期/暂停/取消与一次性买断均不纳入有效月支出；缺失汇率时明确提示不可计算，绝不 1:1 兜底。
 */
import { AlertTriangle } from "lucide-react";
import type { AmountCalculationResult } from "@/custom/carpool/carpool-amounts";
import { cn } from "@/lib/utils";
import { formatCny, type AccountsSummaryCost } from "./ai-center-model";

interface CostSummaryBarProps {
  scopeLabel: string;
  scopeSummary: AccountsSummaryCost;
  filteredSummary: AccountsSummaryCost;
  isFiltered: boolean;
  ratesError: string | null;
}

function renderAmount(result: AmountCalculationResult): { text: string; missing: boolean } {
  if (result.ok) {
    return { text: formatCny(result.amount), missing: false };
  }
  return { text: "暂不可计算", missing: true };
}

function collectMissingCurrencies(summary: AccountsSummaryCost): string[] {
  const missing = new Set<string>();
  if (!summary.grossMonthlyCny.ok) {
    for (const c of summary.grossMonthlyCny.missingCurrencies) missing.add(c);
  }
  if (!summary.receivableMonthlyCny.ok) {
    for (const c of summary.receivableMonthlyCny.missingCurrencies) missing.add(c);
  }
  if (!summary.personalMonthlyCny.ok) {
    for (const c of summary.personalMonthlyCny.missingCurrencies) missing.add(c);
  }
  return [...missing];
}

function MetricCard({
  label,
  sublabel,
  result,
  accent,
}: {
  label: string;
  sublabel: string;
  result: AmountCalculationResult;
  accent?: "primary" | "emerald";
}) {
  const formatted = renderAmount(result);
  return (
    <div className="min-w-0 rounded-xl border bg-card px-3.5 py-2.5 shadow-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-xs font-medium text-muted-foreground">{label}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground/80">{sublabel}</span>
      </div>
      <div
        className={cn(
          "mt-1 truncate text-lg font-semibold tracking-tight tabular-nums sm:text-xl",
          formatted.missing
            ? "text-amber-600 dark:text-amber-400"
            : accent === "primary"
              ? "text-primary"
              : accent === "emerald"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-foreground",
        )}
      >
        {formatted.text}
      </div>
    </div>
  );
}

export function CostSummaryBar({
  scopeLabel,
  scopeSummary,
  filteredSummary,
  isFiltered,
  ratesError,
}: CostSummaryBarProps) {
  const activeSummary = isFiltered ? filteredSummary : scopeSummary;
  const missingCurrencies = Array.from(
    new Set([...collectMissingCurrencies(scopeSummary), ...collectMissingCurrencies(filteredSummary)]),
  );

  const scopeGross = renderAmount(scopeSummary.grossMonthlyCny);
  const scopeReceivable = renderAmount(scopeSummary.receivableMonthlyCny);
  const scopePersonal = renderAmount(scopeSummary.personalMonthlyCny);

  return (
    <section aria-label="费用概览" className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <MetricCard
          label={isFiltered ? "筛选有效月费" : `${scopeLabel} · 有效月费`}
          sublabel={`${activeSummary.effectiveAccountCount} 个有效`}
          result={activeSummary.grossMonthlyCny}
        />
        <MetricCard
          label={isFiltered ? "筛选拼车月均应收" : `${scopeLabel} · 拼车月均应收`}
          sublabel="预计应收"
          result={activeSummary.receivableMonthlyCny}
          accent="emerald"
        />
        <MetricCard
          label={isFiltered ? "筛选预计个人承担" : `${scopeLabel} · 预计个人承担`}
          sublabel="扣减应收后"
          result={activeSummary.personalMonthlyCny}
          accent="primary"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-medium text-foreground">
            平台合计（{scopeLabel} · {scopeSummary.totalAccounts} 个）：
          </span>
          <span className="tabular-nums">月费 {scopeGross.text}</span>
          <span className="tabular-nums">拼车月均应收 {scopeReceivable.text}</span>
          <span className="tabular-nums font-medium text-foreground">预计个人承担 {scopePersonal.text}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {isFiltered ? (
            <span className="text-primary">
              筛选后共 {filteredSummary.totalAccounts} 个账号（上方卡片为筛选后合计）
            </span>
          ) : null}
          {activeSummary.excludedInactiveCount > 0 ? (
            <span>已排除 {activeSummary.excludedInactiveCount} 个过期/暂停/取消</span>
          ) : null}
          {activeSummary.buyoutCount > 0 ? (
            <span>含 {activeSummary.buyoutCount} 个一次性买断不计月费</span>
          ) : null}
        </div>
      </div>

      {missingCurrencies.length > 0 ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            缺少 {missingCurrencies.join(" / ")} 对人民币的有效汇率，相关外币合计暂不可计算（不会按 1:1 折算）。
          </span>
        </div>
      ) : null}

      {ratesError ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          实时汇率获取失败，外币金额按本地快照折算，可能与最新汇率略有差异。
        </p>
      ) : null}
    </section>
  );
}
