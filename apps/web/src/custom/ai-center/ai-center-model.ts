/**
 * AI 中心核心领域模型：字段来源解析、隐私脱敏、有效状态排序与检索筛选。
 *
 * 费用核算在 `ai-center-costs.ts`，平台管理与草稿校验在 `ai-center-platforms.ts`，
 * 这里统一导出常用符号供视图层消费。
 */
import { isOneTimeBuyout, isOneTimeFixedTerm } from "@/lib/subscription-billing";
import {
  assertDateOnly,
  daysBetweenDateOnly,
  isValidDateOnly,
  type DateOnly,
} from "@/lib/time/date-only";
import { getEffectiveSubscriptionStatus } from "@/modules/subscriptions/domain/subscription-status";
import type { BillingCycle, CustomCycleUnit, SubscriptionStatus } from "@/types/subscription";
import type { AiAccountStatus, AiLink, AiPlanPrice, AiPlatform, AiSourceSubscription } from "./api";
import { EXPIRING_WINDOW_DAYS } from "./ai-center-costs";
import {
  decodePlanFilterValue,
  HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
  isSafeGenericPlanLabel,
  normalizePlanKey,
  resolvePlanListPrice,
  resolvePriceTier,
  UNSET_PLAN_FILTER_VALUE,
  type PriceSortOrder,
  type ResolvedPlanListPrice,
} from "./ai-center-plan-prices";
import { isAiAccountStatus, isPlatformView, type AiCenterViewId } from "./ai-center-platforms";

export * from "./ai-center-costs";
export * from "./ai-center-plan-prices";
export * from "./ai-center-platforms";

export type AccountModeFilter = "all" | "solo" | "carpool";

export type FieldSource = "manual" | "carpool" | "hints" | "subscription" | "none";

export interface ResolvedField {
  value: string;
  source: FieldSource;
}

export const FIELD_SOURCE_LABELS: Record<FieldSource, string> = {
  manual: "手动覆盖",
  carpool: "拼车实时",
  hints: "订阅提取",
  subscription: "原始订阅",
  none: "未设置",
};

export const ACCOUNT_STATUS_LABELS: Record<AiAccountStatus, string> = {
  normal: "正常",
  backup: "备用",
  restricted: "受限",
  banned: "封禁",
  archived: "弃用",
};

export const SUBSCRIPTION_STATUS_LABELS: Record<SubscriptionStatus, string> = {
  active: "生效中",
  trial: "试用中",
  paused: "已暂停",
  cancelled: "已取消",
  expired: "已过期",
};

export const BILLING_CYCLE_LABELS: Record<string, string> = {
  weekly: "周付",
  monthly: "月付",
  quarterly: "季付",
  "semi-annual": "半年付",
  semiannual: "半年付",
  annual: "年付",
  yearly: "年付",
  custom: "自定义周期",
  "one-time": "一次性",
};

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  credit_card: "信用卡",
  debit_card: "借记卡",
  alipay: "支付宝",
  wechat: "微信支付",
  paypal: "PayPal",
  apple_pay: "Apple Pay",
  google_pay: "Google Pay",
  bank_transfer: "银行转账",
  crypto: "加密货币",
  stripe: "Stripe",
  other: "其他",
};

const VALID_SUBSCRIPTION_STATUSES = new Set<string>([
  "active",
  "trial",
  "paused",
  "cancelled",
  "expired",
]);

const VALID_BILLING_CYCLES = new Set<string>([
  "weekly",
  "monthly",
  "quarterly",
  "semi-annual",
  "annual",
  "custom",
  "one-time",
]);

const VALID_CUSTOM_UNITS = new Set<string>(["day", "week", "month", "year"]);

function normalizeStatus(status: string): SubscriptionStatus {
  return VALID_SUBSCRIPTION_STATUSES.has(status) ? (status as SubscriptionStatus) : "active";
}

