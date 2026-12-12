/**
 * 拼车 overlay + 计划 + 车辆信息读模型与计划管理存储层。
 *
 * 架构位置：
 * - 成员的「姓名 / 付款金额」写进订阅的 `cost_sharing_json`（与「家庭共享」共用，自动同步）。
 * - 成员的拼车独有字段（上车/到期时间、状态、扣费周期、自动计算到期、到期提醒、微信、邮箱）存 `carpool_member_meta`。
 * - 车辆（订阅）的拼车独有信息（gpt账号 / 信用卡尾数）存 `carpool_subscription_meta`。
 * - 「拼车计划」把多个订阅归组：`carpool_plan` + `carpool_plan_subscription`。每个订阅=一辆车。
 * - 共享订阅的原子写入逻辑拆至 `subscription-write.ts`，本文件统一 re-export 以保留既有 API。
 */
import {
  calculateCostSharingMemberAmount,
  type CostSharingMember,
  type CostSharingSplitMode,
} from "@renewlet/shared/cost-sharing";
import { moneyFromUnknown, moneyToNumber, type MoneyString } from "@renewlet/shared/money";
import type { BillingCycle, CustomCycleUnit } from "@renewlet/shared/runtime";
import { toSubscriptionMonthlyAmount } from "@renewlet/shared/subscription-billing";
import type { Env } from "../../types";
import { ensureCarpoolSchema } from "./schema";
import {
  addCycle,
  carpoolAmountToMonthly,
  defaultMeta,
  nextRenewalExpiry,
  parseCostSharing,
  roundMoney,
  toBillingCycle,
  toMemberStatus,
  type CarpoolBillingCycle,
  type CarpoolMemberInput,
  type CarpoolMemberMeta,
  type CarpoolMemberStatus,
} from "./shared";
import {
  renewCarpoolMember,
  saveCarpoolMembers,
  type RenewCarpoolMemberResult,
  type SaveCarpoolMembersInput,
  type SaveCarpoolMembersResult,
} from "./subscription-write";
import { todayForUser } from "./time";

export {
  nextRenewalExpiry,
  renewCarpoolMember,
  saveCarpoolMembers,
  type CarpoolBillingCycle,
  type CarpoolMemberInput,
  type CarpoolMemberMeta,
  type CarpoolMemberStatus,
  type RenewCarpoolMemberResult,
  type SaveCarpoolMembersInput,
  type SaveCarpoolMembersResult,
};

/** 提供给前端的成员视图：cost-sharing 成员 + 计算金额 + overlay 字段 + 计算出的到期日。 */
export interface CarpoolMemberView extends Omit<CostSharingMember, "customAmount">, CarpoolMemberMeta {
  /** 成员自定义金额（订阅货币、整期原值）。上游内部存 MoneyString，拼车对外统一给数字。 */
  customAmount?: number | undefined;
  /** 成员的月均分摊金额（订阅货币）：自定义金额按成员扣费周期折算成月均，均摊份额按月均总价平分。 */
  amount: number;
  /** 成员实付人民币的月均值（仅自定义金额模式下由 amountCny 按成员扣费周期折算；均摊模式为 null）。amountCny 仍是整期原值，供切回自定义时回填。 */
  monthlyAmountCny: number | null;
  /** 实际到期日：开启自动计算时由上车时间+周期得出，否则用手填的到期时间。 */
  effectiveExpiry: string | null;
  /** 这个月是否收得到他的钱（拼车已启用、在车上且未过期）；关闭拼车或暂停/已过期的不计入应收，也不抵扣「你承担」。 */
  collectible: boolean;
}

/** 提供给前端的订阅视图：一条「可拼车」的订阅（一辆车）及其成员。 */
export interface CarpoolSubscriptionView {
  id: string;
  name: string;
  logo: string | null;
  /** 月均价格：非月付订阅（年付/季付/固定服务期一次性等）按平均每月折算，而非整期总价。 */
  price: number;
  currency: string;
  status: string;
  nextBillingDate: string;
  /** 乐观锁版本：编辑草稿冻结打开时的 updatedAt，提交时带回 expectedUpdatedAt 防止并发覆盖。 */
  updatedAt: string;
  /** 车辆信息：gpt账号（拼车独有）。 */
  account: string | null;
  /** 车辆信息：信用卡尾数（拼车独有）。 */
  cardLast4: string | null;
  enabled: boolean;
  /** 上游家庭共享是否已开启收款提醒（用于关闭拼车时给用户明确提示）。 */
  collectionReminderEnabled?: boolean | undefined;
  splitMode: CostSharingSplitMode;
  members: CarpoolMemberView[];
  /**
   * 你自己承担的月均份额（= 月均总价 − 各应收成员合计，下限 0）。
   * 若存在非零跨币种应收（例如 USD 订阅下含 EUR 成员或人民币实付），Worker 无汇率源，返回 null 交由前端按实时汇率折算。
   */
  yourShare: number | null;
}

