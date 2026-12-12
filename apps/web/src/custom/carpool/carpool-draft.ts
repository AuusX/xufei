/**
 * 拼车编辑弹窗的草稿模型与保存前校验。
 *
 * 从 carpool-page.tsx 拆出：草稿是「所有输入框的字符串状态」，这里负责把订阅视图转成草稿、把草稿转回
 * 接口负载，并在转换前把不合法的输入拦下来。
 *
 * 草稿打开时冻结 `expectedUpdatedAt` 版本，后台列表刷新不会悄悄替换它；只有用户显式重新加载，或
 * 当前草稿基于同一版本执行单人续费并得到服务端确认后的新版本时，才推进草稿版本。
 */
import type {
  CarpoolBillingCycle,
  CarpoolMember,
  CarpoolMemberStatus,
  CarpoolSplitMode,
  CarpoolSubscription,
  SaveCarpoolMembersInput,
} from "@/custom/carpool/api";

export interface DraftMember {
  key: string;
  id?: string;
  name: string;
  /** 家庭共享侧设置的成员币种（缺失时沿用订阅币种）。 */
  currency?: string;
  amountCny: string;
  /** 打开草稿时输入框的初始文本；未显式编辑时用于判断是否保持服务端原值。 */
  initialAmountCny?: string;
  /** 打开草稿时服务端已保存的家庭共享 customAmount（按 member.currency ?? sub.currency 计价）。 */
  persistedCustomAmount?: number;
  /** 打开草稿时服务端已保存的真实支付人民币 amountCny（null 表示无真实人民币录入，仅折算展示）。 */
  persistedAmountCny?: number | null;
  /** 是否在编辑器里显式修改过付款金额输入框。 */
  amountEdited?: boolean;
  joinDate: string;
  expiryDate: string;
  status: CarpoolMemberStatus;
  billingCycle: CarpoolBillingCycle;
  customDays: string;
  autoCalcExpiry: boolean;
  reminderDays: string;
  wechat: string;
  email: string;
}

export interface Draft {
  /** 打开编辑弹窗时冻结的订阅 updatedAt 版本；提交时原样作为 expectedUpdatedAt 发送。 */
  expectedUpdatedAt: string;
  /** 订阅主币种，供成员未单独设置币种时做汇率反算与预览。 */
  currency?: string;
  /** 订阅当前是否开启了上游家庭收款提醒，用于在关闭拼车时提示副作用。 */
  collectionReminderEnabled?: boolean;
  enabled: boolean;
  splitMode: CarpoolSplitMode;
  account: string;
  cardLast4: string;
  members: DraftMember[];
}