function normalizeBillingCycle(cycle: string): BillingCycle {
  return VALID_BILLING_CYCLES.has(cycle) ? (cycle as BillingCycle) : "monthly";
}

function normalizeCustomUnit(unit: string | null): CustomCycleUnit | undefined {
  return unit && VALID_CUSTOM_UNITS.has(unit) ? (unit as CustomCycleUnit) : undefined;
}

/** 仅允许安全 http(s) 官网链接，拒绝 javascript:/data: 等协议。 */
export function getSafeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/** plans 非空且 enabled 时才计算拼车。 */
export function isAiCarpoolActive(sub: Pick<AiSourceSubscription, "plans" | "enabled">): boolean {
  return sub.plans.length > 0 && sub.enabled;
}

export function isSubscriptionBuyout(
  sub: Pick<AiSourceSubscription, "billingCycle" | "oneTimeTermCount" | "oneTimeTermUnit">,
): boolean {
  const billingCycle = normalizeBillingCycle(sub.billingCycle);
  return (
    billingCycle === "one-time" &&
    isOneTimeBuyout({
      billingCycle,
      oneTimeTermCount: sub.oneTimeTermCount ?? undefined,
      oneTimeTermUnit: normalizeCustomUnit(sub.oneTimeTermUnit),
    })
  );
}

export function formatBillingCycleText(
  sub: Pick<AiSourceSubscription, "billingCycle" | "oneTimeTermCount" | "oneTimeTermUnit">,
): string {
  const billingCycle = normalizeBillingCycle(sub.billingCycle);
  if (billingCycle === "one-time") {
    const fixed = isOneTimeFixedTerm({
      billingCycle,
      oneTimeTermCount: sub.oneTimeTermCount ?? undefined,
      oneTimeTermUnit: normalizeCustomUnit(sub.oneTimeTermUnit),
    });
    return fixed ? "一次性固定期" : "一次性买断";
  }
  return BILLING_CYCLE_LABELS[billingCycle] ?? sub.billingCycle;
}

export function computeEffectiveStatus(
  sub: Pick<
    AiSourceSubscription,
    "status" | "nextBillingDate" | "billingCycle" | "oneTimeTermCount" | "oneTimeTermUnit"
  >,
  today: DateOnly | string,
): SubscriptionStatus {
  const status = normalizeStatus(sub.status);
  const billingCycle = normalizeBillingCycle(sub.billingCycle);
  const oneTimeTermCount = sub.oneTimeTermCount ?? undefined;
  const oneTimeTermUnit = normalizeCustomUnit(sub.oneTimeTermUnit);

  if (!isValidDateOnly(sub.nextBillingDate)) {
    return status;
  }

  return getEffectiveSubscriptionStatus(
    {
      status,
      nextBillingDate: assertDateOnly(sub.nextBillingDate),
      billingCycle,
      oneTimeTermCount,
      oneTimeTermUnit,
    },
    today,
  );
}

const EMAIL_EXACT_RE =
  /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}$/;
const EMAIL_EXTRACT_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}(?![A-Za-z])/;

export function isEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && EMAIL_EXACT_RE.test(trimmed);
}

function extractEmailFromText(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || !trimmed.includes("@")) return null;
  if (isEmailAddress(trimmed)) return trimmed;
  const matched = EMAIL_EXTRACT_RE.exec(trimmed)?.[0]?.trim() ?? "";
  return matched && matched.length <= 254 ? matched : null;
}

/** 隐私脱敏函数：隐私模式下严禁泄露邮箱、卡名、尾号、登录/支付方式、备注、计划名或原始订阅名。 */
export function maskEmail(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) return "•••";
  const prefix = trimmed.slice(0, Math.min(2, atIndex));
  return `${prefix}***@***`;
}

export function maskCardName(value: string): string {
  return value.trim() ? "卡名已隐藏" : "";
}

export function maskCardLast4(value: string): string {
  return value.trim() ? "••••" : "";
}

