/**
 * AI 中心套餐美元标价（离线预设 + 手动共享覆盖）、标价档分桶与筛选选项构造（纯函数）。
 *
 * 规则：
 * - 套餐键固定使用 `plan.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()`。
 * - 按稳定 `platformId` 隔离，平台改名不丢标价；同平台同套餐共用一条手动覆盖。
 * - 绝不从实付金额、汇率或拼车成本推算标价档；仅用于列表筛选与排序，不影响月费/应收统计。
 * - 后端 `planPrices` 仅保存手动覆盖（0..99999999 整数美分），预设标价纯离线匹配。
 */
import type { AiPlanPrice, AiPlatform } from "./api";
import { LINK_FIELD_LIMITS } from "./ai-center-platforms";

export const MAX_PLAN_PRICE_USD_CENTS = 99_999_999;

export type PriceSortOrder = "desc" | "asc";
export type PlanListPriceSource = "manual" | "preset" | "none";

export const UNSET_PLAN_FILTER_VALUE = "__unset__";
export const HIDDEN_CUSTOM_PLAN_FILTER_VALUE = "__hidden_custom__";
export const PLAN_FILTER_ESCAPE_PREFIX = "plan:";
export const UNPRICED_TIER_VALUE = "unpriced";

const RESERVED_PLAN_FILTER_VALUES = new Set<string>([
  "all",
  UNSET_PLAN_FILTER_VALUE,
  HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
]);

export const TIER_10_20_KEY = "tier:10-20";
export const TIER_100_KEY = "tier:100";
export const TIER_200_KEY = "tier:200";

const SAFE_GENERIC_PLAN_RE =
  /^(?:(?:Google(?:\s+One)?\s+)?(?:Gemini|Claude|ChatGPT|GPT|OpenCode|Open\s+Code|AI)\s+)?(?:Pro(?:\s*(?:\$?\s*(?:100|200|500)|\d+\s*[x×]))?|Plus|Go(?:\s+Plus)?|Max(?:\s*\d+\s*[x×])?|Ultra(?:\s*\d+\s*[x×])?|Team|Advanced|Enterprise|Business|Zen|Black|API|Free|Starter|Basic|Standard|Individual|Personal|Family|Student|Hobby)$/i;

export function isSafeGenericPlanLabel(plan: string): boolean {
  const trimmed = plan.trim();
  return trimmed.length > 0 && SAFE_GENERIC_PLAN_RE.test(trimmed);
}

export function maskPlanForPrivacy(plan: string): string {
  const trimmed = plan.trim();
  if (!trimmed) return "";
  return isSafeGenericPlanLabel(trimmed) ? trimmed : "套餐已隐藏";
}

