/**
 * AI 中心费用核算与拼车成员分摊格式化（纯函数）。
 *
 * 复用 custom/carpool/carpool-amounts.ts，严格校验必需币种汇率，缺失汇率绝不按 1:1 折算。
 */
import type { CarpoolMember } from "@/custom/carpool/api";
import {
  computeSubscriptionYourShare,
  hasValidRate,
  resolveMemberReceivable,
  round2,
  tryConvertCurrency,
  type AmountCalculationResult,
  type CarpoolCurrencyRates,
} from "@/custom/carpool/carpool-amounts";
import { daysBetweenDateOnly, isValidDateOnly, type DateOnly } from "@/lib/time/date-only";
import type { SubscriptionStatus } from "@/types/subscription";
import type { AiSourceSubscription } from "./api";

export const CNY = "CNY";
export const EXPIRING_WINDOW_DAYS = 7;

export interface AccountCostTarget {
  subscriptionId: string;
  subscription: AiSourceSubscription;
  effectiveStatus: SubscriptionStatus;
  isBuyout: boolean;
  isCarpoolActive: boolean;
}

export interface AccountMonthlyCost {
  includedInEffectiveSpend: boolean;
  isBuyout: boolean;
  grossNative: number;
  currency: string;
  grossCny: AmountCalculationResult;
  receivableCny: AmountCalculationResult;
  personalNative: AmountCalculationResult;
  personalCny: AmountCalculationResult;
}

export interface AccountsSummaryCost {
  totalAccounts: number;
  effectiveAccountCount: number;
  excludedInactiveCount: number;
  buyoutCount: number;
  grossMonthlyCny: AmountCalculationResult;
  receivableMonthlyCny: AmountCalculationResult;
  personalMonthlyCny: AmountCalculationResult;
}

function recordMissing(
  missing: Set<string>,
  rates: Record<string, number> | null | undefined,
  fromCurrency: string,
  toCurrency: string,
): void {
  let added = false;
  if (!hasValidRate(rates, fromCurrency)) {
    missing.add(fromCurrency);
    added = true;
  }
  if (!hasValidRate(rates, toCurrency)) {
    missing.add(toCurrency);
    added = true;
  }
  if (!added) missing.add(fromCurrency);
}

function convertToCnyResult(
  amount: number,
  currency: string,
  exchange: CarpoolCurrencyRates,
): AmountCalculationResult {
  if (!Number.isFinite(amount)) {
    return { ok: false, missingCurrencies: [currency] };
  }
  if (amount === 0 || currency === CNY) {
    return { ok: true, amount: Math.max(round2(amount), 0) };
  }
  const converted = tryConvertCurrency(amount, currency, CNY, exchange);
  if (converted === null) {
    const missing = new Set<string>();
    recordMissing(missing, exchange.rates, currency, CNY);
    return { ok: false, missingCurrencies: [...missing] };
  }
  return { ok: true, amount: Math.max(round2(converted), 0) };
}

/**
 * 计算单个账号的月均费用口径（月费、拼车月均应收、预计个人承担）：
 * - 过期、暂停、取消及一次性买断不纳入有效月支出；
 * - 仅当 plans 非空且 enabled 时计算拼车应收与个人承担；
 * - 复用 carpool-amounts.ts，绝不在缺汇率时 1:1 兜底。
 */
export function computeAccountMonthlyCost(
  account: Pick<AccountCostTarget, "subscription" | "effectiveStatus" | "isBuyout" | "isCarpoolActive">,
  exchange: CarpoolCurrencyRates,
): AccountMonthlyCost {
  const { subscription: sub, effectiveStatus, isBuyout, isCarpoolActive } = account;
  const includedInEffectiveSpend =
    !isBuyout && (effectiveStatus === "active" || effectiveStatus === "trial");

  const grossNative = Number.isFinite(sub.price) ? Math.max(round2(sub.price), 0) : 0;

  if (!includedInEffectiveSpend) {
    return {
      includedInEffectiveSpend: false,
      isBuyout,
      grossNative,
      currency: sub.currency,
      grossCny: { ok: true, amount: 0 },
      receivableCny: { ok: true, amount: 0 },
      personalNative: { ok: true, amount: 0 },
      personalCny: { ok: true, amount: 0 },
    };
  }

  const grossCny = convertToCnyResult(grossNative, sub.currency, exchange);

  if (!isCarpoolActive) {
    return {
      includedInEffectiveSpend: true,
      isBuyout: false,
      grossNative,
      currency: sub.currency,
      grossCny,
      receivableCny: { ok: true, amount: 0 },
      personalNative: { ok: true, amount: grossNative },
      personalCny: grossCny,
    };
  }

  // 拼车月均应收（按订阅内成员计算一次，与挂靠多少个计划无关，绝不重复算）。
  const receivableMissing = new Set<string>();
  let receivableTotalCny = 0;
  for (const member of sub.members) {
    const rec = resolveMemberReceivable(sub, member);
    if (!rec || rec.amount === 0) continue;
    const converted = tryConvertCurrency(rec.amount, rec.currency, CNY, exchange);
    if (converted === null) {
      recordMissing(receivableMissing, exchange.rates, rec.currency, CNY);
      continue;
    }
    receivableTotalCny += converted;
  }

  const receivableCny: AmountCalculationResult =
    receivableMissing.size > 0
      ? { ok: false, missingCurrencies: [...receivableMissing] }
      : { ok: true, amount: Math.max(round2(receivableTotalCny), 0) };

  const personalNative = computeSubscriptionYourShare(sub, exchange);
  const personalCny: AmountCalculationResult = personalNative.ok
    ? convertToCnyResult(personalNative.amount, sub.currency, exchange)
    : personalNative;

  return {
    includedInEffectiveSpend: true,
    isBuyout: false,
    grossNative,
    currency: sub.currency,
    grossCny,
    receivableCny,
    personalNative,
    personalCny,
  };
}

