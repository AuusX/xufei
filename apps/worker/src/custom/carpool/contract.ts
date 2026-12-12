/**
 * 上游 cost_sharing_json 契约守卫。
 *
 * `cost_sharing_json` 是与上游「家庭共享」共用的字段，上游每次出站都会用 `costSharingSchema` 重新
 * 校验（`db.ts` 的 `toApiSubscription`），写入订阅时还会校验收款提醒与订阅日期边界。
 * 拼车写库前先在这里过一遍同一套规则，把问题变成能看懂的 400，避免写出上游拒绝或 500 的形状。
 */
import {
  costSharingCollectionAnchorsAreSatisfied,
  type CostSharing,
} from "@renewlet/shared/cost-sharing";
import { moneyToNumber } from "@renewlet/shared/money";
import type { BillingCycle, CustomCycleUnit } from "@renewlet/shared/runtime";
import {
  costSharingCollectionReminderMatchesBillingCycle,
  costSharingMemberJoinedDateRangeIsValid,
  costSharingSchema,
} from "@renewlet/shared/schemas/subscriptions";

export interface CostSharingSubscriptionContext {
  billingCycle: BillingCycle;
  startDate: string | null;
  nextBillingDate: string;
  oneTimeTermCount?: number | null | undefined;
  oneTimeTermUnit?: CustomCycleUnit | null | undefined;
}

/** 上游校验里出现的问题翻译成给用户看的中文提示。 */
const MESSAGES: Array<[test: RegExp, message: string]> = [
  [/custom cost sharing amounts/i, "自定义金额模式下，每位车友都必须填写付款金额"],
  [/cost sharing members/i, "车友 ID 重复，请重新保存"],
  [/cost sharing collection reminder/i, "家庭共享收款提醒配置不符合订阅端要求"],
];

/**
 * 返回 null 表示可以安全写入；否则返回中文原因。
 *
 * 只在成员数组非空时调用——成员为空时写的是上游约定的空对象 `{}`，不走 schema。
 */
export function costSharingContractError(
  costSharing: CostSharing,
  subscription?: CostSharingSubscriptionContext,
): string | null {
  const result = costSharingSchema.safeParse(costSharing);
  if (!result.success) {
    const issue = result.error.issues[0];
    const raw = issue?.message ?? "数据不符合要求";
    for (const [test, message] of MESSAGES) {
      if (test.test(raw)) return message;
    }
    // 长度/数量类的 zod 原文对用户没意义，按字段给出人话。
    const path = issue?.path.join(".") ?? "";
    if (path.startsWith("members")) {
      if (costSharing.members.length > 20) return "一辆车最多 20 位车友";
      if (costSharing.members.some((member) => member.name.length > 80)) return "车友姓名最长 80 个字";
      if (costSharing.members.some((member) => moneyToNumber(member.customAmount) > 1_000_000_000)) return "付款金额过大";
    }
    return `拼车数据不符合订阅端要求（${raw}）`;
  }

  if (subscription && result.data.enabled) {
    if (!costSharingCollectionReminderMatchesBillingCycle({
      billingCycle: subscription.billingCycle,
      oneTimeTermCount: subscription.oneTimeTermCount,
      costSharing: result.data,
    })) {
      return "一次性买断订阅不支持开启家庭共享收款提醒";
    }
    if (!costSharingCollectionAnchorsAreSatisfied(result.data, subscription.startDate)) {
      return "该订阅已开启家庭共享收款提醒但缺少订阅开始日期，请先在订阅页补齐开始日期或调整收款提醒";
    }
    if (!costSharingMemberJoinedDateRangeIsValid({
      billingCycle: subscription.billingCycle,
      startDate: subscription.startDate,
      nextBillingDate: subscription.nextBillingDate,
      oneTimeTermCount: subscription.oneTimeTermCount,
      oneTimeTermUnit: subscription.oneTimeTermUnit,
      costSharing: result.data,
    })) {
      return "家庭共享成员的上车日期超出订阅有效日期范围，请先在订阅页调整成员日期";
    }
  }

  return null;
}