/** 计划级统计。 */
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
  subscriptions: CarpoolSubscriptionView[];
}

export interface SubscriptionViewRow {
  id: string;
  name: string;
  logo: string | null;
  price: MoneyString | number;
  currency: string;
  status: string;
  next_billing_date: string;
  updated_at: string;
  cost_sharing_json: string | null;
  billing_cycle: BillingCycle;
  custom_days: number | null;
  custom_cycle_unit: CustomCycleUnit | null;
  one_time_term_count: number | null;
  one_time_term_unit: CustomCycleUnit | null;
}

interface OverlayRow {
  subscription_id: string;
  member_id: string;
  join_date: string | null;
  expiry_date: string | null;
  status: string | null;
  billing_cycle: string | null;
  custom_days: number | null;
  auto_calc_expiry: number | null;
  reminder_days: number | null;
  wechat: string | null;
  email: string | null;
  amount_cny: number | null;
}

export interface CarMeta {
  account: string | null;
  cardLast4: string | null;
}

function overlayKey(subscriptionId: string, memberId: string): string {
  return `${subscriptionId} ${memberId}`;
}

export async function fetchOverlayMap(env: Env, userId: string): Promise<Map<string, CarpoolMemberMeta>> {
  const overlays = await env.DB.prepare(
    `SELECT subscription_id, member_id, join_date, expiry_date, status, billing_cycle, custom_days, auto_calc_expiry, reminder_days, wechat, email, amount_cny
     FROM carpool_member_meta WHERE user_id = ?`,
  )
    .bind(userId)
    .all<OverlayRow>();
  const map = new Map<string, CarpoolMemberMeta>();
  for (const row of overlays.results ?? []) {
    map.set(overlayKey(row.subscription_id, row.member_id), {
      joinDate: row.join_date ?? null,
      expiryDate: row.expiry_date ?? null,
      status: toMemberStatus(row.status),
      billingCycle: toBillingCycle(row.billing_cycle),
      customDays: row.custom_days ?? null,
      autoCalcExpiry: row.auto_calc_expiry === 1,
      reminderDays: typeof row.reminder_days === "number" ? row.reminder_days : -1,
      wechat: row.wechat ?? null,
      email: row.email ?? null,
      amountCny: row.amount_cny ?? null,
    });
  }
  return map;
}

export async function fetchCarMetaMap(env: Env, userId: string): Promise<Map<string, CarMeta>> {
  const rows = await env.DB.prepare(`SELECT subscription_id, account, card_last4 FROM carpool_subscription_meta WHERE user_id = ?`)
    .bind(userId)
    .all<{ subscription_id: string; account: string | null; card_last4: string | null }>();
  const map = new Map<string, CarMeta>();
  for (const row of rows.results ?? []) {
    map.set(row.subscription_id, { account: row.account ?? null, cardLast4: row.card_last4 ?? null });
  }
  return map;
}

interface MemberReceivable {
  currency: string;
  amount: number;
}

/**
 * 解析单个成员本月的有效应收（币种 + 月均金额），供 buildSubscriptionView 与 computeStats 共用：
 * - 仅 collectible 计入（关闭拼车 / 暂停 / 已过期均不计入）；
 * - 均摊模式统一按订阅币种与月均分摊额计算，不套用历史自定义 amountCny 或成员独立币种；
 * - 自定义模式有 monthlyAmountCny（含 0）优先按人民币实付计算，否则按 member.currency ?? subCurrency 与 member.amount 计算。
 */
function resolveMemberReceivable(
  splitMode: CostSharingSplitMode,
  subscriptionCurrency: string,
  member: Pick<CarpoolMemberView, "collectible" | "amount" | "monthlyAmountCny" | "currency">,
): MemberReceivable | null {
  if (!member.collectible) return null;
  if (splitMode === "equal") {
    return { currency: subscriptionCurrency, amount: member.amount };
  }
  if (member.monthlyAmountCny != null) {
    return { currency: "CNY", amount: member.monthlyAmountCny };
  }
  return { currency: member.currency || subscriptionCurrency, amount: member.amount };
}

