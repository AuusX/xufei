/**
 * AI 中心本地规则识别器（纯函数，零外部请求 / 零外部 AI 调用）。
 *
 * 从拼车账号/尾号、订阅名称/备注、支付方式、官网提取建议字段：
 * - email / cardName / cardLast4 / platformId / plan；
 * - 只有邮箱和卡名时不猜平台（邮箱域名如 gmail.com 不触发 gemini，支付方式不参与平台猜测）；
 * - 内置枚举/自定义支付方式 ID（credit_card、credit-card、pm_* 等）不覆盖名称或备注中的真实卡名；
 * - 绝不返回原始 notes，不误返回完整卡号，不把年份或邮箱/URL/日期里的数字当成卡尾号。
 */
import { containsFullCardNumber, containsSensitiveValue, stripFullCardNumbers, type AiCenterSourceHints } from "./contract";

export interface AiCenterHintInput {
  name: string;
  account: string | null;
  cardLast4: string | null;
  paymentMethod: string | null;
  website: string | null;
  notes: string | null;
}

// 用边界 lookbehind + 定长标签避免无 @ 或异常长串下的二次方回溯。
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}(?![A-Za-z])/;
const EMAIL_GLOBAL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}(?![A-Za-z])/g;
const URL_GLOBAL_RE = /https?:\/\/\S+/gi;
const DATE_GLOBAL_RE = /\b(?:19|20)\d{2}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?/g;

const PLATFORM_WEBSITE_RULES: ReadonlyArray<readonly [platformId: string, hostPattern: RegExp]> = [
  ["claude", /(?:^|\.)(?:claude\.ai|anthropic\.com)$/i],
  ["chatgpt", /(?:^|\.)(?:chatgpt\.com|openai\.com)$/i],
  ["gemini", /^(?:gemini|aistudio)\.google\.com$/i],
  ["deepseek", /(?:^|\.)deepseek\.com$/i],
  ["opencode", /(?:^|\.)opencode\.(?:ai|dev)$/i],
];

const PLATFORM_TEXT_RULES: ReadonlyArray<readonly [platformId: string, pattern: RegExp]> = [
  ["claude", /(?<![a-z0-9])(?:claude|anthropic)(?![a-z0-9])/i],
  ["chatgpt", /(?<![a-z0-9])(?:chatgpt|openai|gpt(?:[-_\s]?(?:3\.5|4|4o|5|o[134]|plus|pro|team|go))?)(?![a-z0-9])/i],
  ["gemini", /(?<![a-z0-9])(?:gemini|google\s+ai(?:\s+(?:pro|ultra|studio|plan))?)(?![a-z0-9])/i],
  ["deepseek", /(?<![a-z0-9])deepseek(?![a-z0-9])/i],
  ["opencode", /(?<![a-z0-9])(?:opencode|open\s+code)(?![a-z0-9])/i],
];

// 中文银行全称务必排在简称前面，防止「汇丰银行」「中信银行信用卡」被截断。
const CJK_CARD_BRAND_KEYWORDS = [
  "中国邮政储蓄银行", "邮政储蓄银行", "邮储银行", "邮储",
  "中国招商银行", "招商银行", "招行",
  "中国建设银行", "建设银行", "建行",
  "中国工商银行", "工商银行", "工行",
  "中国农业银行", "农业银行", "农行",
  "中国民生银行", "民生银行", "民生",
  "中国光大银行", "光大银行", "光大",
  "中国银行", "中银香港", "中银", "中行",
  "交通银行", "交行",
  "中信银行", "中信",
  "广发银行", "广发",
  "浦发银行", "浦发",
  "兴业银行", "兴业",
  "平安银行", "平安",
  "华夏银行", "华夏",
  "汇丰银行", "汇丰",
  "花旗银行", "花旗",
  "渣打银行", "渣打",
  "众安银行", "众安",
  "恒生银行", "恒生",
  "星展银行", "星展",
  "华侨银行", "华侨",
  "大华银行", "大华",
  "东亚银行", "东亚",
  "北京银行", "上海银行", "宁波银行", "南京银行", "江苏银行", "杭州银行",
  "微众银行", "网商银行", "渤海银行", "浙商银行",
  "万事达", "银联", "支付宝", "微信支付", "虚拟卡", "全币种",
] as const;