/** 规范化套餐键：严格对齐后端约定。 */
export function normalizePlanKey(plan: string): string {
  return plan.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

/**
 * 将规范化套餐键编码为 `<select>` 筛选 option value：
 * - 普通套餐键（如 `pro`、`ultra 20x`）原样保留；
 * - 与保留筛选值（`all` / `__unset__` / `__hidden_custom__`）或转义前缀自身冲突时前置 `plan:`，可逆且无碰撞。
 */
export function encodePlanFilterValue(planKey: string): string {
  if (
    RESERVED_PLAN_FILTER_VALUES.has(planKey) ||
    planKey.startsWith(PLAN_FILTER_ESCAPE_PREFIX)
  ) {
    return `${PLAN_FILTER_ESCAPE_PREFIX}${planKey}`;
  }
  return planKey;
}

/** 逆向解码套餐筛选 option value；保留值或非规范前缀值返回 null。 */
export function decodePlanFilterValue(filterValue: string): string | null {
  if (!filterValue || RESERVED_PLAN_FILTER_VALUES.has(filterValue)) {
    return null;
  }
  if (filterValue.startsWith(PLAN_FILTER_ESCAPE_PREFIX)) {
    const rawKey = filterValue.slice(PLAN_FILTER_ESCAPE_PREFIX.length);
    return RESERVED_PLAN_FILTER_VALUES.has(rawKey) ||
      rawKey.startsWith(PLAN_FILTER_ESCAPE_PREFIX)
      ? rawKey
      : null;
  }
  return filterValue;
}

export function makePlatformPlanCompositeKey(platformId: string, planKey: string): string {
  return `${platformId}\u0000${planKey}`;
}

type BuiltInPresetFamily = "gemini" | "claude" | "chatgpt" | "opencode";

const KNOWN_BUILTIN_PLATFORM_IDS = new Set([
  "claude",
  "chatgpt",
  "openai",
  "gemini",
  "opencode",
  "deepseek",
]);

function resolvePresetFamily(
  platformId: string,
  platformName?: string,
): BuiltInPresetFamily | null {
  const idKey = platformId.trim().toLowerCase();
  if (idKey === "gemini") return "gemini";
  if (idKey === "claude") return "claude";
  if (idKey === "chatgpt" || idKey === "openai") return "chatgpt";
  if (idKey === "opencode") return "opencode";
  // 已知内置平台（如 deepseek）被改名后也不借用其他平台预设。
  if (KNOWN_BUILTIN_PLATFORM_IDS.has(idKey)) return null;

  if (!platformName) return null;
  const nameKey = normalizePlanKey(platformName);
  if (nameKey === "gemini" || nameKey === "google gemini") return "gemini";
  if (nameKey === "claude" || nameKey === "anthropic") return "claude";
  if (nameKey === "chatgpt" || nameKey === "openai") return "chatgpt";
  if (nameKey === "opencode" || nameKey === "open code") return "opencode";
  return null;
}

function normalizePlanForPresetMatch(rawPlan: string): string {
  return rawPlan
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[×✕✖*]/gu, "x")
    .replace(/[-_·]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * 离线查询内置平台的官方月标价（美分）；未知或歧义档位（如裸 ChatGPT Pro、裸 Gemini Ultra）返回 null。
 */
export function getBuiltInPlanListPriceCents(
  platformId: string,
  rawPlan: string,
  platformName?: string,
): number | null {
  const family = resolvePresetFamily(platformId, platformName);
  if (!family) return null;

  const normalized = normalizePlanForPresetMatch(rawPlan);
  if (!normalized) return null;

  if (family === "gemini") {
    const stripped = normalized.replace(/^(?:(?:google(?:\s+one)?|gemini|ai)\s+)+/u, "").trim();
    if (stripped === "pro") return 2000;
    if (stripped === "plus") return 499;
    if (/^ultra\s*\(?5\s*x\)?$/u.test(stripped)) return 10000;
    if (/^ultra\s*\(?20\s*x\)?$/u.test(stripped)) return 20000;
    // 裸 Gemini Ultra 无法区分 5x/20x，留待手动设置。
    return null;
  }

  if (family === "claude") {
    const stripped = normalized.replace(/^(?:(?:anthropic|claude|ai)\s+)+/u, "").trim();
    if (stripped === "pro") return 2000;
    if (/^max(?:\s*\(?5\s*x\)?)?$/u.test(stripped)) return 10000;
    if (/^max\s*\(?20\s*x\)?$/u.test(stripped)) return 20000;
    if (stripped === "ultra") return 20000;
    return null;
  }

  if (family === "chatgpt") {
    const stripped = normalized.replace(/^(?:(?:openai|chatgpt|gpt|ai)\s+)+/u, "").trim();
    if (stripped === "go") return 800;
    if (stripped === "plus") return 2000;
    if (/^pro\s*(?:\(?\$?\s*100\)?|\(?5\s*x\)?)$/u.test(stripped)) return 10000;
    if (/^pro\s*(?:\(?\$?\s*200\)?|\(?20\s*x\)?)$/u.test(stripped)) return 20000;
    if (/^pro\s*\(?\$?\s*500\)?$/u.test(stripped)) return 50000;
    // 裸 ChatGPT Pro 无法区分 100/200/500，留待手动设置。
    return null;
  }

  // OpenCode
  const stripped = normalized.replace(/^(?:(?:opencode|open\s+code)\s+)+/u, "").trim();
  if (stripped === "go") return 1000;
  if (/^go\s*(?:plus|\+)$/u.test(stripped)) return 4000;
  return null;
}

export interface ResolvedPlanListPrice {
  planKey: string;
  usdCents: number | null;
  source: PlanListPriceSource;
  presetUsdCents: number | null;
}

export function buildPlanPriceOverrideMap(
  planPrices: readonly AiPlanPrice[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of planPrices) {
    const platformId = item.platformId.trim();
    const planKey = normalizePlanKey(item.plan);
    if (
      !platformId ||
      !planKey ||
      !Number.isInteger(item.usdCents) ||
      item.usdCents < 0 ||
      item.usdCents > MAX_PLAN_PRICE_USD_CENTS
    ) {
      continue;
    }
    map.set(makePlatformPlanCompositeKey(platformId, planKey), item.usdCents);
  }
  return map;
}

function isPlanPriceOverrideMap(
  value: readonly AiPlanPrice[] | ReadonlyMap<string, number>,
): value is ReadonlyMap<string, number> {
  return value instanceof Map;
}

export function resolvePlanListPrice(
  platformId: string,
  rawPlan: string,
  planPrices: readonly AiPlanPrice[] | ReadonlyMap<string, number>,
  platformName?: string,
): ResolvedPlanListPrice {
  const planKey = normalizePlanKey(rawPlan);
  if (!planKey) {
    return { planKey: "", usdCents: null, source: "none", presetUsdCents: null };
  }

  const presetUsdCents = getBuiltInPlanListPriceCents(platformId, rawPlan, platformName);
  const overrideMap = isPlanPriceOverrideMap(planPrices)
    ? planPrices
    : buildPlanPriceOverrideMap(planPrices);
  const manualUsdCents = overrideMap.get(makePlatformPlanCompositeKey(platformId, planKey));

  if (manualUsdCents !== undefined) {
    return { planKey, usdCents: manualUsdCents, source: "manual", presetUsdCents };
  }
  if (presetUsdCents !== null) {
    return { planKey, usdCents: presetUsdCents, source: "preset", presetUsdCents };
  }
  return { planKey, usdCents: null, source: "none", presetUsdCents: null };
}

export function formatUsdCents(usdCents: number): string {
  const clamped = Math.max(0, Math.round(usdCents));
  const dollars = Math.floor(clamped / 100);
  const cents = clamped % 100;
  return cents === 0 ? `$${dollars}` : `$${dollars}.${String(cents).padStart(2, "0")}`;
}

export function formatUsdInputValue(usdCents: number | null): string {
  if (usdCents === null) return "";
  const clamped = Math.max(0, Math.round(usdCents));
  const dollars = Math.floor(clamped / 100);
  const cents = clamped % 100;
  return cents === 0 ? String(dollars) : `${dollars}.${String(cents).padStart(2, "0")}`;
}

export function parseUsdToCents(
  raw: string,
): { ok: true; usdCents: number | null } | { ok: false; message: string } {
  const cleaned = raw.trim().replace(/^\$\s*/u, "");
  if (!cleaned) {
    return { ok: true, usdCents: null };
  }
  if (!/^\d+(?:\.\d{1,2})?$/u.test(cleaned)) {
    return { ok: false, message: "请输入非负美元金额，最多两位小数" };
  }
  const [wholePart = "0", fracPart = ""] = cleaned.split(".");
  const dollars = Number.parseInt(wholePart, 10);
  const cents = Number.parseInt(fracPart.padEnd(2, "0"), 10);
  if (!Number.isSafeInteger(dollars) || dollars > 999_999) {
    return { ok: false, message: "标价需在 $0 到 $999,999.99 之间" };
  }
  const usdCents = dollars * 100 + cents;
  if (usdCents < 0 || usdCents > MAX_PLAN_PRICE_USD_CENTS) {
    return { ok: false, message: "标价需在 $0 到 $999,999.99 之间" };
  }
  return { ok: true, usdCents };
}

export interface PriceTierInfo {
  key: string;
  label: string;
  sortRank: number;
}

/**
 * 将美元标价（美分）归入全部账号的标价档：
 * - $10.00..$20.00（含 $10、$19.99、$20）-> `$10–20`
 * - $99.00..$100.00（含 $99.99、$100）-> `$100`
 * - $199.00..$200.00（含 $199.99、$200）-> `$200`
 * - 其他具体金额（如 $4.99、$8、$40、$500）按实际金额单独列档
 * - 未定价 -> `unpriced`
 */
export function resolvePriceTier(usdCents: number | null): PriceTierInfo {
  if (usdCents === null) {
    return { key: UNPRICED_TIER_VALUE, label: "未定价", sortRank: -1 };
  }
  if (usdCents >= 1000 && usdCents <= 2000) {
    return { key: TIER_10_20_KEY, label: "$10–20", sortRank: 2000 };
  }
  if (usdCents >= 9900 && usdCents <= 10000) {
    return { key: TIER_100_KEY, label: "$100", sortRank: 10000 };
  }
  if (usdCents >= 19900 && usdCents <= 20000) {
    return { key: TIER_200_KEY, label: "$200", sortRank: 20000 };
  }
  return {
    key: `exact:${usdCents}`,
    label: formatUsdCents(usdCents),
    sortRank: usdCents,
  };
}

export interface PlanFilterTarget {
  platformId: string;
  platformName: string;
  plan: { value: string };
  planKey: string;
  listPrice: ResolvedPlanListPrice;
}

export interface PlatformPlanFilterOption {
  value: string;
  label: string;
  count: number;
  usdCents: number | null;
  isUnset: boolean;
  isHiddenCustom: boolean;
}

function countUppercaseChars(value: string): number {
  let count = 0;
  for (const ch of value) {
    if (ch >= "A" && ch <= "Z") count += 1;
  }
  return count;
}

function shouldPreferPlanLabel(
  candidate: string,
  candidateCount: number,
  current: string,
  currentCount: number,
): boolean {
  if (candidateCount !== currentCount) return candidateCount > currentCount;
  const candUpper = countUppercaseChars(candidate);
  const currUpper = countUppercaseChars(current);
  if (candUpper !== currUpper) return candUpper > currUpper;
  return candidate.localeCompare(current, "zh-CN") < 0;
}

/** 动态构造当前平台视图的实际套餐筛选选项（去重、含未设置、隐私模式不暴露自定义套餐名）。 */
export function buildPlatformPlanFilterOptions(
  accounts: readonly PlanFilterTarget[],
  privacyMode: boolean,
): PlatformPlanFilterOption[] {
  const byKey = new Map<
    string,
    { label: string; count: number; usdCents: number | null; labelCounts: Map<string, number> }
  >();
  let unsetCount = 0;
  let hiddenCustomCount = 0;

  for (const account of accounts) {
    const rawPlan = account.plan.value.trim();
    const key = account.planKey;
    if (!key || !rawPlan) {
      unsetCount += 1;
      continue;
    }
    if (privacyMode && !isSafeGenericPlanLabel(rawPlan)) {
      hiddenCustomCount += 1;
      continue;
    }

    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      const nextCount = (existing.labelCounts.get(rawPlan) ?? 0) + 1;
      existing.labelCounts.set(rawPlan, nextCount);
      if (
        shouldPreferPlanLabel(
          rawPlan,
          nextCount,
          existing.label,
          existing.labelCounts.get(existing.label) ?? 0,
        )
      ) {
        existing.label = rawPlan;
      }
    } else {
      byKey.set(key, {
        label: rawPlan,
        count: 1,
        usdCents: account.listPrice.usdCents,
        labelCounts: new Map([[rawPlan, 1]]),
      });
    }
  }

  const options: PlatformPlanFilterOption[] = [...byKey.entries()]
    .map(([planKey, entry]) => ({
      value: encodePlanFilterValue(planKey),
      label: entry.label,
      count: entry.count,
      usdCents: entry.usdCents,
      isUnset: false,
      isHiddenCustom: false,
    }))
    .sort((a, b) => {
      if (a.usdCents !== null && b.usdCents !== null && a.usdCents !== b.usdCents) {
        return b.usdCents - a.usdCents;
      }
      if (a.usdCents !== null && b.usdCents === null) return -1;
      if (a.usdCents === null && b.usdCents !== null) return 1;
      return a.label.localeCompare(b.label, "zh-CN");
    });

  if (hiddenCustomCount > 0) {
    options.push({
      value: HIDDEN_CUSTOM_PLAN_FILTER_VALUE,
      label: "自定义套餐（已隐藏）",
      count: hiddenCustomCount,
      usdCents: null,
      isUnset: false,
      isHiddenCustom: true,
    });
  }

  if (unsetCount > 0) {
    options.push({
      value: UNSET_PLAN_FILTER_VALUE,
      label: "未设置",
      count: unsetCount,
      usdCents: null,
      isUnset: true,
      isHiddenCustom: false,
    });
  }

  return options;
}

export interface PriceTierFilterOption {
  value: string;
  label: string;
  count: number;
  sortRank: number;
}

/** 构造全部账号 / 快捷视图的标价档筛选选项（按标价从高到低，未定价置后）。 */
export function buildPriceTierFilterOptions(
  accounts: readonly Pick<PlanFilterTarget, "listPrice">[],
): PriceTierFilterOption[] {
  const byKey = new Map<string, PriceTierFilterOption>();
  for (const account of accounts) {
    const tier = resolvePriceTier(account.listPrice.usdCents);
    const existing = byKey.get(tier.key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(tier.key, {
        value: tier.key,
        label: tier.label,
        count: 1,
        sortRank: tier.sortRank,
      });
    }
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.value === UNPRICED_TIER_VALUE) return 1;
    if (b.value === UNPRICED_TIER_VALUE) return -1;
    if (a.sortRank !== b.sortRank) return b.sortRank - a.sortRank;
    return a.label.localeCompare(b.label, "zh-CN");
  });
}