/** 汇总多条账号的有效月费、拼车月均应收、预计个人承担（按 subscriptionId 去重防重复计费）。 */
export function computeAccountsSummaryCost(
  accounts: readonly AccountCostTarget[],
  exchange: CarpoolCurrencyRates,
): AccountsSummaryCost {
  const seenIds = new Set<string>();
  const grossMissing = new Set<string>();
  const receivableMissing = new Set<string>();
  const personalMissing = new Set<string>();

  let grossSum = 0;
  let receivableSum = 0;
  let personalSum = 0;
  let effectiveAccountCount = 0;
  let excludedInactiveCount = 0;
  let buyoutCount = 0;

  for (const account of accounts) {
    if (seenIds.has(account.subscriptionId)) continue;
    seenIds.add(account.subscriptionId);

    if (account.isBuyout) {
      buyoutCount += 1;
      continue;
    }

    const cost = computeAccountMonthlyCost(account, exchange);
    if (!cost.includedInEffectiveSpend) {
      excludedInactiveCount += 1;
      continue;
    }

    effectiveAccountCount += 1;

    if (cost.grossCny.ok) grossSum += cost.grossCny.amount;
    else for (const c of cost.grossCny.missingCurrencies) grossMissing.add(c);

    if (cost.receivableCny.ok) receivableSum += cost.receivableCny.amount;
    else for (const c of cost.receivableCny.missingCurrencies) receivableMissing.add(c);

    if (cost.personalCny.ok) personalSum += cost.personalCny.amount;
    else for (const c of cost.personalCny.missingCurrencies) personalMissing.add(c);
  }

  return {
    totalAccounts: seenIds.size,
    effectiveAccountCount,
    excludedInactiveCount,
    buyoutCount,
    grossMonthlyCny:
      grossMissing.size > 0
        ? { ok: false, missingCurrencies: [...grossMissing] }
        : { ok: true, amount: Math.max(round2(grossSum), 0) },
    receivableMonthlyCny:
      receivableMissing.size > 0
        ? { ok: false, missingCurrencies: [...receivableMissing] }
        : { ok: true, amount: Math.max(round2(receivableSum), 0) },
    personalMonthlyCny:
      personalMissing.size > 0
        ? { ok: false, missingCurrencies: [...personalMissing] }
        : { ok: true, amount: Math.max(round2(personalSum), 0) },
  };
}

export function formatMoney(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

export function formatCny(amount: number): string {
  return `¥${amount.toFixed(2)}`;
}

export function formatMemberShareText(
  member: CarpoolMember,
  sub: Pick<AiSourceSubscription, "currency" | "splitMode">,
): string {
  if (sub.splitMode === "custom") {
    if (member.monthlyAmountCny != null) return `${formatCny(member.monthlyAmountCny)}/月`;
    return `${formatMoney(member.amount, member.currency ?? sub.currency)}/月`;
  }
  return `${formatMoney(member.amount, sub.currency)}/月`;
}

export function getMemberExpiryState(
  member: CarpoolMember,
  today: DateOnly | string,
): { text: string; tone: "expired" | "warning" | "normal" } | null {
  const expiry = member.effectiveExpiry;
  if (!expiry || !isValidDateOnly(expiry)) return null;
  const days = daysBetweenDateOnly(today, expiry);
  if (days < 0) return { text: `已过期 (${expiry})`, tone: "expired" };
  const threshold =
    member.reminderDays >= 0 ? Math.max(member.reminderDays, EXPIRING_WINDOW_DAYS) : EXPIRING_WINDOW_DAYS;
  if (days === 0) return { text: "今天到期", tone: "warning" };
  if (days <= threshold) return { text: `${days}天后到期`, tone: "warning" };
  return { text: expiry, tone: "normal" };
}
