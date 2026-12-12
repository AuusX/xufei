/**
 * AI 中心本地规则识别器（纯函数，零外部请求 / 零外部 AI 调用）。
 *
 * 从拼车账号/尾号、订阅名称/备注、支付方式、官网提取建议字段：
 * - email / cardName / cardLast4 / platformId / plan；
 * - 只有邮箱和卡名时不猜平台（邮箱域名如 gmail.com 不触发 gemini，支付方式不参与平台猜测）；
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

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const EMAIL_GLOBAL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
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

const CARD_BRAND_KEYWORDS = [
  "招商银行", "招行", "建设银行", "建行", "工商银行", "工行", "中国银行", "中行",
  "农业银行", "农行", "交通银行", "交行", "中信银行", "中信", "广发银行", "广发",
  "浦发银行", "浦发", "民生银行", "民生", "兴业银行", "兴业", "平安银行", "平安",
  "光大银行", "光大", "华夏银行", "华夏", "邮储银行", "邮储", "汇丰", "花旗", "渣打", "众安",
  "American Express", "Standard Chartered", "Bank of America", "Capital One", "Wells Fargo",
  "Apple Card", "Apple Pay", "Google Pay", "WeChat Pay", "ZA Bank",
  "Mastercard", "UnionPay", "Discover", "RedotPay", "WildCard", "Airwallex", "Payoneer",
  "Chase", "Amex", "HSBC", "Citi", "OCBC", "DBS", "UOB", "Wise", "Revolut", "Bybit",
  "OneKey", "PokePay", "Infini", "Depay", "DuPay", "NobePay", "Mercury", "PayPal",
  "Visa", "JCB", "Alipay", "万事达", "银联", "支付宝", "微信支付", "虚拟卡", "全币种",
] as const;

const CARD_BRAND_RE = new RegExp(
  `(?<![a-z0-9])(${CARD_BRAND_KEYWORDS.map(escapeRegExp).join("|")})(?![a-z0-9])`,
  "i",
);

const CARD_COMBO_RE = new RegExp(
  `(?<![a-z0-9])(${CARD_BRAND_KEYWORDS.map(escapeRegExp).join("|")})(?:\\s*(?:${[
    "Visa", "Mastercard", "Amex", "JCB", "UnionPay", "万事达", "银联",
    "Sapphire", "Freedom", "Gold", "Platinum", "Black", "Debit", "Credit", "Card",
    "虚拟卡", "信用卡", "借记卡", "储蓄卡", "全币种", "外币卡",
  ].map(escapeRegExp).join("|")}))?(?![a-z0-9])`,
  "i",
);

const EXPLICIT_LAST4_RE = /(?:尾号|末四位|后四位|卡尾号|卡号后四位|卡号|last\s*4|ending(?:\s+in)?)\s*[:：#*\s-]{0,4}(\d{4})(?![0-9])/i;
const MASKED_LAST4_RE = /(?:[*•·]{2,4})\s*(\d{4})(?![0-9])/;
const HASH_LAST4_RE = /#(\d{4})(?![0-9])/;
const BRAND_NEAR_LAST4_RE = new RegExp(
  `(?:${CARD_BRAND_KEYWORDS.map(escapeRegExp).join("|")}|信用卡|借记卡|储蓄卡|银行卡|外币卡)[^0-9\\n]{0,16}(?<![0-9])(\\d{4})(?![0-9])`,
  "i",
);
const STANDALONE_4_DIGITS_RE = /(?<![0-9A-Za-z])(\d{4})(?![0-9A-Za-z])/g;

const PLAN_RULES: ReadonlyArray<readonly [label: string, pattern: RegExp, requiredPlatform?: string]> = [
  ["Max 20x", /(?<![a-z0-9])max\s*20x(?![a-z0-9])/i],
  ["Max 5x", /(?<![a-z0-9])max\s*5x(?![a-z0-9])/i],
  ["Ultra", /(?<![a-z0-9])(?:ai\s+)?ultra(?![a-z0-9])/i],
  ["Advanced", /(?<![a-z0-9])advanced(?![a-z0-9])/i],
  ["Enterprise", /(?<![a-z0-9])enterprise(?![a-z0-9])/i],
  ["Business", /(?<![a-z0-9])business(?![a-z0-9])/i],
  ["Team", /(?<![a-z0-9])team(?![a-z0-9])/i],
  ["Max", /(?<![a-z0-9])max(?![a-z0-9])/i],
  ["Plus", /(?<![a-z0-9])plus(?![a-z0-9])/i],
  ["Pro", /(?<![a-z0-9])(?:ai\s+)?pro(?![a-z0-9])/i],
  ["Go", /(?<![a-z0-9])(?:chatgpt|gpt)\s+go(?![a-z0-9])/i, "chatgpt"],
  ["Zen", /(?<![a-z0-9])zen(?![a-z0-9])/i, "opencode"],
  ["Black", /(?<![a-z0-9])black(?![a-z0-9])/i, "opencode"],
  ["API", /(?<![a-z0-9])api(?![a-z0-9])/i],
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isLikelyYear(fourDigits: string): boolean {
  const num = Number.parseInt(fourDigits, 10);
  return num >= 1900 && num <= 2099;
}

function stripNoiseForTextMatch(raw: string): string {
  return stripFullCardNumbers(raw)
    .replace(EMAIL_GLOBAL_RE, " ")
    .replace(URL_GLOBAL_RE, " ")
    .replace(DATE_GLOBAL_RE, " ");
}

function extractEmailFromText(raw: string | null): string | null {
  if (!raw) return null;
  const match = EMAIL_RE.exec(raw);
  if (!match) return null;
  const candidate = match[0].replace(/[.,;:)>\]]+$/, "").trim();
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

function detectPlatformFromText(raw: string | null): string | null {
  if (!raw) return null;
  // 先剥离邮箱与完整卡号，避免 gmail.com / claude@example.com 触发误猜。
  const cleaned = stripNoiseForTextMatch(raw);
  for (const [platformId, pattern] of PLATFORM_TEXT_RULES) {
    if (pattern.test(cleaned)) return platformId;
  }
  return null;
}

function extractPlatformId(input: AiCenterHintInput): string | null {
  const hostname = parseHostname(input.website);
  if (hostname) {
    for (const [platformId, hostPattern] of PLATFORM_WEBSITE_RULES) {
      if (hostPattern.test(hostname)) return platformId;
    }
  }
  // 只有邮箱（account）和卡名（paymentMethod）时不猜平台，仅看官网、订阅名称和剥离邮箱后的备注。
  return detectPlatformFromText(input.name) ?? detectPlatformFromText(input.notes);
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
  if (!trimmed || containsFullCardNumber(trimmed)) return null;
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

function extractCardLast4FromFreeText(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripNoiseForTextMatch(raw);
  const explicit = EXPLICIT_LAST4_RE.exec(cleaned) ?? MASKED_LAST4_RE.exec(cleaned);
  if (explicit?.[1]) return explicit[1];
  const branded = BRAND_NEAR_LAST4_RE.exec(cleaned);
  if (branded?.[1] && !isLikelyYear(branded[1])) {
    const after = cleaned.slice((branded.index ?? 0) + branded[0].length);
    if (!/^\s*(?:年|月|日|[-/.]|x|X|GB|TB)/i.test(after)) return branded[1];
  }
  return null;
}

function extractCardLast4(input: AiCenterHintInput): string | null {
  return (
    extractCardLast4FromDedicatedField(input.cardLast4)
    ?? extractCardLast4FromPaymentMethod(input.paymentMethod)
    ?? extractCardLast4FromFreeText(input.notes)
    ?? extractCardLast4FromFreeText(input.name)
  );
}

function cleanPaymentMethodToCardName(raw: string | null): string | null {
  if (!raw) return null;
  let cleaned = stripNoiseForTextMatch(raw)
    .replace(/(?:尾号|末四位|后四位|卡尾号|卡号后四位|卡号|last\s*4|ending(?:\s+in)?)\s*[:：#*\s-]{0,4}\d{4}/gi, " ")
    .replace(/[*•·]{2,4}\s*\d{4}/g, " ")
    .replace(/#\d{4}\b/g, " ")
    .replace(/(?:\(\s*\d{4}\s*\)|\[\s*\d{4}\s*\]|（\s*\d{4}\s*）)/g, " ")
    .replace(/(?:^|\s)\d{4}$/g, " ")
    .replace(/[()[\]（）\-–—/:：,，]+$/g, " ")
    .replace(/^[()[\]（）\-–—/:：,，]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || /^[\d\s*•·#\-_/]+$/.test(cleaned)) return null;
  if (containsSensitiveValue(cleaned)) return null;
  if (cleaned.length > 80) cleaned = cleaned.slice(0, 80).trim();
  return cleaned || null;
}

function extractCardNameFromNotes(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripNoiseForTextMatch(raw);
  const combo = CARD_COMBO_RE.exec(cleaned);
  const matched = (combo?.[0] ?? CARD_BRAND_RE.exec(cleaned)?.[1])?.replace(/\s+/g, " ").trim();
  if (!matched || matched.length > 80 || containsSensitiveValue(matched)) return null;
  return matched;
}

function extractCardName(input: AiCenterHintInput): string | null {
  return cleanPaymentMethodToCardName(input.paymentMethod) ?? extractCardNameFromNotes(input.notes);
}

function extractPlanFromText(raw: string | null, platformId: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripNoiseForTextMatch(raw);
  for (const [label, pattern, requiredPlatform] of PLAN_RULES) {
    if (requiredPlatform && platformId !== requiredPlatform) continue;
    if (pattern.test(cleaned)) return label;
  }
  return null;
}

function extractPlan(input: AiCenterHintInput, platformId: string | null): string | null {
  return extractPlanFromText(input.name, platformId) ?? extractPlanFromText(input.notes, platformId);
}

/** 从本地订阅与拼车字段识别 AI 中心建议值；绝不调用外部服务，也不回传原始备注。 */
export function extractAiCenterHints(input: AiCenterHintInput): AiCenterSourceHints {
  const email = extractEmail(input);
  const platformId = extractPlatformId(input);
  const cardLast4 = extractCardLast4(input);
  const cardName = extractCardName(input);
  const plan = extractPlan(input, platformId);
  return { email, cardName, cardLast4, platformId, plan };
}
