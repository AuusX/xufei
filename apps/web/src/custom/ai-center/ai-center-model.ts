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
import type { AiAccountStatus, AiLink, AiPlatform, AiSourceSubscription } from "./api";
import { EXPIRING_WINDOW_DAYS } from "./ai-center-costs";
import { isAiAccountStatus, type AiCenterViewId } from "./ai-center-platforms";

export * from "./ai-center-costs";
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

/** 隐私脱敏函数：隐私模式下严禁泄露邮箱、卡名、尾号或可能含隐私的原始订阅名。 */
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

export function getMaskedSubscriptionTitle(
  platformName: string,
  plan: string,
  fallbackIndex?: number,
): string {
  const suffix = plan.trim()
    ? ` · ${maskRawTextForPrivacy(plan)}`
    : fallbackIndex
      ? ` #${fallbackIndex}`
      : " 账号";
  return `${platformName}${suffix}`;
}

export function maskMemberName(index: number): string {
  return `成员 #${index + 1}`;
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
  const hintEmail = sub.hints.email?.trim() ?? "";
  const email: ResolvedField = carpoolAccount
    ? { value: carpoolAccount, source: "carpool" }
    : hintEmail
      ? { value: hintEmail, source: "hints" }
      : { value: "", source: "none" };

  const hintCardName = sub.hints.cardName?.trim() ?? "";
  const cardName: ResolvedField = hintCardName
    ? { value: hintCardName, source: "hints" }
    : { value: "", source: "none" };

  const carpoolLast4 = sub.cardLast4?.trim() ?? "";
  const hintLast4 = sub.hints.cardLast4?.trim() ?? "";
  const cardLast4: ResolvedField = carpoolLast4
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

function expirySortBucket(account: AiAccountView): number {
  if (account.effectiveStatus === "expired") return 0;
  if (account.effectiveStatus === "active" || account.effectiveStatus === "trial") {
    return account.isBuyout ? 2 : 1;
  }
  return 3;
}

/** 按主订阅有效到期排序：已过期 > 生效中按到期升序 > 一次性买断 > 已暂停/已取消。 */
export function sortAiAccounts(accounts: readonly AiAccountView[]): AiAccountView[] {
  return [...accounts].sort((a, b) => {
    const bucketDiff = expirySortBucket(a) - expirySortBucket(b);
    if (bucketDiff !== 0) return bucketDiff;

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
  searchAllPlatforms?: boolean;
}

export function filterAiAccounts(
  accounts: readonly AiAccountView[],
  options: FilterAiAccountsOptions,
): AiAccountView[] {
  const query = options.searchQuery.trim().toLowerCase();
  const useAllPlatforms = query.length > 0 && (options.searchAllPlatforms ?? true);
  const scoped = useAllPlatforms ? accounts : filterAccountsByView(accounts, options.view);

  return scoped.filter((item) => {
    if (options.modeFilter === "carpool" && !item.isCarpoolActive) return false;
    if (options.modeFilter === "solo" && item.isCarpoolActive) return false;
    if (query.length > 0 && !item.searchHaystack.includes(query)) return false;
    return true;
  });
}