export function maskRawTextForPrivacy(value: string): string {
  if (!value.trim()) return "";
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "***@***")
    .replace(/\b\d{4,}\b/g, "••••");
}

export function maskLoginMethodForPrivacy(value: string): string {
  return value.trim() ? "已隐藏" : "";
}

export function maskPaymentMethodForPrivacy(value: string | null | undefined): string {
  return value?.trim() ? "已隐藏" : "";
}

export function maskUsageForPrivacy(value: string): string {
  return value.trim() ? "已隐藏" : "";
}

export function maskCarpoolPlanName(index: number): string {
  return `拼车计划 #${index + 1}`;
}

export function getMaskedSubscriptionTitle(
  platformName: string,
  plan: string,
  fallbackIndex?: number,
): string {
  const safePlan = isSafeGenericPlanLabel(plan) ? plan.trim() : "";
  const suffix = safePlan
    ? ` · ${safePlan}`
    : fallbackIndex
      ? ` #${fallbackIndex}`
      : " 账号";
  return `${platformName}${suffix}`;
}

export function maskMemberName(index: number): string {
  return `成员 #${index + 1}`;
}

/** 精确标注卡名与尾号各自的数据来源，避免混源时统一误写成单一来源。 */
export function formatCardSourceSummary(
  cardName: ResolvedField,
  cardLast4: ResolvedField,
): string {
  const hasName = cardName.source !== "none" && Boolean(cardName.value);
  const hasLast4 = cardLast4.source !== "none" && Boolean(cardLast4.value);
  if (!hasName && !hasLast4) return FIELD_SOURCE_LABELS.none;
  if (hasName && !hasLast4) return FIELD_SOURCE_LABELS[cardName.source];
  if (!hasName && hasLast4) return FIELD_SOURCE_LABELS[cardLast4.source];
  if (cardName.source === cardLast4.source) return FIELD_SOURCE_LABELS[cardName.source];
  return `卡名${FIELD_SOURCE_LABELS[cardName.source]} · 尾号${FIELD_SOURCE_LABELS[cardLast4.source]}`;
}

export interface AutoExtractedPreview {
  email: ResolvedField;
  cardName: ResolvedField;
  cardLast4: ResolvedField;
  plan: ResolvedField;
  suggestedPlatformId: string | null;
}

/** 从源订阅（拼车实时字段 + 服务端 hints）提取只读自动值预览，绝不固化写回覆盖字段。 */
export function resolveAutoExtractedPreview(
  sub: AiSourceSubscription,
  validPlatformIds?: ReadonlySet<string>,
): AutoExtractedPreview {
  const carpoolAccount = sub.account?.trim() ?? "";
  const carpoolEmail = extractEmailFromText(carpoolAccount);
  const hintEmail = sub.hints.email?.trim() ?? "";
  const hintRealEmail = extractEmailFromText(hintEmail);
  // 拼车账号名可能只是代号而非邮箱：优先真实邮箱（拼车内嵌邮箱 > 服务端 email hints > 其他非空值）。
  const email: ResolvedField = carpoolEmail
    ? { value: carpoolEmail, source: "carpool" }
    : hintRealEmail
      ? { value: hintRealEmail, source: "hints" }
      : hintEmail
        ? { value: hintEmail, source: "hints" }
        : carpoolAccount
          ? { value: carpoolAccount, source: "carpool" }
          : { value: "", source: "none" };

  const hintCardName = sub.hints.cardName?.trim() ?? "";
  const cardName: ResolvedField = hintCardName
    ? { value: hintCardName, source: "hints" }
    : { value: "", source: "none" };

  const carpoolLast4 = sub.cardLast4?.trim() ?? "";
  const hintLast4 = sub.hints.cardLast4?.trim() ?? "";
  const cardLast4: ResolvedField = /^\d{4}$/.test(carpoolLast4)
    ? { value: carpoolLast4, source: "carpool" }
    : /^\d{4}$/.test(hintLast4)
      ? { value: hintLast4, source: "hints" }
      : carpoolLast4
        ? { value: carpoolLast4, source: "carpool" }
        : hintLast4
          ? { value: hintLast4, source: "hints" }
          : { value: "", source: "none" };

  const hintPlan = sub.hints.plan?.trim() ?? "";
  const plan: ResolvedField = hintPlan
    ? { value: hintPlan, source: "hints" }
    : { value: "", source: "none" };

  const rawSuggestedPlatform = sub.hints.platformId?.trim() ?? "";
  const suggestedPlatformId =
    rawSuggestedPlatform && (!validPlatformIds || validPlatformIds.has(rawSuggestedPlatform))
      ? rawSuggestedPlatform
      : null;

  return { email, cardName, cardLast4, plan, suggestedPlatformId };
}

