/**
 * 拼车读模型与写模型共用的纯类型与解析/日期工具。
 *
 * 从 store.ts 拆出以控制单文件长度（<=800 行），避免 store.ts 与 subscription-write.ts 循环依赖。
 */
import type { CostSharing, CostSharingCollectionReminder, CostSharingMember } from "@renewlet/shared/cost-sharing";
import { moneyFromUnknown, type MoneyString } from "@renewlet/shared/money";
import { toSubscriptionMonthlyAmount } from "@renewlet/shared/subscription-billing";
import { addBillingCycles, calculateNextBillingDate } from "@renewlet/shared/subscription-renewal";

export type CarpoolMemberStatus = "active" | "paused" | "expired";
export type CarpoolBillingCycle = "monthly" | "quarterly" | "yearly" | "custom";

/** 成员的拼车独有元数据（overlay）。 */
export interface CarpoolMemberMeta {
  joinDate: string | null;
  expiryDate: string | null;
  status: CarpoolMemberStatus;
  billingCycle: CarpoolBillingCycle;
  customDays: number | null;
  autoCalcExpiry: boolean;
  reminderDays: number;
  wechat: string | null;
  email: string | null;
  /** 成员实际支付的人民币金额（原始录入值）；cost_sharing 里的 customAmount 是换算成订阅货币后的值。 */
  amountCny: number | null;
}

/** PUT 入参里的单个成员（cost-sharing 字段 + overlay 字段随行）。 */
export interface CarpoolMemberInput {
  id?: string | undefined;
  name: string;
  note?: string | undefined;
  customAmount?: number | undefined;
  joinDate?: string | undefined;
  expiryDate?: string | undefined;
  status?: CarpoolMemberStatus | undefined;
  billingCycle?: CarpoolBillingCycle | undefined;
  customDays?: number | undefined;
  autoCalcExpiry?: boolean | undefined;
  reminderDays?: number | undefined;
  wechat?: string | undefined;
  email?: string | undefined;
  /**
   * 成员实付人民币金额（整期原值）：
   * - `number`：显式写入（允许 `0`）；
   * - `null`：显式清空为 `NULL`；
   * - `undefined`（未传）：保持 `carpool_member_meta.amount_cny` 现有值（新成员则为 `NULL`）。
   */
  amountCny?: number | null | undefined;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function normalizeText(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function toMemberStatus(value: string | null | undefined): CarpoolMemberStatus {
  return value === "paused" || value === "expired" ? value : "active";
}

export function toBillingCycle(value: string | null | undefined): CarpoolBillingCycle {
  return value === "quarterly" || value === "yearly" || value === "custom" ? value : "monthly";
}

export function defaultMeta(): CarpoolMemberMeta {
  return {
    joinDate: null,
    expiryDate: null,
    status: "active",
    billingCycle: "monthly",
    customDays: null,
    autoCalcExpiry: false,
    reminderDays: -1,
    wechat: null,
    email: null,
    amountCny: null,
  };
}

/**
 * 把成员「按其扣费周期支付的整期金额」折算成月均，与月均总价口径一致。
 * 例：车友季付 ¥240 → 每月 ¥80；年付 ¥1200 → 每月 ¥100。
 */
export function carpoolAmountToMonthly(amount: number, cycle: CarpoolBillingCycle, customDays: number | null): number {
  // 「自定义天数」但天数缺失的历史数据，上游 requireCustomBillingCycle 会抛错；按整期=一个月兜底。
  if (cycle === "custom" && (typeof customDays !== "number" || !Number.isInteger(customDays) || customDays <= 0)) {
    return amount;
  }
  return toSubscriptionMonthlyAmount(amount, {
    billingCycle: cycle === "yearly" ? "annual" : cycle,
    customDays: cycle === "custom" ? customDays : null,
    customCycleUnit: "day",
  });
}

/** 上车时间 + 扣费周期算出到期日（YYYY-MM-DD）。 */
export function addCycle(dateStr: string, cycle: CarpoolBillingCycle, customDays: number | null): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  try {
    return addBillingCycles(
      dateStr,
      cycle === "yearly" ? "annual" : cycle,
      1,
      cycle === "custom" ? customDays : undefined,
      // 上游 requireCustomBillingCycle 要求显式单位，缺了会抛错。
      "day",
    );
  } catch {
    return null;
  }
}

/** 把 YYYY-MM-DD 往后推一天；用作「必须晚于今天」的阈值。 */
function nextDay(dateStr: string): string {
  return new Date(new Date(`${dateStr}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);
}

/**
 * 续费后的新到期日：以成员**当前到期日**为锚点整期推进，直到晚于今天。
 *
 * 锚点必须是原到期日而不是「点击续费的当天」——否则每次给过期车友续费，到期日都会挪到点击那天的
 * 日子上（如上车 7/5、8/21 点续费就变成 9/21）。过期多期时一次推进到最近的未来到期日；没有可用到期日时才退回以今天为锚点。
 */
export function nextRenewalExpiry(
  current: string | null,
  cycle: CarpoolBillingCycle,
  customDays: number | null,
  today: string,
): string {
  const anchor = current && /^\d{4}-\d{2}-\d{2}$/.test(current) ? current : today;
  try {
    return calculateNextBillingDate(
      anchor,
      cycle === "yearly" ? "annual" : cycle,
      cycle === "custom" ? customDays : undefined,
      nextDay(today),
      "day",
    );
  } catch {
    return addCycle(anchor, cycle, customDays) ?? anchor;
  }
}

/** 把上游可能是 MoneyString / number / 脏值的金额收敛成 MoneyString。 */
export function moneyFromUnknownOrUndefined(value: unknown): MoneyString | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return moneyFromUnknown(value) ?? undefined;
}

function parseCollectionReminder(raw: unknown): CostSharingCollectionReminder | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record["enabled"] !== "boolean" || typeof record["reminderDays"] !== "number") return undefined;
  return {
    enabled: record["enabled"],
    reminderDays: record["reminderDays"],
  };
}

/** 把 D1 里的 cost_sharing_json 收敛成安全的 CostSharing；空对象 / 脏数据视为未开启。 */
export function parseCostSharing(raw: string | null | undefined): CostSharing {
  const fallback: CostSharing = { enabled: false, splitMode: "equal", members: [] };
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<CostSharing> | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.members)) return fallback;
    const collectionReminder = parseCollectionReminder(parsed.collectionReminder);
    return {
      enabled: Boolean(parsed.enabled),
      splitMode: parsed.splitMode === "custom" ? "custom" : "equal",
      // collectionReminder / joinedDate 是订阅页「家庭共享」侧的设置，拼车 UI 不管理它们：
      // 原样带过去，否则在拼车里保存一次就把用户在订阅页设的收款提醒清掉了。
      ...(collectionReminder ? { collectionReminder } : {}),
      members: parsed.members
        .filter((member): member is CostSharingMember => Boolean(member) && typeof member === "object" && typeof (member as CostSharingMember).id === "string")
        .map((member) => ({
          id: member.id,
          name: typeof member.name === "string" ? member.name : "",
          note: typeof member.note === "string" ? member.note : undefined,
          ...(member.joinedDate ? { joinedDate: member.joinedDate } : {}),
          currency: typeof member.currency === "string" ? member.currency : undefined,
          customAmount: moneyFromUnknownOrUndefined(member.customAmount),
        })),
    };
  } catch {
    return fallback;
  }
}
