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

function SummaryCell({
  mobileLabel,
  desktopLabel,
  sublabel,
  result,
  accent,
}: {
  mobileLabel: string;
  desktopLabel: string;
  sublabel?: string;
  result: AmountCalculationResult;
  accent?: "primary" | "emerald";
}) {
  const formatted = renderAmount(result);
  return (
    <div className="min-w-0 px-2 py-2 sm:rounded-xl sm:border sm:bg-card sm:px-3.5 sm:py-2.5 sm:shadow-xs">
      <div className="flex items-baseline justify-between gap-1.5">
        <span className="truncate text-[11px] font-medium text-muted-foreground sm:hidden">
          {mobileLabel}
        </span>
        <span className="hidden truncate text-xs font-medium text-muted-foreground sm:inline">
          {desktopLabel}
        </span>
        {sublabel ? (
          <span className="hidden shrink-0 text-[11px] text-muted-foreground/80 sm:inline">
            {sublabel}
          </span>
        ) : null}
      </div>
      <div
        className={cn(
          "mt-0.5 truncate text-sm font-semibold tracking-tight tabular-nums sm:mt-1 sm:text-xl",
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

  const hasExclusions = activeSummary.excludedInactiveCount > 0 || activeSummary.buyoutCount > 0;

  return (
    <section aria-label="费用概览" className="space-y-1.5 sm:space-y-2">
      <div className="grid grid-cols-3 divide-x rounded-xl border bg-card shadow-xs sm:gap-2.5 sm:divide-x-0 sm:border-0 sm:bg-transparent sm:shadow-none">
        <SummaryCell
          mobileLabel={isFiltered ? "筛选月费" : "有效月费"}
          desktopLabel={isFiltered ? "筛选有效月费" : `${scopeLabel} · 有效月费`}
          sublabel={`${activeSummary.effectiveAccountCount} 个有效`}
          result={activeSummary.grossMonthlyCny}
        />
        <SummaryCell
          mobileLabel={isFiltered ? "筛选应收" : "拼车应收"}
          desktopLabel={isFiltered ? "筛选拼车月均应收" : "拼车月均应收"}
          sublabel="预计应收"
          result={activeSummary.receivableMonthlyCny}
          accent="emerald"
        />
        <SummaryCell
          mobileLabel={isFiltered ? "筛选个人" : "个人承担"}
          desktopLabel={isFiltered ? "筛选预计个人承担" : "预计个人承担"}
          sublabel="扣减应收后"
          result={activeSummary.personalMonthlyCny}
          accent="primary"
        />
      </div>

      {isFiltered ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground sm:px-3 sm:text-xs">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="font-medium text-foreground">
              {scopeLabel}合计（{scopeSummary.totalAccounts} 个）：
            </span>
            <span className="tabular-nums">月费 {scopeGross.text}</span>
            <span className="tabular-nums">应收 {scopeReceivable.text}</span>
            <span className="tabular-nums font-medium text-foreground">
              个人 {scopePersonal.text}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="text-primary">筛选后 {filteredSummary.totalAccounts} 个</span>
            {activeSummary.excludedInactiveCount > 0 ? (
              <span>已排除 {activeSummary.excludedInactiveCount} 个过期/停用</span>
            ) : null}
            {activeSummary.buyoutCount > 0 ? (
              <span>含 {activeSummary.buyoutCount} 个买断</span>
            ) : null}
          </div>
        </div>
      ) : hasExclusions ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-0.5 text-[11px] text-muted-foreground">
          <span>
            {scopeLabel}共 {scopeSummary.totalAccounts} 个，{activeSummary.effectiveAccountCount} 个有效
          </span>
          {activeSummary.excludedInactiveCount > 0 ? (
            <span>已排除 {activeSummary.excludedInactiveCount} 个过期/停用</span>
          ) : null}
          {activeSummary.buyoutCount > 0 ? (
            <span>含 {activeSummary.buyoutCount} 个买断不计月费</span>
          ) : null}
        </div>
      ) : null}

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