export interface AiAccountView {
  subscriptionId: string;
  link: AiLink;
  subscription: AiSourceSubscription;
  platformId: string;
  platformName: string;
  accountStatus: AiAccountStatus;
  alias: ResolvedField;
  email: ResolvedField;
  cardName: ResolvedField;
  cardLast4: ResolvedField;
  plan: ResolvedField;
  planKey: string;
  listPrice: ResolvedPlanListPrice;
  loginMethod: string;
  usage: string;
  autoPreview: AutoExtractedPreview;
  effectiveStatus: SubscriptionStatus;
  isBuyout: boolean;
  daysUntilExpiry: number | null;
  isExpiringSoon: boolean;
  isCarpoolActive: boolean;
  activeMemberCount: number;
  safeWebsiteUrl: string | null;
  searchHaystack: string;
}

export function resolveAiAccountView(
  link: AiLink,
  sub: AiSourceSubscription,
  platform: AiPlatform | undefined,
  today: DateOnly | string,
  planPrices: readonly AiPlanPrice[] | ReadonlyMap<string, number> = [],
): AiAccountView {
  const autoPreview = resolveAutoExtractedPreview(sub);
  const platformName = platform?.name ?? "未分类平台";

  const manualAlias = link.alias?.trim() ?? "";
  const alias: ResolvedField = manualAlias
    ? { value: manualAlias, source: "manual" }
    : { value: sub.name, source: "subscription" };

  const manualEmail = link.email?.trim() ?? "";
  const email: ResolvedField = manualEmail
    ? { value: manualEmail, source: "manual" }
    : autoPreview.email;

  const manualCardName = link.cardName?.trim() ?? "";
  const cardName: ResolvedField = manualCardName
    ? { value: manualCardName, source: "manual" }
    : autoPreview.cardName;

  const manualLast4 = link.cardLast4?.trim() ?? "";
  const cardLast4: ResolvedField = manualLast4
    ? { value: manualLast4, source: "manual" }
    : autoPreview.cardLast4;

  const manualPlan = link.plan?.trim() ?? "";
  const plan: ResolvedField = manualPlan
    ? { value: manualPlan, source: "manual" }
    : autoPreview.plan;
  const planKey = normalizePlanKey(plan.value);
  const listPrice = resolvePlanListPrice(link.platformId, plan.value, planPrices, platform?.name);

  const isBuyout = isSubscriptionBuyout(sub);
  const effectiveStatus = computeEffectiveStatus(sub, today);
  const daysUntilExpiry =
    !isBuyout && isValidDateOnly(sub.nextBillingDate)
      ? daysBetweenDateOnly(today, sub.nextBillingDate)
      : null;

  const isExpiringSoon =
    !isBuyout &&
    (effectiveStatus === "active" || effectiveStatus === "trial") &&
    daysUntilExpiry !== null &&
    daysUntilExpiry >= 0 &&
    daysUntilExpiry <= EXPIRING_WINDOW_DAYS;

  const isCarpoolActive = isAiCarpoolActive(sub);
  const activeMemberCount = isCarpoolActive
    ? sub.members.filter((m) => m.status === "active" && m.collectible).length
    : 0;

  const accountStatus: AiAccountStatus = isAiAccountStatus(link.accountStatus)
    ? link.accountStatus
    : "normal";

  const loginMethod = link.loginMethod?.trim() ?? "";
  const usage = link.usage?.trim() ?? "";

  const searchHaystack = [
    alias.value,
    sub.name,
    platformName,
    email.value,
    cardName.value,
    cardLast4.value,
    plan.value,
    loginMethod,
    usage,
    sub.plans.map((p) => p.name).join(" "),
  ]
    .join(" ")
    .toLowerCase();

  return {
    subscriptionId: sub.id,
    link,
    subscription: sub,
    platformId: link.platformId,
    platformName,
    accountStatus,
    alias,
    email,
    cardName,
    cardLast4,
    plan,
    planKey,
    listPrice,
    loginMethod,
    usage,
    autoPreview,
    effectiveStatus,
    isBuyout,
    daysUntilExpiry,
    isExpiringSoon,
    isCarpoolActive,
    activeMemberCount,
    safeWebsiteUrl: getSafeHttpUrl(sub.website),
    searchHaystack,
  };
}