export interface PlanPriceManagerEntry {
  compositeKey: string;
  platformId: string;
  platformName: string;
  planKey: string;
  planDisplay: string;
  accountCount: number;
  presetUsdCents: number | null;
  manualUsdCents: number | null;
  effectiveUsdCents: number | null;
  source: PlanListPriceSource;
}

/**
 * 汇总「套餐标价」管理弹窗所需的行数据（按平台 + 规范化套餐键去重，统计影响账号数）。
 * 包含当前范围内账号已出现的套餐，以及属于该范围但当前影响 0 个账号的已有手动覆盖。
 */
export function buildPlanPriceManagerEntries(
  platforms: readonly AiPlatform[],
  accounts: readonly PlanFilterTarget[],
  planPrices: readonly AiPlanPrice[],
  scopePlatformId?: string | null,
): PlanPriceManagerEntry[] {
  const platformOrder = new Map(platforms.map((p, idx) => [p.id, idx]));
  const platformById = new Map(platforms.map((p) => [p.id, p]));
  const overrideMap = buildPlanPriceOverrideMap(planPrices);

  const grouped = new Map<
    string,
    {
      platformId: string;
      platformName: string;
      planKey: string;
      planDisplay: string;
      displayCounts: Map<string, number>;
      accountCount: number;
    }
  >();

  for (const account of accounts) {
    if (scopePlatformId && account.platformId !== scopePlatformId) continue;
    const rawPlan = account.plan.value.trim();
    const planKey = account.planKey;
    if (!planKey || !rawPlan) continue;
    const compositeKey = makePlatformPlanCompositeKey(account.platformId, planKey);
    const existing = grouped.get(compositeKey);
    if (existing) {
      existing.accountCount += 1;
      const nextCount = (existing.displayCounts.get(rawPlan) ?? 0) + 1;
      existing.displayCounts.set(rawPlan, nextCount);
      if (
        shouldPreferPlanLabel(
          rawPlan,
          nextCount,
          existing.planDisplay,
          existing.displayCounts.get(existing.planDisplay) ?? 0,
        )
      ) {
        existing.planDisplay = rawPlan;
      }
    } else {
      grouped.set(compositeKey, {
        platformId: account.platformId,
        platformName: platformById.get(account.platformId)?.name ?? account.platformName,
        planKey,
        planDisplay: rawPlan,
        displayCounts: new Map([[rawPlan, 1]]),
        accountCount: 1,
      });
    }
  }

  for (const item of planPrices) {
    const platformId = item.platformId.trim();
    if (scopePlatformId && platformId !== scopePlatformId) continue;
    const platform = platformById.get(platformId);
    if (!platform) continue;
    const planKey = normalizePlanKey(item.plan);
    if (!planKey) continue;
    const compositeKey = makePlatformPlanCompositeKey(platformId, planKey);
    if (grouped.has(compositeKey)) continue;
    grouped.set(compositeKey, {
      platformId,
      platformName: platform.name,
      planKey,
      planDisplay: item.plan.trim(),
      displayCounts: new Map([[item.plan.trim(), 1]]),
      accountCount: 0,
    });
  }

  return [...grouped.entries()]
    .map(([compositeKey, group]) => {
      const resolved = resolvePlanListPrice(
        group.platformId,
        group.planDisplay,
        overrideMap,
        group.platformName,
      );
      const manualUsdCents = overrideMap.get(compositeKey) ?? null;
      return {
        compositeKey,
        platformId: group.platformId,
        platformName: group.platformName,
        planKey: group.planKey,
        planDisplay: group.planDisplay,
        accountCount: group.accountCount,
        presetUsdCents: resolved.presetUsdCents,
        manualUsdCents,
        effectiveUsdCents: resolved.usdCents,
        source: resolved.source,
      };
    })
    .sort((a, b) => {
      const pOrderA = platformOrder.get(a.platformId) ?? Number.MAX_SAFE_INTEGER;
      const pOrderB = platformOrder.get(b.platformId) ?? Number.MAX_SAFE_INTEGER;
      if (pOrderA !== pOrderB) return pOrderA - pOrderB;
      if (
        a.effectiveUsdCents !== null &&
        b.effectiveUsdCents !== null &&
        a.effectiveUsdCents !== b.effectiveUsdCents
      ) {
        return b.effectiveUsdCents - a.effectiveUsdCents;
      }
      if (a.effectiveUsdCents !== null && b.effectiveUsdCents === null) return -1;
      if (a.effectiveUsdCents === null && b.effectiveUsdCents !== null) return 1;
      return a.planDisplay.localeCompare(b.planDisplay, "zh-CN");
    });
}

