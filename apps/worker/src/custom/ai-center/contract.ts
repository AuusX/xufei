/**
 * AI 中心 API 契约、默认值、请求校验与敏感凭据/完整卡号守卫。
 *
 * 与前端严格共享字段名与长度边界；拒绝写入完整银行卡号、CVV、密码或 API Key/Token。
 */
import type { CostSharingSplitMode } from "@renewlet/shared/cost-sharing";
import { z } from "zod";
import type { CarpoolBillingCycle, CarpoolMemberStatus } from "../carpool/shared";

export const AI_ACCOUNT_STATUSES = ["normal", "backup", "restricted", "banned", "archived"] as const;
export type AiAccountStatus = (typeof AI_ACCOUNT_STATUSES)[number];

export interface AiCenterPlatform {
  id: string;
  name: string;
  pinned: boolean;
}

export interface AiCenterPlanPrice {
  platformId: string;
  plan: string;
  usdCents: number;
}

export interface AiCenterLink {
  subscriptionId: string;
  platformId: string;
  alias?: string | undefined;
  email?: string | undefined;
  cardName?: string | undefined;
  cardLast4?: string | undefined;
  plan?: string | undefined;
  loginMethod?: string | undefined;
  usage?: string | undefined;
  accountStatus?: AiAccountStatus | undefined;
}

export interface AiCenterSourcePlanRef {
  id: string;
  name: string;
}

export interface AiCenterSourceHints {
  email: string | null;
  cardName: string | null;
  cardLast4: string | null;
  platformId: string | null;
  plan: string | null;
}

/**
 * 与前端 `CarpoolMember` 类型兼容的脱敏成员视图：保留金额计算与展示字段，
 * 不透传微信、邮箱与备注等无关隐私字段。
 */
export interface AiCenterSourceMember {
  id: string;
  name: string;
  currency?: string | undefined;
  customAmount?: number | undefined;
  amount: number;
  joinDate: string | null;
  expiryDate: string | null;
  status: CarpoolMemberStatus;
  billingCycle: CarpoolBillingCycle;
  customDays: number | null;
  autoCalcExpiry: boolean;
  effectiveExpiry: string | null;
  reminderDays: number;
  wechat: null;
  email: null;
  amountCny: number | null;
  monthlyAmountCny: number | null;
  collectible: boolean;
}

/** 聚合自上游订阅 + 拼车只读快照 + 本地识别 hints 的 AI 中心来源订阅视图。 */
export interface AiCenterSource {
  id: string;
  name: string;
  logo: string | null;
  price: number;
  currency: string;
  status: string;
  nextBillingDate: string;
  updatedAt: string;
  account: string | null;
  cardLast4: string | null;
  enabled: boolean;
  collectionReminderEnabled?: boolean | undefined;
  splitMode: CostSharingSplitMode;
  members: AiCenterSourceMember[];
  yourShare: number | null;
  plans: AiCenterSourcePlanRef[];
  billingCycle: string;
  oneTimeTermCount: number | null;
  oneTimeTermUnit: string | null;
  paymentMethod: string | null;
  website: string | null;
  hints: AiCenterSourceHints;
}

export interface AiCenterStateResponse {
  revision: number;
  platforms: AiCenterPlatform[];
  links: AiCenterLink[];
  planPrices: AiCenterPlanPrice[];
  subscriptions: AiCenterSource[];
}

export const MAX_PLAN_PRICE_USD_CENTS = 99_999_999;

/** 套餐标价规范化 key（与前端保持逐字一致）：同一用户同平台下按此 key 唯一。 */
export function normalizeAiPlanKey(plan: string): string {
  return plan.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export const DEFAULT_AI_CENTER_PLATFORMS: readonly AiCenterPlatform[] = [
  { id: "claude", name: "Claude", pinned: false },
  { id: "chatgpt", name: "ChatGPT", pinned: false },
  { id: "gemini", name: "Gemini", pinned: false },
  { id: "deepseek", name: "DeepSeek", pinned: false },
  { id: "opencode", name: "OpenCode", pinned: false },
];

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const FULL_CARD_CANDIDATE_RE = /(?<![0-9A-Za-z])\d(?:[\s-]?\d){12,18}(?![0-9A-Za-z])/g;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /(?:^|[\s,;:|/(\[])(?:password|passwd|pwd|passcode|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|cookie|cvv|cvc|cid|csc|密码|口令|密钥|安全码|卡密)\s*[:=：]\s*\S+/i,
  /(?<![A-Za-z0-9])(?:cvv|cvc|cid|csc)\s*[:=：\s]\s*\d{3,4}(?![0-9])/i,
];

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function isFullCardMatch(rawMatch: string): boolean {
  const digits = rawMatch.replace(/[\s-]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  if (digits.length >= 15) return true;
  return passesLuhn(digits);
}

/** 检测文本中是否包含完整银行卡号（13-19 位卡号）。 */
export function containsFullCardNumber(value: string): boolean {
  if (!value) return false;
  FULL_CARD_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FULL_CARD_CANDIDATE_RE.exec(value)) !== null) {
    if (isFullCardMatch(match[0])) return true;
  }
  return false;
}

/** 检测文本中是否包含完整卡号或明文密码/CVV/API Key/Token 等凭据。 */
export function containsSensitiveValue(value: string): boolean {
  if (!value) return false;
  if (containsFullCardNumber(value)) return true;
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(value));
}

/** 清理文本中的完整卡号片段（用于只读透出防御，避免误返回完整卡号）。 */
export function stripFullCardNumbers(value: string): string {
  FULL_CARD_CANDIDATE_RE.lastIndex = 0;
  return value.replace(FULL_CARD_CANDIDATE_RE, (matched) => (isFullCardMatch(matched) ? "" : matched));
}

