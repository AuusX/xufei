/**
 * 拼车 API 客户端（前端）。
 *
 * 复用应用既有的产品会话头 `getProductCsrfHeader()` 与 locale 头；成功响应统一是 `{ data: ... }` 信封。
 * 类型在此本地声明，与后端 `apps/worker/src/custom/carpool/store.ts` 的返回结构对应。
 */
import { getLocaleHeaders } from "@/i18n/api-locale";
import { getProductCsrfHeader } from "@/services/product-session";

export type CarpoolSplitMode = "equal" | "custom";
export type CarpoolMemberStatus = "active" | "paused" | "expired";
export type CarpoolBillingCycle = "monthly" | "quarterly" | "yearly" | "custom";

export interface CarpoolMember {
  id: string;
  name: string;
  note?: string;
  currency?: string;
  customAmount?: number;
  amount: number;
  joinDate: string | null;
  expiryDate: string | null;
  status: CarpoolMemberStatus;
  billingCycle: CarpoolBillingCycle;
  customDays: number | null;
  autoCalcExpiry: boolean;
  effectiveExpiry: string | null;
  reminderDays: number;
  wechat: string | null;
  email: string | null;
  amountCny: number | null;
  /** 成员实付人民币的月均值（仅自定义金额模式下按成员扣费周期折算；均摊模式为 null）。amountCny 仍是整期原值，供切回自定义时回填。 */
  monthlyAmountCny: number | null;
  /** 这个月是否收得到他的钱（拼车已启用、在车上且未过期）；关闭拼车或暂停/已过期的不计入应收，也不抵扣「你承担」。 */
  collectible: boolean;
}

export interface CarpoolSubscription {
  id: string;
  name: string;
  logo: string | null;
  /** 月均价格（非月付订阅已按平均每月折算，而非整期总价）。 */
  price: number;
  currency: string;
  status: string;
  nextBillingDate: string;
  /** 服务端订阅更新时间，用作拼车编辑的乐观锁版本。 */
  updatedAt: string;
  account: string | null;
  cardLast4: string | null;
  enabled: boolean;
  /** 上游家庭共享是否已开启收款提醒（用于关闭拼车时提示副作用）。 */
  collectionReminderEnabled?: boolean;
  splitMode: CarpoolSplitMode;
  members: CarpoolMember[];
  /** 你自己承担的月均份额；跨币种时后端无汇率源返回 null，由前端按实时汇率折算。 */
  yourShare: number | null;
}

export interface CarpoolPlanStats {
  totalCars: number;
  activeCars: number;
  emptyCars: number;
  /** 每月应收，按币种分桶（前端用实时汇率折成人民币合计）。只含「本月收得到」的车友。 */
  receivableByCurrency: Record<string, number>;
}

export interface CarpoolPlanSummary {
  id: string;
  name: string;
  stats: CarpoolPlanStats;
}

export interface CarpoolPlanDetail extends CarpoolPlanSummary {
  subscriptions: CarpoolSubscription[];
}

export interface CarpoolMemberDraft {
  id?: string;
  name: string;
  note?: string;
  customAmount?: number;
  joinDate?: string;
  expiryDate?: string;
  status?: CarpoolMemberStatus;
  billingCycle?: CarpoolBillingCycle;
  customDays?: number;
  autoCalcExpiry?: boolean;
  reminderDays?: number;
  wechat?: string;
  email?: string;
  amountCny?: number | null;
}

export interface SaveCarpoolMembersInput {
  expectedUpdatedAt: string;
  enabled: boolean;
  /** 上游家庭共享是否已开启收款提醒（用于关闭拼车时提示副作用）。 */
  collectionReminderEnabled?: boolean;
  splitMode: CarpoolSplitMode;
  account?: string;
  cardLast4?: string;
  members: CarpoolMemberDraft[];
}

export class CarpoolApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "CarpoolApiError";
  }
}

export function isCarpoolConflictError(error: unknown): error is CarpoolApiError {
  return error instanceof CarpoolApiError && error.status === 409;
}

function extractErrorInfo(payload: unknown): { message: string | null; code: string | null; details: unknown } {
  if (!payload || typeof payload !== "object") return { message: null, code: null, details: undefined };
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
  for (const [key, value] of Object.entries(getProductCsrfHeader())) headers.set(key, value);
  for (const [key, value] of Object.entries(getLocaleHeaders())) {
    if (!headers.has(key)) headers.set(key, value);
  }
  const response = await fetch(url, { ...init, headers, credentials: "include" });
  const payload = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!response.ok) {
    const info = extractErrorInfo(payload);
    throw new CarpoolApiError(info.message ?? response.statusText, response.status, info.code, info.details);
  }
  return (payload?.data ?? null) as T;
}

const PLANS_URL = "/api/custom/carpool/plans";

/** 列出「正在续费」(active) 的订阅，供加入计划时选择。 */
export async function fetchCarpoolSubscriptions(): Promise<CarpoolSubscription[]> {
  const data = await apiFetch<{ subscriptions: CarpoolSubscription[] } | null>("/api/custom/carpool/subscriptions");
  return data?.subscriptions ?? [];
}