const ASCII_CARD_BRAND_KEYWORDS = [
  "American Express", "Standard Chartered", "Bank of America", "Capital One", "Wells Fargo",
  "Apple Card", "Apple Pay", "Google Pay", "WeChat Pay", "ZA Bank",
  "Mastercard", "UnionPay", "Discover", "RedotPay", "WildCard", "Airwallex", "Payoneer",
  "Chase", "Amex", "HSBC", "Citi", "OCBC", "DBS", "UOB", "Wise", "Revolut", "Bybit",
  "OneKey", "PokePay", "Infini", "Depay", "DuPay", "NobePay", "Mercury", "PayPal",
  "Visa", "JCB", "Alipay",
] as const;

const CJK_CARD_SUFFIXES = [
  "虚拟卡", "信用卡", "借记卡", "储蓄卡", "全币种", "外币卡", "万事达", "银联",
] as const;

const ASCII_CARD_SUFFIXES = [
  "Visa", "Mastercard", "Amex", "JCB", "UnionPay",
  "Sapphire", "Freedom", "Gold", "Platinum", "Black", "Debit", "Credit", "Card",
] as const;

const ASCII_TRAILING_BOUNDARY = "(?:(?![a-z0-9])|(?=\\d{4}(?!\\d)))";
const CJK_BRAND_PATTERN = CJK_CARD_BRAND_KEYWORDS.map(escapeRegExp).join("|");
const ASCII_BRAND_PATTERN = ASCII_CARD_BRAND_KEYWORDS.map(escapeRegExp).join("|");
const BRAND_ATOM = `(?:(?:${CJK_BRAND_PATTERN})|(?<![a-z0-9])(?:${ASCII_BRAND_PATTERN})${ASCII_TRAILING_BOUNDARY})`;
const SUFFIX_ATOM = `(?:[ \\t]{0,4}(?:(?:${CJK_CARD_SUFFIXES.map(escapeRegExp).join("|")})|(?:${ASCII_CARD_SUFFIXES.map(escapeRegExp).join("|")})${ASCII_TRAILING_BOUNDARY}))`;

const CARD_COMBO_RE = new RegExp(`(${BRAND_ATOM}${SUFFIX_ATOM}{0,2})`, "i");

const BUILT_IN_PAYMENT_METHOD_IDS = new Set<string>([
  "alipay", "wechat", "wechat_pay", "credit_card", "debit_card", "paypal",
  "apple_pay", "google_pay", "bank_transfer", "crypto", "direct_debit", "money",
  "samsung_pay", "klarna", "amazon_pay", "sepa", "skrill", "sofort", "stripe",
  "affirm", "elo", "facebook_pay", "giropay", "ideal", "union_pay", "interac",
  "paysafe", "poli", "qiwi", "shop_pay", "venmo", "verifone", "webmoney", "other",
]);

const GENERIC_PAYMENT_METHOD_LABELS = new Set<string>([
  "credit_card", "debit_card", "bank_transfer", "direct_debit", "crypto", "money", "cash", "card", "other",
  "信用卡", "借记卡", "储蓄卡", "银行卡", "银行转账", "直接扣款", "加密货币", "现金", "其他",
]);

