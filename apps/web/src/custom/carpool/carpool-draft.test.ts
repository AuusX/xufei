// 保存前校验与乐观锁版本冻结测试：确保草稿打开时冻结 updatedAt，不静默丢弃成员或覆写并发修改。
import { describe, expect, it } from "vitest";
import {
  applyRenewedMemberToDraft,
  buildMembersPayload,
  newDraftMember,
  parseAmount,
  parseCount,
  toDraft,
  type Draft,
  type DraftMember,
} from "./carpool-draft";
import type { CarpoolSubscription } from "./api";

const identity = (cny: number) => cny;
const VERSION_1 = "2026-08-17T00:00:00.000Z";
const VERSION_2 = "2026-08-17T00:05:00.000Z";

function draftMember(patch: Partial<DraftMember> = {}): DraftMember {
  return {
    key: "k1",
    id: "m1",
    name: "张三",
    amountCny: "50",
    joinDate: "2026-07-05",
    expiryDate: "2026-09-05",
    status: "active",
    billingCycle: "monthly",
    customDays: "",
    autoCalcExpiry: false,
    reminderDays: "7",
    wechat: "zhangsan",
    email: "",
    ...patch,
  };
}

function draft(patch: Partial<Draft> = {}): Draft {
  return {
    expectedUpdatedAt: VERSION_1,
    enabled: true,
    splitMode: "custom",
    account: "",
    cardLast4: "",
    members: [draftMember()],
    ...patch,
  };
}

describe("parseAmount / parseCount", () => {
  it("rejects the inputs that used to be silently mangled", () => {
    expect(parseAmount("-50")).toBeNull();
    expect(parseAmount("1e5")).toBeNull();
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("12.34")).toBe(12.34);
    expect(parseCount("1e5")).toBeNull();
    expect(parseCount("1.5")).toBeNull();
    expect(parseCount("30")).toBe(30);
  });
});

describe("buildMembersPayload", () => {
  it("carries the frozen expectedUpdatedAt version and refuses missing version", () => {
    const okResult = buildMembersPayload(draft({ expectedUpdatedAt: VERSION_1 }), identity);
    expect(okResult.ok).toBe(true);
    if (okResult.ok) expect(okResult.payload.expectedUpdatedAt).toBe(VERSION_1);

    const missing = buildMembersPayload(draft({ expectedUpdatedAt: "   " }), identity);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.message).toContain("版本");
  });

  it("refuses to save a member with a blank name instead of dropping them", () => {
    const result = buildMembersPayload(draft({ members: [draftMember({ name: "  " })] }), identity);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("姓名");
  });

  it("requires an amount for every member in custom split mode (upstream contract)", () => {
    const result = buildMembersPayload(draft({ members: [draftMember({ amountCny: "" })] }), identity);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("付款金额");
  });

  it("keeps amounts when the split mode is equal, so switching modes does not wipe them", () => {
    const result = buildMembersPayload(draft({ splitMode: "equal" }), identity);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.members[0]?.amountCny).toBe(50);
      expect(result.payload.members[0]?.customAmount).toBe(50);
    }
  });

  it("rejects a negative amount instead of silently dropping it", () => {
    const result = buildMembersPayload(draft({ members: [draftMember({ amountCny: "-50" })] }), identity);
    expect(result.ok).toBe(false);
  });

  it("requires the day count when the cycle is 自定义天数", () => {
    const result = buildMembersPayload(draft({ members: [draftMember({ billingCycle: "custom", customDays: "" })] }), identity);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("自定义天数");
  });

  it("treats a blank reminder as 不提醒 and keeps 0 as a real value", () => {
    const blank = buildMembersPayload(draft({ members: [draftMember({ reminderDays: "" })] }), identity);
    expect(blank.ok).toBe(true);
    if (blank.ok) expect(blank.payload.members[0]?.reminderDays).toBeUndefined();

    const zero = buildMembersPayload(draft({ members: [draftMember({ reminderDays: "0" })] }), identity);
    expect(zero.ok).toBe(true);
    if (zero.ok) expect(zero.payload.members[0]?.reminderDays).toBe(0);
  });

  it("keeps members when 启用拼车 is switched off", () => {
    const result = buildMembersPayload(draft({ enabled: false }), identity);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.enabled).toBe(false);
      expect(result.payload.members).toHaveLength(1);
    }
  });

  it("caps the roster at the upstream limit", () => {
    const members = Array.from({ length: 21 }, (_, i) => draftMember({ key: `k${i}`, id: `m${i}` }));
    const result = buildMembersPayload(draft({ members }), identity);
    expect(result.ok).toBe(false);
  });
});

