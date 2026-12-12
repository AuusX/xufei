// 拼车跨币种「你承担」与「月应收合计」折算、舍入、非负截断与缺汇率防护单测。
import { describe, expect, it } from "vitest";
import type { CarpoolMember, CarpoolSubscription } from "@/custom/carpool/api";
import {
  computeReceivableTotalCny,
  computeSubscriptionYourShare,
  tryConvertCurrency,
  type CarpoolCurrencyRates,
} from "./carpool-amounts";

function makeExchange(rates: Record<string, number>): CarpoolCurrencyRates {
  return {
    rates,
    // 刻意与 useExchangeRates().convert 保持一致（缺币种默认 || 1），用于验证外层防 1:1 兜底。
    convert: (amount, from, to) => {
      if (from === to) return amount;
      const fromRate = rates[from] || 1;
      const toRate = rates[to] || 1;
      return (amount / fromRate) * toRate;
    },
  };
}

function makeMember(overrides: Partial<CarpoolMember> = {}): CarpoolMember {
  return {
    id: "m1",
    name: "Alice",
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
    amountCny: null,
    monthlyAmountCny: null,
    collectible: true,
    ...overrides,
  };
}

function makeSub(
  overrides: Partial<Pick<CarpoolSubscription, "price" | "currency" | "enabled" | "splitMode" | "members">> = {},
) {
  return {
    price: 30,
    currency: "USD",
    enabled: true,
    splitMode: "custom" as const,
    members: [makeMember()],
    ...overrides,
  };
}