export function buildSubscriptionView(
  row: SubscriptionViewRow,
  overlayMap: Map<string, CarpoolMemberMeta>,
  carMetaMap: Map<string, CarMeta>,
  today: string,
): CarpoolSubscriptionView {
  const costSharing = parseCostSharing(row.cost_sharing_json);
  const priceValue = moneyFromUnknown(row.price) ?? 0;
  // 非月付订阅（年付/季付/固定服务期一次性等）按月均折算：拼车展示的是每月成本，而不是整期总价。
  const monthlyPrice = roundMoney(
    toSubscriptionMonthlyAmount(priceValue, {
      billingCycle: row.billing_cycle,
      customDays: row.custom_days,
      customCycleUnit: row.custom_cycle_unit,
      oneTimeTermCount: row.one_time_term_count,
      oneTimeTermUnit: row.one_time_term_unit,
    }),
  );
  let sameCurrencyMemberTotal = 0;
  let hasCrossCurrencyReceivable = false;
  const members: CarpoolMemberView[] = costSharing.members.map((member) => {
    const meta = overlayMap.get(overlayKey(row.id, member.id)) ?? defaultMeta();
    const rawAmount = calculateCostSharingMemberAmount(costSharing, member, monthlyPrice);
    const amount = costSharing.splitMode === "custom"
      ? roundMoney(carpoolAmountToMonthly(rawAmount, meta.billingCycle, meta.customDays))
      : rawAmount;
    // 均摊模式必须按当前订阅金额均分，不能套用历史自定义 amountCny；但 meta.amountCny 原值仍保留供切回自定义时找回。
    const monthlyAmountCny =
      costSharing.splitMode === "custom" && meta.amountCny != null
        ? roundMoney(carpoolAmountToMonthly(meta.amountCny, meta.billingCycle, meta.customDays))
        : null;
    const effectiveExpiry =
      meta.autoCalcExpiry && meta.joinDate ? addCycle(meta.joinDate, meta.billingCycle, meta.customDays) : meta.expiryDate;
    // 关闭拼车或暂停/已过期的车友这个月收不到钱：不计入应收，也不抵扣「你承担」（由你全额承担）。
    const collectible = costSharing.enabled && meta.status === "active" && (!effectiveExpiry || effectiveExpiry >= today);
    const customAmount = member.customAmount === undefined ? undefined : moneyToNumber(member.customAmount);
    const memberView: CarpoolMemberView = {
      ...member,
      ...meta,
      customAmount,
      amount,
      monthlyAmountCny,
      effectiveExpiry,
      collectible,
    };
    const receivable = resolveMemberReceivable(costSharing.splitMode, row.currency, memberView);
    if (receivable && receivable.amount !== 0) {
      if (receivable.currency === row.currency) {
        sameCurrencyMemberTotal += receivable.amount;
      } else {
        hasCrossCurrencyReceivable = true;
      }
    }
    return memberView;
  });
  return {
    id: row.id,
    name: row.name,
    logo: row.logo,
    price: monthlyPrice,
    currency: row.currency,
    status: row.status,
    nextBillingDate: row.next_billing_date,
    updatedAt: row.updated_at,
    account: carMetaMap.get(row.id)?.account ?? null,
    cardLast4: carMetaMap.get(row.id)?.cardLast4 ?? null,
    enabled: costSharing.enabled,
    collectionReminderEnabled: Boolean(costSharing.collectionReminder?.enabled),
    splitMode: costSharing.splitMode,
    members,
    yourShare: hasCrossCurrencyReceivable ? null : Math.max(roundMoney(monthlyPrice - sameCurrencyMemberTotal), 0),
  };
}

/**
 * 计划统计。应收按**币种**分桶返回，由前端用实时汇率折成人民币。
 */
function computeStats(subscriptions: CarpoolSubscriptionView[]): CarpoolPlanStats {
  let activeCars = 0;
  const receivableByCurrency: Record<string, number> = {};
  const add = (currency: string, amount: number) => {
    receivableByCurrency[currency] = roundMoney((receivableByCurrency[currency] ?? 0) + amount);
  };
  for (const sub of subscriptions) {
    if (!sub.enabled) continue;
    if (sub.members.length > 0) activeCars += 1;
    for (const member of sub.members) {
      const receivable = resolveMemberReceivable(sub.splitMode, sub.currency, member);
      if (receivable) add(receivable.currency, receivable.amount);
    }
  }
  return {
    totalCars: subscriptions.length,
    activeCars,
    emptyCars: subscriptions.length - activeCars,
    receivableByCurrency,
  };
}