describe("toDraft & applyRenewedMemberToDraft", () => {
  it("freezes subscription updatedAt and shows effective expiry when 自动计算到期 is on", () => {
    const subscription = {
      id: "s1",
      name: "ChatGPT",
      logo: null,
      price: 20,
      currency: "USD",
      status: "active",
      nextBillingDate: "2026-09-01",
      updatedAt: VERSION_1,
      account: null,
      cardLast4: null,
      enabled: true,
      splitMode: "custom",
      yourShare: 10,
      members: [
        {
          id: "m1",
          name: "张三",
          amount: 10,
          joinDate: "2026-07-05",
          expiryDate: "2026-01-01",
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: true,
          effectiveExpiry: "2026-08-05",
          reminderDays: 7,
          wechat: null,
          email: null,
          amountCny: 50,
          monthlyAmountCny: 50,
          collectible: true,
        },
      ],
    } satisfies CarpoolSubscription;

    const built = toDraft(subscription, identity);
    expect(built.expectedUpdatedAt).toBe(VERSION_1);
    expect(built.members[0]?.expiryDate).toBe("2026-08-05");
  });

  it("advances draft version on renew only when the draft still matches the verified request version", () => {
    const current = draft({
      expectedUpdatedAt: VERSION_1,
      members: [
        draftMember({ id: "m1", expiryDate: "2026-08-05", autoCalcExpiry: true, status: "expired" }),
        draftMember({ key: "k2", id: "m2", name: "李四", wechat: "unsaved_wx" }),
      ],
    });

    const synced = applyRenewedMemberToDraft(
      current,
      "m1",
      { newExpiry: "2026-09-05", updatedAt: VERSION_2 },
      VERSION_1,
    );
    expect(synced.expectedUpdatedAt).toBe(VERSION_2);
    expect(synced.members[0]).toMatchObject({ expiryDate: "2026-09-05", autoCalcExpiry: false, status: "active" });
    expect(synced.members[1]?.wechat).toBe("unsaved_wx");

    // 若草稿版本已与请求校验的版本不一致，绝不悄悄替换 expectedUpdatedAt。
    const staleSynced = applyRenewedMemberToDraft(
      { ...current, expectedUpdatedAt: "2026-08-17T00:09:00.000Z" },
      "m1",
      { newExpiry: "2026-09-05", updatedAt: VERSION_2 },
      VERSION_1,
    );
    expect(staleSynced.expectedUpdatedAt).toBe("2026-08-17T00:09:00.000Z");
  });

  it("does not reverse-convert or overwrite 6-decimal EUR customAmount when only editing WeChat, toggling, or renewing", () => {
    const subscription = {
      id: "s_usd_eur",
      name: "ChatGPT Team",
      logo: null,
      price: 30,
      currency: "USD",
      status: "active",
      nextBillingDate: "2026-09-01",
      updatedAt: VERSION_1,
      account: null,
      cardLast4: null,
      enabled: true,
      collectionReminderEnabled: true,
      splitMode: "custom",
      yourShare: 10,
      members: [
        {
          id: "m_with_cny",
          name: "Alice",
          currency: "EUR",
          customAmount: 10.123456,
          amount: 10.12,
          joinDate: "2026-07-05",
          expiryDate: "2026-08-05",
          status: "expired",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: "2026-08-05",
          reminderDays: 5,
          wechat: "old_wx",
          email: null,
          amountCny: 72,
          monthlyAmountCny: 72,
          collectible: false,
        },
        {
          id: "m_family_only",
          name: "Bob",
          currency: "EUR",
          customAmount: 10.123456,
          amount: 10.12,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    } satisfies CarpoolSubscription;

    const toCnyCalls: Array<{ amount: number; currency: string }> = [];
    const builtDraft = toDraft(subscription, (amount, fromCurrency) => {
      toCnyCalls.push({ amount, currency: fromCurrency });
      return fromCurrency === "EUR" ? amount * 7.6 : amount * 7.2;
    });

    // 仅来自家庭共享的 EUR 成员必须按 EUR（而非订阅 USD）折算展示，且不标记为已编辑
    expect(toCnyCalls).toEqual([{ amount: 10.123456, currency: "EUR" }]);
    expect(builtDraft.members[0]?.amountCny).toBe("72");
    expect(builtDraft.members[1]?.amountCny).toBe("76.94");
    expect(builtDraft.collectionReminderEnabled).toBe(true);

    // 仅改微信号、切换开关、弹窗内续费后再保存：不得把 10.123456 反向换汇成 9.47，也不得把 76.94 写为真实 amountCny
    const editedDraft: Draft = {
      ...applyRenewedMemberToDraft(
        builtDraft,
        "m_with_cny",
        { newExpiry: "2026-09-05", updatedAt: VERSION_2 },
        VERSION_1,
      ),
      enabled: false,
    };
    editedDraft.members[0] = { ...editedDraft.members[0]!, wechat: "new_wx" };

    const result = buildMembersPayload(editedDraft, (n) => n / 7.6);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.payload.expectedUpdatedAt).toBe(VERSION_2);
    expect(result.payload.enabled).toBe(false);
    expect(result.payload.members[0]).toMatchObject({ id: "m_with_cny", wechat: "new_wx", expiryDate: "2026-09-05" });
    expect("customAmount" in result.payload.members[0]!).toBe(false);
    expect("amountCny" in result.payload.members[0]!).toBe(false);
    expect("customAmount" in result.payload.members[1]!).toBe(false);
    expect("amountCny" in result.payload.members[1]!).toBe(false);
  });

  it("reverse-converts explicit CNY edits by member.currency ?? sub.currency, allows zeroing and adding, and blocks missing custom amounts", () => {
    const subscription = {
      id: "s_multi_cur",
      name: "Family Plan",
      logo: null,
      price: 30,
      currency: "USD",
      status: "active",
      nextBillingDate: "2026-09-01",
      updatedAt: VERSION_1,
      account: null,
      cardLast4: null,
      enabled: true,
      splitMode: "custom",
      yourShare: 10,
      members: [
        {
          id: "m_eur",
          name: "Alice",
          currency: "EUR",
          customAmount: 10.123456,
          amount: 10.12,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: 72,
          monthlyAmountCny: 72,
          collectible: true,
        },
        {
          id: "m_sub_cur",
          name: "Bob",
          customAmount: 10,
          amount: 10,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: 72,
          monthlyAmountCny: 72,
          collectible: true,
        },
      ],
    } satisfies CarpoolSubscription;

    const ratesToCny: Record<string, number> = { USD: 7.2, EUR: 7.6, CNY: 1 };
    const fromCny = (cny: number, targetCurrency: string) => cny / (ratesToCny[targetCurrency] ?? 1);
    const toCny = (amount: number, fromCurrency: string) => amount * (ratesToCny[fromCurrency] ?? 1);

    const builtDraft = toDraft(subscription, toCny);
    // 显式编辑 EUR 成员人民币为 76 -> 按 EUR 7.6 反算成 10（不是按 USD 7.2 反算成 10.56）
    builtDraft.members[0] = { ...builtDraft.members[0]!, amountCny: "76", amountEdited: true };
    // 显式清零 Bob -> amountCny=0, customAmount=0
    builtDraft.members[1] = { ...builtDraft.members[1]!, amountCny: "0", amountEdited: true };
    // 新增成员（无独立币种）-> 按订阅 USD 7.2 反算成 10
    builtDraft.members.push({ ...newDraftMember(), name: "Charlie", amountCny: "72" });

    const built = buildMembersPayload(builtDraft, fromCny);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.payload.members[0]).toMatchObject({ id: "m_eur", amountCny: 76, customAmount: 10 });
    expect(built.payload.members[1]).toMatchObject({ id: "m_sub_cur", amountCny: 0, customAmount: 0 });
    expect(built.payload.members[2]).toMatchObject({ name: "Charlie", amountCny: 72, customAmount: 10 });

    // 原本在均摊模式下没有保存过 customAmount 的成员，切回自定义未填金额时必须拦截
    const equalSub = {
      ...subscription,
      splitMode: "equal" as const,
      members: [
        {
          id: "m_no_custom",
          name: "Bob",
          amount: 15,
          joinDate: null,
          expiryDate: null,
          status: "active" as const,
          billingCycle: "monthly" as const,
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    } satisfies CarpoolSubscription;
    const switched = { ...toDraft(equalSub, toCny), splitMode: "custom" as const };
    const blocked = buildMembersPayload(switched, fromCny);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.message).toContain("付款金额");
  });

  it("handles missing exchange rates safely: avoids fake CNY display, blocks non-zero edits, preserves untouched members, and allows zero/CNY", () => {
    const subscription = {
      id: "s_missing_rate",
      name: "Unknown Currency Plan",
      logo: null,
      price: 30,
      currency: "XYZ",
      status: "active",
      nextBillingDate: "2026-09-01",
      updatedAt: VERSION_1,
      account: null,
      cardLast4: null,
      enabled: true,
      splitMode: "custom",
      yourShare: null,
      members: [
        {
          id: "m_xyz_null",
          name: "Alice",
          currency: "XYZ",
          customAmount: 10.123456,
          amount: 10.12,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: "alice_old",
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
        {
          id: "m_xyz_cny",
          name: "Bob",
          currency: "XYZ",
          customAmount: 8.654321,
          amount: 8.65,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: 60,
          monthlyAmountCny: 60,
          collectible: true,
        },
        {
          id: "m_cny",
          name: "Charlie",
          currency: "CNY",
          customAmount: 30,
          amount: 30,
          joinDate: null,
          expiryDate: null,
          status: "active",
          billingCycle: "monthly",
          customDays: null,
          autoCalcExpiry: false,
          effectiveExpiry: null,
          reminderDays: -1,
          wechat: null,
          email: null,
          amountCny: null,
          monthlyAmountCny: null,
          collectible: true,
        },
      ],
    } satisfies CarpoolSubscription;

    const toCny = (amount: number, fromCurrency: string) =>
      amount === 0 || fromCurrency === "CNY" ? amount : null;
    const fromCny = (cny: number, targetCurrency: string) =>
      cny === 0 || targetCurrency === "CNY" ? cny : null;

    const builtDraft = toDraft(subscription, toCny);
    // 缺少 XYZ 汇率时，未记录实付的成员必须留空，绝不生成虚假人民币数值
    expect(builtDraft.members[0]?.amountCny).toBe("");
    expect(builtDraft.members[0]?.initialAmountCny).toBe("");
    expect(builtDraft.members[0]?.persistedCustomAmount).toBe(10.123456);
    // 已有实付人民币与 CNY 同币种成员仍正常展示
    expect(builtDraft.members[1]?.amountCny).toBe("60");
    expect(builtDraft.members[2]?.amountCny).toBe("30");

    // 1. 仅改联系人时允许保存，并保留原始精度与实付
    const contactOnlyDraft: Draft = {
      ...builtDraft,
      members: builtDraft.members.map((m, idx) => (idx === 0 ? { ...m, wechat: "alice_new" } : m)),
    };
    const contactResult = buildMembersPayload(contactOnlyDraft, fromCny);
    expect(contactResult.ok).toBe(true);
    if (contactResult.ok) {
      expect(contactResult.payload.members[0]).toMatchObject({ id: "m_xyz_null", wechat: "alice_new" });
      expect("customAmount" in contactResult.payload.members[0]!).toBe(false);
      expect("amountCny" in contactResult.payload.members[0]!).toBe(false);
      expect("customAmount" in contactResult.payload.members[1]!).toBe(false);
      expect("amountCny" in contactResult.payload.members[1]!).toBe(false);
    }

    // 2. 手填非零人民币修改缺汇率外币成员 -> 必须拦截并返回中文提示
    const blockedDraft: Draft = {
      ...builtDraft,
      members: builtDraft.members.map((m, idx) =>
        idx === 0 ? { ...m, amountCny: "80", amountEdited: true } : m,
      ),
    };
    const blockedResult = buildMembersPayload(blockedDraft, fromCny);
    expect(blockedResult.ok).toBe(false);
    if (!blockedResult.ok) {
      expect(blockedResult.message).toContain("Alice");
      expect(blockedResult.message).toContain("XYZ");
      expect(blockedResult.message).toContain("汇率");
    }

    // 3. 缺汇率外币成员改为 0、CNY 同币种成员改为非零值 -> 均不依赖汇率，允许保存
    const zeroAndCnyDraft: Draft = {
      ...builtDraft,
      members: builtDraft.members.map((m, idx) => {
        if (idx === 0) return { ...m, amountCny: "0", amountEdited: true };
        if (idx === 2) return { ...m, amountCny: "45", amountEdited: true };
        return m;
      }),
    };
    const zeroAndCnyResult = buildMembersPayload(zeroAndCnyDraft, () => null);
    expect(zeroAndCnyResult.ok).toBe(true);
    if (zeroAndCnyResult.ok) {
      expect(zeroAndCnyResult.payload.members[0]).toMatchObject({ id: "m_xyz_null", amountCny: 0, customAmount: 0 });
      expect("customAmount" in zeroAndCnyResult.payload.members[1]!).toBe(false);
      expect(zeroAndCnyResult.payload.members[2]).toMatchObject({ id: "m_cny", amountCny: 45, customAmount: 45 });
    }
  });
});