describe("carpool-amounts cross-currency calculations and missing-rate guards", () => {
  const defaultExchange = makeExchange({
    USD: 1,
    CNY: 7.2,
    EUR: 7.2 / 7.6, // 1 EUR = 7.6 CNY ≈ 1.055555... USD
  });

  it("converts cross-currency member amounts to subscription currency, rounds once, and clamps to non-negative", () => {
    // 30 USD - 10 EUR (= 76/7.2 USD ≈ 10.555556 USD) => 19.444444... -> 19.44 USD（绝不是 20 USD）
    const singleEur = computeSubscriptionYourShare(
      makeSub({
        price: 30,
        currency: "USD",
        members: [makeMember({ currency: "EUR", amount: 10, monthlyAmountCny: null })],
      }),
      defaultExchange,
    );
    expect(singleEur).toEqual({ ok: true, amount: 19.44 });

    // 两位 EUR 成员先在 USD 累计再统一舍入：30 - 2 * (76/7.2) = 8.888888... -> 8.89（而非 30 - 10.56 - 10.56 = 8.88）
    const twoEur = computeSubscriptionYourShare(
      makeSub({
        price: 30,
        currency: "USD",
        members: [
          makeMember({ id: "m1", currency: "EUR", amount: 10, monthlyAmountCny: null }),
          makeMember({ id: "m2", currency: "EUR", amount: 10, monthlyAmountCny: null }),
        ],
      }),
      defaultExchange,
    );
    expect(twoEur).toEqual({ ok: true, amount: 8.89 });

    // 跨币种应收超过订阅月价时，下限截断为 0
    const overCovered = computeSubscriptionYourShare(
      makeSub({
        price: 10,
        currency: "USD",
        members: [makeMember({ currency: "EUR", amount: 20, monthlyAmountCny: null })],
      }),
      defaultExchange,
    );
    expect(overCovered).toEqual({ ok: true, amount: 0 });
  });

  it("prioritizes monthlyAmountCny (including 0) over member currency/amount in custom mode", () => {
    // 自定义有 monthlyAmountCny=72，即使成员币种 EUR 且缺少 EUR 汇率，仍按 72 CNY -> 10 USD 扣除
    const cnyPriority = computeSubscriptionYourShare(
      makeSub({
        price: 30,
        currency: "USD",
        members: [makeMember({ currency: "EUR", amount: 10, monthlyAmountCny: 72 })],
      }),
      makeExchange({ USD: 1, CNY: 7.2 }),
    );
    expect(cnyPriority).toEqual({ ok: true, amount: 20 });

    // monthlyAmountCny=0 时优先按 0 CNY 扣除（不回落扣 10 EUR），且完全不依赖汇率
    const zeroCny = computeSubscriptionYourShare(
      makeSub({
        price: 30,
        currency: "USD",
        members: [makeMember({ currency: "EUR", amount: 10, monthlyAmountCny: 0 })],
      }),
      makeExchange({}),
    );
    expect(zeroCny).toEqual({ ok: true, amount: 30 });

    // CNY 订阅 + 实付人民币：同币种不依赖汇率
    const cnySubPaid = computeSubscriptionYourShare(
      makeSub({
        price: 100,
        currency: "CNY",
        members: [makeMember({ currency: "EUR", amount: 10, monthlyAmountCny: 72 })],
      }),
      makeExchange({}),
    );
    expect(cnySubPaid).toEqual({ ok: true, amount: 28 });
  });

  it("computes disabled, equal-split, non-collectible, and same-currency shares without requiring rates", () => {
    const emptyExchange = makeExchange({});

    expect(
      computeSubscriptionYourShare(
        makeSub({
          enabled: false,
          members: [makeMember({ currency: "EUR", amount: 10, collectible: false })],
        }),
        emptyExchange,
      ),
    ).toEqual({ ok: true, amount: 30 });

    expect(
      computeSubscriptionYourShare(
        makeSub({
          splitMode: "equal",
          members: [
            makeMember({ id: "m1", currency: "EUR", amount: 10, amountCny: 72, monthlyAmountCny: null }),
            makeMember({ id: "m2", currency: "EUR", amount: 10, amountCny: 72, monthlyAmountCny: null }),
          ],
        }),
        emptyExchange,
      ),
    ).toEqual({ ok: true, amount: 10 });

    expect(
      computeSubscriptionYourShare(
        makeSub({
          members: [
            makeMember({ id: "m1", currency: "USD", amount: 12, collectible: true }),
            makeMember({ id: "m2", currency: "EUR", amount: 10, collectible: false }),
          ],
        }),
        emptyExchange,
      ),
    ).toEqual({ ok: true, amount: 18 });
  });

  it("returns missing-rate failure instead of silent 1:1 conversion when rates are absent or invalid", () => {
    // 缺源币种 EUR
    expect(
      computeSubscriptionYourShare(
        makeSub({
          price: 30,
          currency: "USD",
          members: [makeMember({ currency: "EUR", amount: 10 })],
        }),
        makeExchange({ USD: 1, CNY: 7.2 }),
      ),
    ).toEqual({ ok: false, missingCurrencies: ["EUR"] });

    // 缺目标币种（订阅币种）或汇率为 0 / NaN
    expect(
      computeSubscriptionYourShare(
        makeSub({
          price: 30,
          currency: "XBT",
          members: [makeMember({ currency: "USD", amount: 10 })],
        }),
        makeExchange({ USD: 1, XBT: 0 }),
      ),
    ).toEqual({ ok: false, missingCurrencies: ["XBT"] });

    expect(tryConvertCurrency(10, "EUR", "USD", makeExchange({ USD: 1, EUR: Number.NaN }))).toBeNull();

    // 同页月应收合计：缺 EUR 时拒绝按 1:1 展示 ¥10.00，仅 CNY 时无需汇率仍正常计算
    expect(computeReceivableTotalCny({ CNY: 72, EUR: 10 }, makeExchange({ USD: 1, CNY: 7.2 }))).toEqual({
      ok: false,
      missingCurrencies: ["EUR"],
    });
    expect(computeReceivableTotalCny({ EUR: 10 }, makeExchange({ USD: 1, EUR: 0.9 }))).toEqual({
      ok: false,
      missingCurrencies: ["CNY"],
    });
    expect(computeReceivableTotalCny({ CNY: 72, EUR: 0 }, makeExchange({}))).toEqual({
      ok: true,
      amount: 72,
    });
    expect(computeReceivableTotalCny({ CNY: 72, EUR: 10 }, defaultExchange)).toEqual({
      ok: true,
      amount: 148,
    });
  });
});
