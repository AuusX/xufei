/**
 * 拼车卡片与统计条的跨币种金额折算纯函数。
 *
 * 与 Worker 侧 `store.ts` 的 `resolveMemberReceivable` / `computeStats` 保持完全一致的应收口径：
 * - 仅 `sub.enabled && member.collectible` 计入；
 * - 均摊模式取订阅币种与 `member.amount`；
 * - 自定义模式有 `monthlyAmountCny`（含 `0`）优先取人民币实付，否则取 `member.currency ?? sub.currency` 与 `member.amount`。
 *
 * 换汇前显式校验 `rates` 是否同时包含源币种与目标币种的有效正汇率，
 * 防止 `useExchangeRates().convert` 缺汇率时静默按 1:1 折算导致错账。
 */
import type { CarpoolMember, CarpoolSubscription } from "@/custom/carpool/api";

const CNY = "CNY";

export interface CarpoolCurrencyRates {
  rates?: Record<string, number> | null;
  convert: (amount: number, fromCurrency: string, toCurrency: string) => number;
}

export type AmountCalculationResult =
  | { ok: true; amount: number }
  | { ok: false; missingCurrencies: string[] };

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function hasValidRate(rates: Record<string, number> | null | undefined, currency: string): boolean {
  if (!rates || !currency || !Object.hasOwn(rates, currency)) return false;
  const rate = rates[currency];
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0;
}

/**
 * 安全换汇：同币种或零金额直接返回，不依赖汇率表；
 * 非零跨币种金额要求源/目标币种均具备有效正汇率，缺失时返回 null（绝不静默 1:1）。
 */
export function tryConvertCurrency(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  exchange: CarpoolCurrencyRates,
): number | null {
  if (!Number.isFinite(amount)) return null;
  if (amount === 0 || fromCurrency === toCurrency) return amount;
  if (!hasValidRate(exchange.rates, fromCurrency) || !hasValidRate(exchange.rates, toCurrency)) {
    return null;
  }
  const converted = exchange.convert(amount, fromCurrency, toCurrency);
  return Number.isFinite(converted) ? converted : null;
}

export function resolveMemberReceivable(
  sub: Pick<CarpoolSubscription, "enabled" | "splitMode" | "currency">,
  member: Pick<CarpoolMember, "collectible" | "amount" | "monthlyAmountCny" | "currency">,
): { currency: string; amount: number } | null {
  if (!sub.enabled || !member.collectible) return null;
  if (sub.splitMode === "equal") {
    return { currency: sub.currency, amount: member.amount };
  }
  if (member.monthlyAmountCny != null) {
    return { currency: CNY, amount: member.monthlyAmountCny };
  }
  return { currency: member.currency || sub.currency, amount: member.amount };
}

function recordMissingRates(
  missing: Set<string>,
  rates: Record<string, number> | null | undefined,
  fromCurrency: string,
  toCurrency: string,
): void {
  let recorded = false;
  if (!hasValidRate(rates, fromCurrency)) {
    missing.add(fromCurrency);
    recorded = true;
  }
  if (!hasValidRate(rates, toCurrency)) {
    missing.add(toCurrency);
    recorded = true;
  }
  if (!recorded) missing.add(fromCurrency);
}

/**
 * 计算单辆车「你承担」的月均份额（订阅币种）：
 * - 同币种 / 均摊 / 关闭拼车 / 零金额无需汇率即可算出；
 * - 跨币种先折算到订阅币种累计，再统一舍入并截断非负；
 * - 任一必需币种缺有效汇率时返回 `{ ok: false, missingCurrencies }`，禁止显示 1:1 错账。
 */
export function computeSubscriptionYourShare(
  sub: Pick<CarpoolSubscription, "price" | "currency" | "enabled" | "splitMode" | "members">,
  exchange: CarpoolCurrencyRates,
): AmountCalculationResult {
  const missing = new Set<string>();
  let convertedMemberTotal = 0;

  for (const member of sub.members) {
    const receivable = resolveMemberReceivable(sub, member);
    if (!receivable || receivable.amount === 0) continue;
    const converted = tryConvertCurrency(receivable.amount, receivable.currency, sub.currency, exchange);
    if (converted === null) {
      recordMissingRates(missing, exchange.rates, receivable.currency, sub.currency);
      continue;
    }
    convertedMemberTotal += converted;
  }

  if (missing.size > 0) {
    return { ok: false, missingCurrencies: [...missing] };
  }

  return { ok: true, amount: Math.max(round2(sub.price - convertedMemberTotal), 0) };
}

/**
 * 将后端按币种分桶的月应收折算为人民币合计；任一非零外币缺汇率时返回不可计算，避免静默 1:1 误导。
 */
export function computeReceivableTotalCny(
  receivableByCurrency: Record<string, number>,
  exchange: CarpoolCurrencyRates,
): AmountCalculationResult {
  const missing = new Set<string>();
  let total = 0;

  for (const [currency, amount] of Object.entries(receivableByCurrency)) {
    if (!Number.isFinite(amount)) {
      missing.add(currency);
      continue;
    }
    if (amount === 0 || currency === CNY) {
      total += amount;
      continue;
    }
    const converted = tryConvertCurrency(amount, currency, CNY, exchange);
    if (converted === null) {
      recordMissingRates(missing, exchange.rates, currency, CNY);
      continue;
    }
    total += converted;
  }

  if (missing.size > 0) {
    return { ok: false, missingCurrencies: [...missing] };
  }

  return { ok: true, amount: Math.max(round2(total), 0) };
}