function accountSortBucket(account: AiAccountView): number {
  if (account.effectiveStatus === "expired") return 0;
  if (account.effectiveStatus === "active" || account.effectiveStatus === "trial") {
    if (account.isBuyout) return 3;
    return account.isExpiringSoon ? 1 : 2;
  }
  return 4;
}

/**
 * 账号排序：
 * - 已过期（Bucket 0）与 7 天内临期（Bucket 1）保留原优先级，按到期日升序；
 * - 其他正常生效/试用账号（Bucket 2）按套餐美元标价排序（默认高→低，可切低→高，未定价双向置后），同价按到期日稳定排序；
 * - 一次性买断（Bucket 3）与已暂停/已取消（Bucket 4）保持靠后。
 */
export function sortAiAccounts(
  accounts: readonly AiAccountView[],
  priceSortOrder: PriceSortOrder = "desc",
): AiAccountView[] {
  return [...accounts].sort((a, b) => {
    const bucketA = accountSortBucket(a);
    const bucketB = accountSortBucket(b);
    if (bucketA !== bucketB) return bucketA - bucketB;

    if (bucketA === 2) {
      const aPrice = a.listPrice.usdCents;
      const bPrice = b.listPrice.usdCents;
      if (aPrice !== null && bPrice === null) return -1;
      if (aPrice === null && bPrice !== null) return 1;
      if (aPrice !== null && bPrice !== null && aPrice !== bPrice) {
        return priceSortOrder === "desc" ? bPrice - aPrice : aPrice - bPrice;
      }
    }

    const aDate = isValidDateOnly(a.subscription.nextBillingDate)
      ? a.subscription.nextBillingDate
      : "9999-12-31";
    const bDate = isValidDateOnly(b.subscription.nextBillingDate)
      ? b.subscription.nextBillingDate
      : "9999-12-31";
    if (aDate !== bDate) return aDate < bDate ? -1 : 1;

    const nameDiff = a.alias.value.localeCompare(b.alias.value, "zh-CN");
    if (nameDiff !== 0) return nameDiff;

    return a.subscriptionId.localeCompare(b.subscriptionId);
  });
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRedundantProductTitle(
  rawTitle: string,
  platformName: string,
  planName: string,
  email: string,
): boolean {
  let remaining = rawTitle.trim();
  if (!remaining) return true;
  const tokens = [email, platformName, planName]
    .map((t) => t.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  for (const token of tokens) {
    remaining = remaining.replace(new RegExp(escapeRegexLiteral(token), "gi"), " ");
  }
  remaining = remaining.replace(/[\s\-–—·•:：/|()（）[\]]+/g, "");
  return remaining.length === 0;
}

/**
 * 决定账号卡片首行主标题：
 * - 手动别名最优先；
 * - 未设手动别名且原始订阅名只是重复的「平台/套餐/邮箱」组合时，优先展示邮箱并避免次行重复。
 */
export function resolveAccountPrimaryDisplay(account: AiAccountView): {
  title: string;
  duplicateEmailInTitle: boolean;
} {
  const email = account.email.value.trim();
  const alias = account.alias.value.trim();
  if (account.alias.source === "manual" && alias) {
    return {
      title: alias,
      duplicateEmailInTitle: Boolean(email) && alias.toLowerCase() === email.toLowerCase(),
    };
  }
  if (
    email &&
    isRedundantProductTitle(alias, account.platformName, account.plan.value, email)
  ) {
    return { title: email, duplicateEmailInTitle: true };
  }
  return {
    title: alias || email || account.platformName,
    duplicateEmailInTitle: Boolean(email) && alias.toLowerCase() === email.toLowerCase(),
  };
}

export function filterAccountsByView(
  accounts: readonly AiAccountView[],
  view: AiCenterViewId,
): AiAccountView[] {
  if (view === "all") return [...accounts];
  if (view === "carpool") return accounts.filter((item) => item.isCarpoolActive);
  if (view === "expiring") return accounts.filter((item) => item.isExpiringSoon);
  if (view === "expired") return accounts.filter((item) => item.effectiveStatus === "expired");
  return accounts.filter((item) => item.platformId === view);
}

export interface FilterAiAccountsOptions {
  view: AiCenterViewId;
  modeFilter: AccountModeFilter;
  searchQuery: string;
  /** 平台视图下的精确套餐筛选值（all / __unset__ / __hidden_custom__ / 编码后套餐键）。 */
  planFilter?: string;
  /** 全部账号或快捷视图下的美元标价档筛选（all / tier:10-20 / tier:100 / tier:200 / exact:<cents> / unpriced）。 */
  priceTierFilter?: string;
}

/**
 * 在当前平台或快捷栏目内执行搜索、自用/拼车、套餐（平台视图）或标价档（总览/快捷视图）组合筛选。
 * 手动搜索始终限制在当前栏目，不跨平台串台；跨平台反查由页面显式切到「全部账号」完成。
 */
export function filterAiAccounts(
  accounts: readonly AiAccountView[],
  options: FilterAiAccountsOptions,
): AiAccountView[] {
  const query = options.searchQuery.trim().toLowerCase();
  const scoped = filterAccountsByView(accounts, options.view);
  const onPlatformView = isPlatformView(options.view);
  const planFilter = options.planFilter ?? "all";
  const priceTierFilter = options.priceTierFilter ?? "all";
  const targetPlanKey =
    onPlatformView &&
    planFilter !== "all" &&
    planFilter !== UNSET_PLAN_FILTER_VALUE &&
    planFilter !== HIDDEN_CUSTOM_PLAN_FILTER_VALUE
      ? decodePlanFilterValue(planFilter)
      : null;

  return scoped.filter((item) => {
    if (options.modeFilter === "carpool" && !item.isCarpoolActive) return false;
    if (options.modeFilter === "solo" && item.isCarpoolActive) return false;

    if (onPlatformView) {
      if (planFilter === UNSET_PLAN_FILTER_VALUE) {
        if (item.planKey !== "") return false;
      } else if (planFilter === HIDDEN_CUSTOM_PLAN_FILTER_VALUE) {
        if (!item.planKey || isSafeGenericPlanLabel(item.plan.value)) return false;
      } else if (planFilter !== "all") {
        if (!targetPlanKey || item.planKey !== targetPlanKey) return false;
      }
    } else if (priceTierFilter !== "all") {
      if (resolvePriceTier(item.listPrice.usdCents).key !== priceTierFilter) return false;
    }

    if (query.length > 0 && !item.searchHaystack.includes(query)) return false;
    return true;
  });
}
