/**
 * AI 中心 API 客户端（前端）。
 *
 * 复用应用既有的产品会话头 `getProductCsrfHeader()` 与 locale 头；成功响应统一是 `{ data: ... }` 信封。
 * 后端契约：`GET /api/custom/ai-center/state` 与 `PUT /api/custom/ai-center/state`（全量原子替换 + revision 乐观锁）。
 */
import type { CarpoolSubscription } from "@/custom/carpool/api";
import { getLocaleHeaders } from "@/i18n/api-locale";
import { getProductCsrfHeader } from "@/services/product-session";

export const AI_ACCOUNT_STATUSES = [
  "normal",
  "backup",
  "restricted",
  "banned",
  "archived",
] as const;

export type AiAccountStatus = (typeof AI_ACCOUNT_STATUSES)[number];

export interface AiPlatform {
  id: string;
  name: string;
  pinned: boolean;
}

export interface AiLink {
  subscriptionId: string;
  platformId: string;
  alias?: string;
  email?: string;
  cardName?: string;
  cardLast4?: string;
  plan?: string;
  loginMethod?: string;
  usage?: string;
  accountStatus?: AiAccountStatus;
}

export interface AiSourcePlanRef {
  id: string;
  name: string;
}

export interface AiSourceHints {
  email: string | null;
  cardName: string | null;
  cardLast4: string | null;
  platformId: string | null;
  plan: string | null;
}

export interface AiSourceSubscription extends CarpoolSubscription {
  plans: AiSourcePlanRef[];
  billingCycle: string;
  oneTimeTermCount: number | null;
  oneTimeTermUnit: string | null;
  paymentMethod: string | null;
  website: string | null;
  hints: AiSourceHints;
}

export interface AiPlanPrice {
  platformId: string;
  plan: string;
  usdCents: number;
}

export interface AiCenterState {
  revision: number;
  platforms: AiPlatform[];
  links: AiLink[];
  subscriptions: AiSourceSubscription[];
  planPrices?: AiPlanPrice[];
}

export interface SaveAiCenterStateInput {
  revision: number;
  platforms: AiPlatform[];
  links: AiLink[];
  planPrices?: AiPlanPrice[];
}

export interface SaveAiCenterStateResult {
  revision: number;
}

export class AiCenterApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AiCenterApiError";
  }
}

export function isAiCenterConflictError(error: unknown): error is AiCenterApiError {
  return error instanceof AiCenterApiError && error.status === 409;
}

const AI_CENTER_STATE_URL = "/api/custom/ai-center/state";

export function aiCenterStateQueryKey(userId: string | null) {
  return ["ai-center", "state", userId ?? "anonymous"] as const;
}

function extractErrorInfo(payload: unknown): {
  message: string | null;
  code: string | null;
  details: unknown;
} {
  if (!payload || typeof payload !== "object") {
    return { message: null, code: null, details: undefined };
  }
  const record = payload as Record<string, unknown>;
  const error = record["error"];
  if (error && typeof error === "object") {
    const errRecord = error as Record<string, unknown>;
    return {
      message: typeof errRecord["message"] === "string" ? errRecord["message"] : null,
      code: typeof errRecord["code"] === "string" ? errRecord["code"] : null,
      details: errRecord["details"],
    };
  }
  return {
    message: typeof record["message"] === "string" ? record["message"] : null,
    code: null,
    details: undefined,
  };
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("content-type", "application/json");
  for (const [key, value] of Object.entries(getProductCsrfHeader())) {
    headers.set(key, value);
  }
  for (const [key, value] of Object.entries(getLocaleHeaders())) {
    if (!headers.has(key)) headers.set(key, value);
  }
  const response = await fetch(url, { ...init, headers, credentials: "include" });
  const payload = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!response.ok) {
    const info = extractErrorInfo(payload);
    throw new AiCenterApiError(
      info.message ?? response.statusText,
      response.status,
      info.code,
      info.details,
    );
  }
  return (payload?.data ?? null) as T;
}

const MAX_PLAN_PRICE_USD_CENTS = 99_999_999;

function sanitizePlanPrices(raw: unknown): AiPlanPrice[] {
  if (!Array.isArray(raw)) return [];
  const result: AiPlanPrice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const platformId = typeof record["platformId"] === "string" ? record["platformId"].trim() : "";
    const plan = typeof record["plan"] === "string" ? record["plan"] : "";
    const usdCents = record["usdCents"];
    if (
      !platformId ||
      !plan.trim() ||
      typeof usdCents !== "number" ||
      !Number.isInteger(usdCents) ||
      usdCents < 0 ||
      usdCents > MAX_PLAN_PRICE_USD_CENTS
    ) {
      continue;
    }
    result.push({ platformId, plan, usdCents });
  }
  return result;
}

/** 读取当前用户的 AI 中心全量状态（revision、平台、关联、套餐标价覆盖与全部源订阅）。 */
export async function fetchAiCenterState(): Promise<AiCenterState> {
  const data = await apiFetch<AiCenterState | null>(AI_CENTER_STATE_URL);
  if (!data) {
    throw new AiCenterApiError("AI 中心响应数据为空", 500);
  }
  return {
    revision: typeof data.revision === "number" ? data.revision : 0,
    platforms: Array.isArray(data.platforms) ? data.platforms : [],
    links: Array.isArray(data.links) ? data.links : [],
    subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [],
    planPrices: sanitizePlanPrices(data.planPrices),
  };
}

/** 全量原子保存 AI 中心平台列表与账号关联（携带 revision 乐观锁，陈旧返回 409）。 */
export async function saveAiCenterState(
  input: SaveAiCenterStateInput,
): Promise<SaveAiCenterStateResult> {
  const data = await apiFetch<SaveAiCenterStateResult | null>(AI_CENTER_STATE_URL, {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return {
    revision: typeof data?.revision === "number" ? data.revision : input.revision + 1,
  };
}