const CUSTOM_PAYMENT_METHOD_ID_RE = /^(?:pm|pay|payment|custom)[_-][a-z0-9_-]+$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXPLICIT_LAST4_RE = /(?:尾号|末四位|后四位|卡尾号|卡号后四位|卡号|last\s*4|ending(?:\s+in)?)[:：#*\s-]{0,8}(\d{4})(?![0-9])/i;
const MASKED_LAST4_RE = /(?:[*•·]{2,4})\s{0,4}(\d{4})(?![0-9])/;
const HASH_LAST4_RE = /#(\d{4})(?![0-9])/;
const BRAND_NEAR_LAST4_RE = new RegExp(
  `(?:${BRAND_ATOM}|信用卡|借记卡|储蓄卡|银行卡|外币卡)[^0-9\\n]{0,16}(?<![0-9])(\\d{4})(?![0-9])`,
  "i",
);
const STANDALONE_4_DIGITS_RE = /(?<![0-9A-Za-z])(\d{4})(?![0-9A-Za-z])/g;

const CHATGPT_PRO_AMOUNT_TRAILING_GUARD =
  "(?![a-z0-9×%％]|\\.\\d|-\\d|\\s*(?:元|块|人民币|cny|rmb|eur|gbp|jpy|hkd|twd|人|天|日|周|年|次|个|号|位|席|车))";

const PLAN_RULES: ReadonlyArray<readonly [label: string, pattern: RegExp, requiredPlatform?: string]> = [
  // 细粒度档位优先于粗略 Max / Ultra / Pro / Plus，避免随机数字被误认作档位。
  ["Max 20x", /(?<![a-z0-9])max\s*(?:[-–—]\s*)?20\s*[x×](?![a-z0-9])/i],
  ["Max 5x", /(?<![a-z0-9])max\s*(?:[-–—]\s*)?5\s*[x×](?![a-z0-9])/i],
  ["Ultra 20x", /(?<![a-z0-9])(?:ai\s+)?ultra\s*(?:[-–—]\s*)?20\s*[x×](?![a-z0-9])/i],
  ["Ultra 5x", /(?<![a-z0-9])(?:ai\s+)?ultra\s*(?:[-–—]\s*)?5\s*[x×](?![a-z0-9])/i],
  ["Pro 20x", /(?<![a-z0-9])pro\s*(?:[-–—]\s*)?20\s*[x×](?![a-z0-9])/i],
  ["Pro 5x", /(?<![a-z0-9])pro\s*(?:[-–—]\s*)?5\s*[x×](?![a-z0-9])/i],
  ["Pro 500", new RegExp(`(?<![a-z0-9])pro\\s*(?:[-–—]\\s*)?\\$?500${CHATGPT_PRO_AMOUNT_TRAILING_GUARD}`, "i"), "chatgpt"],
  ["Pro 200", new RegExp(`(?<![a-z0-9])pro\\s*(?:[-–—]\\s*)?\\$?200${CHATGPT_PRO_AMOUNT_TRAILING_GUARD}`, "i"), "chatgpt"],
  ["Pro 100", new RegExp(`(?<![a-z0-9])pro\\s*(?:[-–—]\\s*)?\\$?100${CHATGPT_PRO_AMOUNT_TRAILING_GUARD}`, "i"), "chatgpt"],
  ["Go Plus", /(?<![a-z0-9])go\s*(?:(?:[-–—]\s*)?plus(?![a-z0-9])|\+(?![a-z0-9+]))/i, "opencode"],
  ["Zen", /(?<![a-z0-9])zen(?![a-z0-9])/i, "opencode"],
  ["Black", /(?<![a-z0-9])black(?![a-z0-9])/i, "opencode"],
  ["Go", /(?<![a-z0-9])go(?![a-z0-9])/i, "opencode"],
  ["Go", /(?<![a-z0-9])(?:chatgpt|gpt)\s+go(?![a-z0-9])/i, "chatgpt"],
  ["Ultra", /(?<![a-z0-9])(?:ai\s+)?ultra(?![a-z0-9])/i],
  ["Advanced", /(?<![a-z0-9])advanced(?![a-z0-9])/i],
  ["Enterprise", /(?<![a-z0-9])enterprise(?![a-z0-9])/i],
  ["Business", /(?<![a-z0-9])business(?![a-z0-9])/i],
  ["Team", /(?<![a-z0-9])team(?![a-z0-9])/i],
  ["Max", /(?<![a-z0-9])max(?![a-z0-9])/i],
  ["Plus", /(?<![a-z0-9])plus(?![a-z0-9])/i],
  ["Pro", /(?<![a-z0-9])(?:ai\s+)?pro(?![a-z0-9])/i],
  ["API", /(?<![a-z0-9])api(?![a-z0-9])/i],
];

const EDGE_PUNCTUATION_CHARS = new Set([
  "(", ")", "[", "]", "（", "）", "-", "–", "—", "/", ":", "：", ",", "，",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trimEdgePunctuation(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (EDGE_PUNCTUATION_CHARS.has(value[start]!) || /\s/.test(value[start]!))) start += 1;
  while (end > start && (EDGE_PUNCTUATION_CHARS.has(value[end - 1]!) || /\s/.test(value[end - 1]!))) end -= 1;
  return value.slice(start, end);
}

function isLikelyYear(fourDigits: string): boolean {
  const num = Number.parseInt(fourDigits, 10);
  return num >= 1900 && num <= 2099;
}

function isOpaqueOrBuiltInPaymentMethodId(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (CUSTOM_PAYMENT_METHOD_ID_RE.test(trimmed) || UUID_RE.test(trimmed)) return true;
  const normalizedGeneric = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  if (GENERIC_PAYMENT_METHOD_LABELS.has(normalizedGeneric)) return true;
  if (/^[a-z0-9_-]+$/i.test(trimmed) && (trimmed === trimmed.toLowerCase() || /[_-]/.test(trimmed))) {
    const normalizedId = trimmed.toLowerCase().replace(/-/g, "_");
    if (BUILT_IN_PAYMENT_METHOD_IDS.has(normalizedId)) return true;
  }
  return false;
}

function stripNoiseForTextMatch(raw: string | null): string {
  if (!raw) return "";
  let cleaned = stripFullCardNumbers(raw);
  if (cleaned.includes("@")) {
    cleaned = cleaned.replace(EMAIL_GLOBAL_RE, " ");
  }
  if (cleaned.includes("://")) {
    cleaned = cleaned.replace(URL_GLOBAL_RE, " ");
  }
  return cleaned.replace(DATE_GLOBAL_RE, " ");
}

function extractEmailFromText(raw: string | null): string | null {
  if (!raw || !raw.includes("@")) return null;
  const match = EMAIL_RE.exec(raw);
  if (!match) return null;
  const candidate = match[0].trim();
  if (!candidate || candidate.length > 254) return null;
  return candidate;
}

function extractEmail(input: AiCenterHintInput): string | null {
  return (
    extractEmailFromText(input.account)
    ?? extractEmailFromText(input.notes)
    ?? extractEmailFromText(input.name)
  );
}

function parseHostname(website: string | null): string | null {
  if (!website) return null;
  const trimmed = website.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function detectPlatformFromCleanedText(cleaned: string): string | null {
  if (!cleaned) return null;
  for (const [platformId, pattern] of PLATFORM_TEXT_RULES) {
    if (pattern.test(cleaned)) return platformId;
  }
  return null;
}

function extractPlatformId(website: string | null, cleanedName: string, cleanedNotes: string): string | null {
  const hostname = parseHostname(website);
  if (hostname) {
    for (const [platformId, hostPattern] of PLATFORM_WEBSITE_RULES) {
      if (hostPattern.test(hostname)) return platformId;
    }
  }
  // 只有邮箱（account）和卡名（paymentMethod）时不猜平台，仅看官网、剥离邮箱后的订阅名称和备注。
  return detectPlatformFromCleanedText(cleanedName) ?? detectPlatformFromCleanedText(cleanedNotes);
}

function extractCardLast4FromDedicatedField(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || containsFullCardNumber(trimmed)) return null;
  if (/^\d{4}$/.test(trimmed)) return trimmed;
  const cleaned = stripNoiseForTextMatch(trimmed);
  const explicit = EXPLICIT_LAST4_RE.exec(cleaned) ?? MASKED_LAST4_RE.exec(cleaned) ?? HASH_LAST4_RE.exec(cleaned);
  if (explicit?.[1]) return explicit[1];
  const branded = BRAND_NEAR_LAST4_RE.exec(cleaned);
  if (branded?.[1] && !isLikelyYear(branded[1])) return branded[1];
  return null;
}

function extractCardLast4FromPaymentMethod(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || isOpaqueOrBuiltInPaymentMethodId(trimmed) || containsFullCardNumber(trimmed)) return null;
  const cleaned = stripNoiseForTextMatch(trimmed);
  const explicit = EXPLICIT_LAST4_RE.exec(cleaned) ?? MASKED_LAST4_RE.exec(cleaned) ?? HASH_LAST4_RE.exec(cleaned);
  if (explicit?.[1]) return explicit[1];
  const branded = BRAND_NEAR_LAST4_RE.exec(cleaned);
  if (branded?.[1] && !isLikelyYear(branded[1])) return branded[1];

  STANDALONE_4_DIGITS_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STANDALONE_4_DIGITS_RE.exec(cleaned)) !== null) {
    const digits = match[1];
    if (!digits || isLikelyYear(digits)) continue;
    const after = cleaned.slice(match.index + digits.length);
    if (/^\s*(?:年|月|日|x|X|GB|TB|MB|K|M|刀|元|USD|CNY|EUR)/i.test(after)) continue;
    return digits;
  }
  return null;
}