export const SUBSCRIPTION_COLUMNS =
  "s.id, s.name, s.logo, s.price, s.currency, s.status, s.next_billing_date, s.updated_at, s.cost_sharing_json, s.billing_cycle, s.custom_days, s.custom_cycle_unit, s.one_time_term_count, s.one_time_term_unit";

/** 列出用户所有 `active`（正在续费）订阅，用于把订阅加入计划的选择器与拼车提醒读取。 */
export async function listActiveSubscriptions(env: Env, userId: string): Promise<CarpoolSubscriptionView[]> {
  await ensureCarpoolSchema(env);
  const [subs, overlayMap, carMetaMap, today] = await Promise.all([
    env.DB.prepare(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions s WHERE s.user_id = ? AND s.status = 'active' ORDER BY s.next_billing_date ASC`,
    )
      .bind(userId)
      .all<SubscriptionViewRow>(),
    fetchOverlayMap(env, userId),
    fetchCarMetaMap(env, userId),
    todayForUser(env, userId),
  ]);
  return (subs.results ?? []).map((row) => buildSubscriptionView(row, overlayMap, carMetaMap, today));
}

/**
 * 清理孤儿行：订阅在上游被删除后，拼车这三张表里的行没人删（自定义表没有外键，也不能改上游的删除逻辑）。
 */
export async function purgeOrphanCarpoolRows(env: Env): Promise<void> {
  await ensureCarpoolSchema(env);
  const orphan = (table: string) =>
    env.DB.prepare(
      `DELETE FROM ${table} WHERE NOT EXISTS (
         SELECT 1 FROM subscriptions s WHERE s.id = ${table}.subscription_id AND s.user_id = ${table}.user_id
       )`,
    );
  await env.DB.batch([
    orphan("carpool_member_meta"),
    orphan("carpool_subscription_meta"),
    orphan("carpool_plan_subscription"),
  ]);
}

/** 已被加进某个拼车计划的订阅 id 集合；到期提醒只针对这些车（移出计划的车界面上已经看不到了）。 */
export async function listPlannedSubscriptionIds(env: Env, userId: string): Promise<Set<string>> {
  await ensureCarpoolSchema(env);
  const rows = await env.DB.prepare(`SELECT DISTINCT subscription_id FROM carpool_plan_subscription WHERE user_id = ?`)
    .bind(userId)
    .all<{ subscription_id: string }>();
  return new Set((rows.results ?? []).map((row) => row.subscription_id));
}

/** 列出用户的所有拼车计划及其统计。 */
export async function listCarpoolPlans(env: Env, userId: string): Promise<CarpoolPlanSummary[]> {
  await ensureCarpoolSchema(env);
  const [plans, rows, overlayMap, carMetaMap, today] = await Promise.all([
    env.DB.prepare(`SELECT id, name FROM carpool_plan WHERE user_id = ? ORDER BY created_at ASC`)
      .bind(userId)
      .all<{ id: string; name: string }>(),
    env.DB.prepare(
      `SELECT ps.plan_id AS plan_id, ${SUBSCRIPTION_COLUMNS}
       FROM carpool_plan_subscription ps
       JOIN subscriptions s ON s.id = ps.subscription_id AND s.user_id = ps.user_id
       WHERE ps.user_id = ?`,
    )
      .bind(userId)
      .all<SubscriptionViewRow & { plan_id: string }>(),
    fetchOverlayMap(env, userId),
    fetchCarMetaMap(env, userId),
    todayForUser(env, userId),
  ]);

  const viewsByPlan = new Map<string, CarpoolSubscriptionView[]>();
  for (const row of rows.results ?? []) {
    const list = viewsByPlan.get(row.plan_id) ?? [];
    list.push(buildSubscriptionView(row, overlayMap, carMetaMap, today));
    viewsByPlan.set(row.plan_id, list);
  }

  return (plans.results ?? []).map((plan) => ({
    id: plan.id,
    name: plan.name,
    stats: computeStats(viewsByPlan.get(plan.id) ?? []),
  }));
}

/** 读取一个计划的详情（含订阅视图与统计）；不存在或不属于该用户返回 null。 */
export async function getCarpoolPlanDetail(env: Env, userId: string, planId: string): Promise<CarpoolPlanDetail | null> {
  await ensureCarpoolSchema(env);
  const plan = await env.DB.prepare(`SELECT id, name FROM carpool_plan WHERE user_id = ? AND id = ? LIMIT 1`)
    .bind(userId, planId)
    .first<{ id: string; name: string }>();
  if (!plan) return null;

  const [subs, overlayMap, carMetaMap, today] = await Promise.all([
    env.DB.prepare(
      `SELECT ${SUBSCRIPTION_COLUMNS}
       FROM carpool_plan_subscription ps
       JOIN subscriptions s ON s.id = ps.subscription_id AND s.user_id = ps.user_id
       WHERE ps.user_id = ? AND ps.plan_id = ?
       ORDER BY s.next_billing_date ASC`,
    )
      .bind(userId, planId)
      .all<SubscriptionViewRow>(),
    fetchOverlayMap(env, userId),
    fetchCarMetaMap(env, userId),
    todayForUser(env, userId),
  ]);

  const subscriptions = (subs.results ?? []).map((row) => buildSubscriptionView(row, overlayMap, carMetaMap, today));
  return { id: plan.id, name: plan.name, stats: computeStats(subscriptions), subscriptions };
}

/** 创建拼车计划。 */
export async function createCarpoolPlan(env: Env, userId: string, name: string): Promise<CarpoolPlanSummary> {
  await ensureCarpoolSchema(env);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO carpool_plan (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, userId, name.trim(), now, now)
    .run();
  return { id, name: name.trim(), stats: { totalCars: 0, activeCars: 0, emptyCars: 0, receivableByCurrency: {} } };
}

/** 重命名计划；返回是否命中。 */
export async function renameCarpoolPlan(env: Env, userId: string, planId: string, name: string): Promise<boolean> {
  await ensureCarpoolSchema(env);
  const result = await env.DB.prepare(`UPDATE carpool_plan SET name = ?, updated_at = ? WHERE user_id = ? AND id = ?`)
    .bind(name.trim(), new Date().toISOString(), userId, planId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** 删除计划（连带解除其订阅映射；订阅与 cost-sharing 数据不动）。返回是否命中。 */
export async function deleteCarpoolPlan(env: Env, userId: string, planId: string): Promise<boolean> {
  await ensureCarpoolSchema(env);
  const result = await env.DB.batch([
    env.DB.prepare(`DELETE FROM carpool_plan_subscription WHERE user_id = ? AND plan_id = ?`).bind(userId, planId),
    env.DB.prepare(`DELETE FROM carpool_plan WHERE user_id = ? AND id = ?`).bind(userId, planId),
  ]);
  return (result[1]?.meta?.changes ?? 0) > 0;
}

/** 把一个订阅加入计划；校验计划与订阅都属于该用户。 */
export async function addSubscriptionToPlan(
  env: Env,
  userId: string,
  planId: string,
  subscriptionId: string,
): Promise<{ ok: boolean; reason?: "plan_not_found" | "subscription_not_found" }> {
  await ensureCarpoolSchema(env);
  const [plan, subscription] = await Promise.all([
    env.DB.prepare(`SELECT id FROM carpool_plan WHERE user_id = ? AND id = ? LIMIT 1`).bind(userId, planId).first<{ id: string }>(),
    env.DB.prepare(`SELECT id FROM subscriptions WHERE user_id = ? AND id = ? LIMIT 1`).bind(userId, subscriptionId).first<{ id: string }>(),
  ]);
  if (!plan) return { ok: false, reason: "plan_not_found" };
  if (!subscription) return { ok: false, reason: "subscription_not_found" };
  await env.DB.prepare(
    `INSERT OR IGNORE INTO carpool_plan_subscription (user_id, plan_id, subscription_id, created_at) VALUES (?, ?, ?, ?)`,
  )
    .bind(userId, planId, subscriptionId, new Date().toISOString())
    .run();
  return { ok: true };
}

/** 从计划移除一个订阅（订阅与 cost-sharing 不动）。返回是否命中。 */
export async function removeSubscriptionFromPlan(
  env: Env,
  userId: string,
  planId: string,
  subscriptionId: string,
): Promise<boolean> {
  await ensureCarpoolSchema(env);
  const result = await env.DB.prepare(
    `DELETE FROM carpool_plan_subscription WHERE user_id = ? AND plan_id = ? AND subscription_id = ?`,
  )
    .bind(userId, planId, subscriptionId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}