export interface PlanPriceOverridePatch {
  platformId: string;
  planKey: string;
  /** null 表示移除手动覆盖（恢复预设或清空未定价）。 */
  usdCents: number | null;
}

/** 将局部改动合并进手动覆盖全量数组（仅保留存续平台的合法手动覆盖，规范化键并去重排序）。 */
export function buildNextPlanPrices(
  existingPlanPrices: readonly AiPlanPrice[],
  validPlatformIds: ReadonlySet<string>,
  patches: readonly PlanPriceOverridePatch[],
): AiPlanPrice[] {
  const byComposite = new Map<string, AiPlanPrice>();
  for (const item of existingPlanPrices) {
    const platformId = item.platformId.trim();
    const planKey = normalizePlanKey(item.plan);
    if (
      !validPlatformIds.has(platformId) ||
      !planKey ||
      planKey.length > LINK_FIELD_LIMITS.plan ||
      !Number.isInteger(item.usdCents) ||
      item.usdCents < 0 ||
      item.usdCents > MAX_PLAN_PRICE_USD_CENTS
    ) {
      continue;
    }
    byComposite.set(makePlatformPlanCompositeKey(platformId, planKey), {
      platformId,
      plan: planKey,
      usdCents: item.usdCents,
    });
  }

  for (const patch of patches) {
    const platformId = patch.platformId.trim();
    const planKey = normalizePlanKey(patch.planKey);
    if (!validPlatformIds.has(platformId) || !planKey || planKey.length > LINK_FIELD_LIMITS.plan) {
      continue;
    }
    const compositeKey = makePlatformPlanCompositeKey(platformId, planKey);
    if (patch.usdCents === null) {
      byComposite.delete(compositeKey);
    } else if (
      Number.isInteger(patch.usdCents) &&
      patch.usdCents >= 0 &&
      patch.usdCents <= MAX_PLAN_PRICE_USD_CENTS
    ) {
      byComposite.set(compositeKey, {
        platformId,
        plan: planKey,
        usdCents: patch.usdCents,
      });
    }
  }

  return [...byComposite.values()].sort(
    (a, b) => a.platformId.localeCompare(b.platformId) || a.plan.localeCompare(b.plan),
  );
}