function extractCardLast4FromCleanedFreeText(cleaned: string): string | null {
  if (!cleaned) return null;
  const explicit = EXPLICIT_LAST4_RE.exec(cleaned) ?? MASKED_LAST4_RE.exec(cleaned);
  if (explicit?.[1]) return explicit[1];
  const branded = BRAND_NEAR_LAST4_RE.exec(cleaned);
  if (branded?.[1] && !isLikelyYear(branded[1])) {
    const after = cleaned.slice((branded.index ?? 0) + branded[0].length);
    if (!/^\s*(?:年|月|日|[-/.]|x|X|GB|TB)/i.test(after)) return branded[1];
  }
  return null;
}

function extractCardLast4(input: AiCenterHintInput, cleanedName: string, cleanedNotes: string): string | null {
  return (
    extractCardLast4FromDedicatedField(input.cardLast4)
    ?? extractCardLast4FromPaymentMethod(input.paymentMethod)
    ?? extractCardLast4FromCleanedFreeText(cleanedNotes)
    ?? extractCardLast4FromCleanedFreeText(cleanedName)
  );
}

function cleanPaymentMethodToCardName(raw: string | null): string | null {
  if (!raw || isOpaqueOrBuiltInPaymentMethodId(raw)) return null;
  let cleaned = stripNoiseForTextMatch(raw)
    .replace(/(?:尾号|末四位|后四位|卡尾号|卡号后四位|卡号|last\s*4|ending(?:\s+in)?)[:：#*\s-]{0,8}\d{4}/gi, " ")
    .replace(/[*•·]{2,4}\s{0,4}\d{4}/g, " ")
    .replace(/#\d{4}\b/g, " ")
    .replace(/(?:\(\s*\d{4}\s*\)|\[\s*\d{4}\s*\]|（\s*\d{4}\s*）)/g, " ")
    .replace(/(?:^|\s)\d{4}$/g, " ")
    .replace(/(?<=[A-Za-z\u4e00-\u9fff])\d{4}$/g, "")
    .replace(/\s+/g, " ");
  cleaned = trimEdgePunctuation(cleaned);

  if (!cleaned || /^[\d\s*•·#\-_/]+$/.test(cleaned)) return null;
  if (isOpaqueOrBuiltInPaymentMethodId(cleaned)) return null;
  if (containsSensitiveValue(cleaned)) return null;
  if (cleaned.length > 80) cleaned = cleaned.slice(0, 80).trim();
  return cleaned || null;
}

function extractCardNameFromCleanedText(cleaned: string): string | null {
  if (!cleaned) return null;
  const combo = CARD_COMBO_RE.exec(cleaned);
  const matched = combo?.[1]?.replace(/\s+/g, " ").trim();
  if (!matched || matched.length > 80 || containsSensitiveValue(matched)) return null;
  return matched;
}

function extractCardName(
  paymentMethod: string | null,
  cleanedName: string,
  cleanedNotes: string,
): string | null {
  return (
    cleanPaymentMethodToCardName(paymentMethod)
    ?? extractCardNameFromCleanedText(cleanedName)
    ?? extractCardNameFromCleanedText(cleanedNotes)
  );
}

function extractPlanFromCleanedText(cleaned: string, platformId: string | null): string | null {
  if (!cleaned) return null;
  const normalized = cleaned.normalize("NFKC").replace(/\s+/g, " ");
  for (const [label, pattern, requiredPlatform] of PLAN_RULES) {
    if (requiredPlatform && platformId !== requiredPlatform) continue;
    if (pattern.test(normalized)) return label;
  }
  return null;
}

function extractPlan(cleanedName: string, cleanedNotes: string, platformId: string | null): string | null {
  return extractPlanFromCleanedText(cleanedName, platformId) ?? extractPlanFromCleanedText(cleanedNotes, platformId);
}

/** 从本地订阅与拼车字段识别 AI 中心建议值；绝不调用外部服务，也不回传原始备注。 */
export function extractAiCenterHints(input: AiCenterHintInput): AiCenterSourceHints {
  const email = extractEmail(input);
  const cleanedName = stripNoiseForTextMatch(input.name);
  const cleanedNotes = stripNoiseForTextMatch(input.notes);
  const platformId = extractPlatformId(input.website, cleanedName, cleanedNotes);
  const cardLast4 = extractCardLast4(input, cleanedName, cleanedNotes);
  const cardName = extractCardName(input.paymentMethod, cleanedName, cleanedNotes);
  const plan = extractPlan(cleanedName, cleanedNotes, platformId);
  return { email, cardName, cardLast4, platformId, plan };
}