/** 与后端 zod / 上游 costSharingSchema 对齐的输入上限。 */
export const LIMITS = {
  name: 80,
  account: 200,
  cardLast4: 50,
  wechat: 100,
  email: 200,
  members: 20,
  reminderDays: 365,
  customDays: 3660,
} as const;

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** 严格金额解析：只认「12」「12.5」「12.34」，不认负数、科学计数法和空串。 */
export function parseAmount(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** 严格整数解析：只认纯数字，避免 parseInt("1e5") === 1 这类静默截断。 */
export function parseCount(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

export function newDraftMember(): DraftMember {
  return {
    key: `new-${Math.random().toString(36).slice(2)}-${performance.now().toString(36)}`,
    name: "",
    amountCny: "",
    joinDate: "",
    expiryDate: "",
    status: "active",
    billingCycle: "monthly",
    customDays: "",
    autoCalcExpiry: false,
    reminderDays: "",
    wechat: "",
    email: "",
  };
}

/** 成员金额实际计价币种：优先成员自带币种，否则回落到订阅币种。 */
export function resolveMemberCurrency(
  member: Pick<DraftMember, "currency">,
  subscriptionCurrency?: string,
): string {
  return member.currency ?? subscriptionCurrency ?? "";
}

/**
 * 判断该成员在草稿中是否被显式修改了付款金额：
 * - 新建成员或手动构造的草稿（无 initialAmountCny）视为已编辑，保留既有调用兼容；
 * - 从服务端视图生成的草稿只有用户改动了输入框（或显式标记 amountEdited）才触发换汇写回。
 */
export function isMemberAmountEdited(
  member: Pick<DraftMember, "amountCny" | "initialAmountCny" | "amountEdited">,
): boolean {
  if (member.amountEdited === true) return true;
  if (member.initialAmountCny === undefined) return true;
  return member.amountCny.trim() !== member.initialAmountCny;
}

/**
 * 订阅视图 → 草稿（冻结打开时的 updatedAt 版本）。
 * 金额优先展示成员实付人民币原值，没有才按成员币种（member.currency ?? sub.currency）折算回人民币仅作展示；
 * 若对应币种缺少有效汇率，toCny 返回 null，输入框留空而不生成虚假人民币数值；
 * 未显式编辑金额时绝不把自动折算值回写为真实支付额，也不反向换汇覆盖家庭共享的六位精度金额。
 */
export function toDraft(
  subscription: CarpoolSubscription,
  toCny: (amount: number, fromCurrency: string) => number | null,
): Draft {
  return {
    expectedUpdatedAt: subscription.updatedAt,
    currency: subscription.currency,
    collectionReminderEnabled: subscription.collectionReminderEnabled ?? false,
    enabled: subscription.enabled,
    splitMode: subscription.splitMode,
    account: subscription.account ?? "",
    cardLast4: subscription.cardLast4 ?? "",
    members: subscription.members.map((member) => toDraftMember(member, subscription.currency, toCny)),
  };
}

function toDraftMember(
  member: CarpoolMember,
  subscriptionCurrency: string,
  toCny: (amount: number, fromCurrency: string) => number | null,
): DraftMember {
  const memberCurrency = member.currency ?? subscriptionCurrency;
  let cny: number | null = null;
  if (member.amountCny != null) {
    cny = member.amountCny;
  } else if (member.customAmount != null) {
    const converted = toCny(member.customAmount, memberCurrency);
    cny = converted !== null && Number.isFinite(converted) ? round2(converted) : null;
  }
  const amountCnyText = cny != null ? String(cny) : "";
  return {
    key: member.id,
    id: member.id,
    name: member.name,
    ...(member.currency ? { currency: member.currency } : {}),
    amountCny: amountCnyText,
    initialAmountCny: amountCnyText,
    ...(member.customAmount !== undefined ? { persistedCustomAmount: member.customAmount } : {}),
    persistedAmountCny: member.amountCny,
    amountEdited: false,
    joinDate: member.joinDate ?? "",
    // 用生效到期日：开「自动计算到期」时 expiryDate 可能还是切换前的旧值，直接显示会和卡片对不上。
    expiryDate: member.effectiveExpiry ?? member.expiryDate ?? "",
    status: member.status,
    billingCycle: member.billingCycle,
    customDays: member.customDays != null ? String(member.customDays) : "",
    autoCalcExpiry: member.autoCalcExpiry,
    reminderDays: member.reminderDays >= 0 ? String(member.reminderDays) : "",
    wechat: member.wechat ?? "",
    email: member.email ?? "",
  };
}

/**
 * 在弹窗内单人续费成功后同步草稿：更新该成员的到期日/状态，并仅当草稿仍停留在
 * 本次续费请求所校验的版本时推进 `expectedUpdatedAt`，避免覆盖其他未保存改动或吞掉版本切换。
 */
export function applyRenewedMemberToDraft(
  draft: Draft,
  memberId: string,
  result: { newExpiry: string | null; updatedAt: string | null },
  requestExpectedUpdatedAt: string,
): Draft {
  const nextExpectedUpdatedAt =
    result.updatedAt && draft.expectedUpdatedAt === requestExpectedUpdatedAt
      ? result.updatedAt
      : draft.expectedUpdatedAt;
  return {
    ...draft,
    expectedUpdatedAt: nextExpectedUpdatedAt,
    members: draft.members.map((member) =>
      member.id === memberId
        ? {
            ...member,
            expiryDate: result.newExpiry ?? member.expiryDate,
            autoCalcExpiry: false,
            status: "active",
          }
        : member,
    ),
  };
}

export type BuildPayloadResult =
  | { ok: true; payload: SaveCarpoolMembersInput }
  | { ok: false; message: string };

/** 第几位车友（给报错文案用；没填名字时只能靠序号指认）。 */
function memberLabel(member: DraftMember, index: number): string {
  return member.name.trim() ? `「${member.name.trim()}」` : `第 ${index + 1} 位车友`;
}

/**
 * 草稿 → 接口负载，附带保存前校验。
 *
 * - 未显式编辑金额的既有成员：省略 `amountCny` 与 `customAmount`，由后端原样保留家庭共享的六位精度
 *   `customAmount`、成员币种与原始 `amount_cny`（或 `null`）；切到「均摊」再保存也不会把旧自定义金额清掉。
 * - 显式编辑人民币金额（或新增成员）：按 `member.currency ?? draft.currency` 反算 `customAmount`，允许清零。
 */
export function buildMembersPayload(
  draft: Draft,
  cnyToCurrency: (cny: number, targetCurrency: string) => number | null,
): BuildPayloadResult {
  const expectedUpdatedAt = draft.expectedUpdatedAt.trim();
  if (!expectedUpdatedAt) {
    return { ok: false, message: "编辑版本缺失，请刷新最新数据后重试" };
  }
  if (draft.members.length > LIMITS.members) {
    return { ok: false, message: `一辆车最多 ${LIMITS.members} 位车友` };
  }

  const members: SaveCarpoolMembersInput["members"] = [];
  for (const [index, member] of draft.members.entries()) {
    const name = member.name.trim();
    if (!name) return { ok: false, message: `${memberLabel(member, index)}还没填姓名` };
    if (name.length > LIMITS.name) return { ok: false, message: `${memberLabel(member, index)}的姓名超过 ${LIMITS.name} 个字` };

    const amountText = member.amountCny.trim();
    const amountEdited = isMemberAmountEdited(member);
    let amountPatch: { amountCny?: number | null; customAmount?: number } = {};

    if (amountEdited) {
      const amount = amountText ? parseAmount(amountText) : null;
      if (amountText && amount === null) {
        return { ok: false, message: `${memberLabel(member, index)}的付款金额填写有误（只能填 0 或正数，最多两位小数）` };
      }
      // 上游契约：custom 模式下每位成员都必须有金额，漏填会写出让订阅接口整体 500 的数据。
      if (draft.splitMode === "custom" && amount === null) {
        return { ok: false, message: `「自定义金额」模式下，${memberLabel(member, index)}必须填写付款金额` };
      }
      if (amount !== null) {
        const targetCurrency = resolveMemberCurrency(member, draft.currency);
        const converted =
          amount === 0 || targetCurrency === "CNY"
            ? amount
            : cnyToCurrency(amount, targetCurrency);
        if (converted === null || !Number.isFinite(converted) || converted < 0) {
          return {
            ok: false,
            message: targetCurrency
              ? `${memberLabel(member, index)}缺少 CNY/${targetCurrency} 有效汇率，无法将人民币金额换算为 ${targetCurrency}，请待汇率恢复后再修改金额`
              : `${memberLabel(member, index)}缺少有效汇率，无法换算付款金额，请待汇率恢复后再修改金额`,
          };
        }
        amountPatch = {
          amountCny: amount,
          customAmount: round2(converted),
        };
      } else if (member.initialAmountCny !== undefined && member.persistedAmountCny != null) {
        amountPatch = { amountCny: null };
      }
    } else if (draft.splitMode === "custom" && member.persistedCustomAmount === undefined) {
      return { ok: false, message: `「自定义金额」模式下，${memberLabel(member, index)}必须填写付款金额` };
    }

    let customDays: number | null = null;
    if (member.billingCycle === "custom") {
      customDays = parseCount(member.customDays);
      if (customDays === null || customDays < 1 || customDays > LIMITS.customDays) {
        return { ok: false, message: `${memberLabel(member, index)}选了「自定义天数」，请填写 1-${LIMITS.customDays} 之间的天数` };
      }
    }

    let reminderDays: number | null = null;
    if (member.reminderDays.trim()) {
      reminderDays = parseCount(member.reminderDays);
      if (reminderDays === null || reminderDays > LIMITS.reminderDays) {
        return { ok: false, message: `${memberLabel(member, index)}的到期提醒天数应填 0-${LIMITS.reminderDays}，留空表示不提醒` };
      }
    }

    members.push({
      ...(member.id ? { id: member.id } : {}),
      name,
      ...amountPatch,
      ...(member.joinDate ? { joinDate: member.joinDate } : {}),
      ...(member.expiryDate ? { expiryDate: member.expiryDate } : {}),
      status: member.status,
      billingCycle: member.billingCycle,
      ...(customDays !== null ? { customDays } : {}),
      autoCalcExpiry: member.autoCalcExpiry,
      ...(reminderDays !== null ? { reminderDays } : {}),
      ...(member.wechat.trim() ? { wechat: member.wechat.trim().slice(0, LIMITS.wechat) } : {}),
      ...(member.email.trim() ? { email: member.email.trim().slice(0, LIMITS.email) } : {}),
    });
  }

  return {
    ok: true,
    payload: {
      expectedUpdatedAt,
      enabled: draft.enabled,
      splitMode: draft.splitMode,
      ...(draft.account.trim() ? { account: draft.account.trim().slice(0, LIMITS.account) } : {}),
      ...(draft.cardLast4.trim() ? { cardLast4: draft.cardLast4.trim().slice(0, LIMITS.cardLast4) } : {}),
      members,
    },
  };
}