/** 列出用户的所有拼车计划（含统计）。 */
export async function fetchCarpoolPlans(): Promise<CarpoolPlanSummary[]> {
  const data = await apiFetch<{ plans: CarpoolPlanSummary[] } | null>(PLANS_URL);
  return data?.plans ?? [];
}

/** 创建拼车计划。 */
export async function createCarpoolPlan(name: string): Promise<CarpoolPlanSummary | null> {
  const data = await apiFetch<{ plan: CarpoolPlanSummary } | null>(PLANS_URL, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  return data?.plan ?? null;
}

/** 读取一个计划的详情（订阅视图 + 统计）。 */
export async function fetchCarpoolPlanDetail(planId: string): Promise<CarpoolPlanDetail | null> {
  const data = await apiFetch<{ plan: CarpoolPlanDetail } | null>(`${PLANS_URL}/${encodeURIComponent(planId)}`);
  return data?.plan ?? null;
}

/** 重命名计划。 */
export async function renameCarpoolPlan(planId: string, name: string): Promise<CarpoolPlanDetail | null> {
  const data = await apiFetch<{ plan: CarpoolPlanDetail } | null>(`${PLANS_URL}/${encodeURIComponent(planId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
  return data?.plan ?? null;
}

/** 删除计划。 */
export async function deleteCarpoolPlan(planId: string): Promise<void> {
  await apiFetch<{ ok: boolean } | null>(`${PLANS_URL}/${encodeURIComponent(planId)}`, { method: "DELETE" });
}

/** 把一个订阅加入计划。 */
export async function addSubscriptionToPlan(planId: string, subscriptionId: string): Promise<CarpoolPlanDetail | null> {
  const data = await apiFetch<{ plan: CarpoolPlanDetail } | null>(
    `${PLANS_URL}/${encodeURIComponent(planId)}/subscriptions`,
    { method: "POST", body: JSON.stringify({ subscriptionId }) },
  );
  return data?.plan ?? null;
}

/** 从计划移除一个订阅。 */
export async function removeSubscriptionFromPlan(planId: string, subscriptionId: string): Promise<CarpoolPlanDetail | null> {
  const data = await apiFetch<{ plan: CarpoolPlanDetail } | null>(
    `${PLANS_URL}/${encodeURIComponent(planId)}/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { method: "DELETE" },
  );
  return data?.plan ?? null;
}

/** 覆盖式保存一条订阅的拼车成员（携带乐观锁 expectedUpdatedAt）。 */
export async function saveCarpoolMembers(
  subscriptionId: string,
  input: SaveCarpoolMembersInput,
): Promise<{ updatedAt: string | null }> {
  const data = await apiFetch<{ ok: boolean; updatedAt?: string } | null>(
    `/api/custom/carpool/subscriptions/${encodeURIComponent(subscriptionId)}/members`,
    { method: "PUT", body: JSON.stringify(input) },
  );
  return { updatedAt: data?.updatedAt ?? null };
}

/** 手动续费一个成员：到期日 +1 个扣费周期、重置提醒；返回新的到期日与订阅版本。 */
export async function renewCarpoolMember(
  subscriptionId: string,
  memberId: string,
  options?: { expectedUpdatedAt?: string },
): Promise<{ newExpiry: string | null; updatedAt: string | null }> {
  const init: RequestInit = { method: "POST" };
  if (options?.expectedUpdatedAt) {
    init.body = JSON.stringify({ expectedUpdatedAt: options.expectedUpdatedAt });
  }
  const data = await apiFetch<{ ok: boolean; newExpiry: string | null; updatedAt?: string } | null>(
    `/api/custom/carpool/subscriptions/${encodeURIComponent(subscriptionId)}/members/${encodeURIComponent(memberId)}/renew`,
    init,
  );
  return { newExpiry: data?.newExpiry ?? null, updatedAt: data?.updatedAt ?? null };
}

export interface CarpoolNotification {
  enabled: boolean;
  webhookUrl: string;
  webhookMethod: "GET" | "POST";
  webhookHeaders: string;
  webhookPayload: string;
}

/** 读取拼车通知配置。 */
export async function fetchCarpoolNotification(): Promise<CarpoolNotification | null> {
  const data = await apiFetch<{ notification: CarpoolNotification } | null>("/api/custom/carpool/notification");
  return data?.notification ?? null;
}

/** 保存拼车通知配置。 */
export async function saveCarpoolNotification(config: CarpoolNotification): Promise<void> {
  await apiFetch<{ notification: CarpoolNotification } | null>("/api/custom/carpool/notification", {
    method: "PUT",
    body: JSON.stringify(config),
  });
}

/** 用给定配置发一条测试通知。 */
export async function testCarpoolNotification(config: CarpoolNotification): Promise<void> {
  await apiFetch<{ ok: boolean } | null>("/api/custom/carpool/notification/test", {
    method: "POST",
    body: JSON.stringify(config),
  });
}

export interface CarpoolNotificationLog {
  id: string;
  createdAt: string;
  ok: boolean;
  error: string | null;
  context: string | null;
}

/** 读取拼车通知发送历史（含失败原因）。 */
export async function fetchCarpoolNotificationLog(): Promise<CarpoolNotificationLog[]> {
  const data = await apiFetch<{ log: CarpoolNotificationLog[] } | null>("/api/custom/carpool/notification/log");
  return data?.log ?? [];
}