/** 对只读透出的文本字段做完整卡号脱敏；普通文本原样返回。 */
export function maskFullCardNumbers(value: string | null): string | null {
  if (value === null) return null;
  if (!containsFullCardNumber(value)) return value;
  FULL_CARD_CANDIDATE_RE.lastIndex = 0;
  const masked = value.replace(FULL_CARD_CANDIDATE_RE, (matched) => {
    if (!isFullCardMatch(matched)) return matched;
    const digits = matched.replace(/[\s-]/g, "");
    return `••••${digits.slice(-4)}`;
  });
  return masked.trim() || null;
}

/** 源 cardLast4 只允许规范 4 位数字；历史脏数据（完整卡号、非 4 位或夹带文本）一律收敛为 null。 */
export function sanitizeReadCardLast4(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return /^\d{4}$/.test(trimmed) ? trimmed : null;
}

function safeIdSchema(maxLen: number) {
  return z
    .string()
    .refine((value) => !CONTROL_CHARS_RE.test(value), "ID 不能包含控制字符")
    .transform((value) => value.trim())
    .pipe(z.string().min(1).max(maxLen));
}

function safeOptionalTextSchema(maxLen: number) {
  return z
    .string()
    .trim()
    .max(maxLen)
    .refine((value) => !containsSensitiveValue(value), "禁止保存完整银行卡号或明文凭据")
    .optional();
}

const platformSchema = z
  .object({
    id: safeIdSchema(64),
    name: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .refine((value) => !containsSensitiveValue(value), "禁止保存完整银行卡号或明文凭据"),
    pinned: z.boolean(),
  })
  .strict();

const accountStatusSchema = z
  .union([z.literal(""), z.enum(AI_ACCOUNT_STATUSES)])
  .transform((value): AiAccountStatus | undefined => (value ? value : undefined))
  .optional();

const linkSchema = z
  .object({
    subscriptionId: safeIdSchema(64),
    platformId: safeIdSchema(64),
    alias: safeOptionalTextSchema(80),
    email: safeOptionalTextSchema(254),
    cardName: safeOptionalTextSchema(80),
    cardLast4: z
      .string()
      .trim()
      .refine((value) => value === "" || /^\d{4}$/.test(value), "卡尾号必须为空或 4 位数字")
      .optional(),
    plan: safeOptionalTextSchema(80),
    loginMethod: safeOptionalTextSchema(80),
    usage: safeOptionalTextSchema(200),
    accountStatus: accountStatusSchema,
  })
  .strict();

const planPriceSchema = z
  .object({
    platformId: safeIdSchema(64),
    plan: z
      .string()
      .refine((value) => !CONTROL_CHARS_RE.test(value), "套餐名称不能包含控制字符")
      .transform((value) => value.trim())
      .pipe(
        z
          .string()
          .min(1)
          .max(80)
          .refine((value) => normalizeAiPlanKey(value).length > 0, "套餐名称不能为空")
          .refine((value) => !containsSensitiveValue(value), "禁止保存完整银行卡号或明文凭据"),
      ),
    usdCents: z.number().int().min(0).max(MAX_PLAN_PRICE_USD_CENTS),
  })
  .strict();

export const putAiCenterStateSchema = z
  .object({
    revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    platforms: z.array(platformSchema),
    links: z.array(linkSchema),
    planPrices: z.array(planPriceSchema).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const platformIds = new Set<string>();
    data.platforms.forEach((platform, index) => {
      if (platformIds.has(platform.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["platforms", index, "id"],
          message: `重复的平台 ID：${platform.id}`,
        });
      } else {
        platformIds.add(platform.id);
      }
    });

    const subscriptionIds = new Set<string>();
    data.links.forEach((link, index) => {
      if (subscriptionIds.has(link.subscriptionId)) {
        ctx.addIssue({
          code: "custom",
          path: ["links", index, "subscriptionId"],
          message: `重复关联的订阅 ID：${link.subscriptionId}`,
        });
      } else {
        subscriptionIds.add(link.subscriptionId);
      }
      if (!platformIds.has(link.platformId)) {
        ctx.addIssue({
          code: "custom",
          path: ["links", index, "platformId"],
          message: `关联引用了不存在的平台 ID：${link.platformId}`,
        });
      }
    });

    if (data.planPrices) {
      const seenKeysByPlatform = new Map<string, Set<string>>();
      data.planPrices.forEach((item, index) => {
        if (!platformIds.has(item.platformId)) {
          ctx.addIssue({
            code: "custom",
            path: ["planPrices", index, "platformId"],
            message: `套餐标价引用了不存在的平台 ID：${item.platformId}`,
          });
        }
        const planKey = normalizeAiPlanKey(item.plan);
        let seen = seenKeysByPlatform.get(item.platformId);
        if (!seen) {
          seen = new Set<string>();
          seenKeysByPlatform.set(item.platformId, seen);
        }
        if (seen.has(planKey)) {
          ctx.addIssue({
            code: "custom",
            path: ["planPrices", index, "plan"],
            message: `同一平台下重复的套餐标价：${item.plan}`,
          });
        } else {
          seen.add(planKey);
        }
      });
    }
  });

export type PutAiCenterStateInput = z.infer<typeof putAiCenterStateSchema>;

export function toAccountStatus(value: string | null | undefined): AiAccountStatus | undefined {
  if (!value) return undefined;
  return (AI_ACCOUNT_STATUSES as readonly string[]).includes(value) ? (value as AiAccountStatus) : undefined;
}
