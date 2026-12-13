/**
 * AI 中心本地规则 hints 识别器与敏感卡号/凭据守卫单元测试。
 */
import { describe, expect, it } from "vitest";
import {
  containsFullCardNumber,
  containsSensitiveValue,
  maskFullCardNumbers,
  normalizeAiPlanKey,
  sanitizeReadCardLast4,
} from "./contract";
import { extractAiCenterHints } from "./hints";

describe("extractAiCenterHints", () => {
  it("recognizes built-in platforms, plans, emails, card names, and cardLast4 locally", () => {
    expect(
      extractAiCenterHints({
        name: "Claude Max 20x 主力号",
        account: "claude-team@example.com",
        cardLast4: "4242",
        paymentMethod: "招行 Visa 尾号 8848",
        website: "https://claude.ai/settings",
        notes: "2026年到期，常用写代码",
      }),
    ).toEqual({
      email: "claude-team@example.com",
      cardName: "招行 Visa",
      cardLast4: "4242",
      platformId: "claude",
      plan: "Max 20x",
    });

    expect(
      extractAiCenterHints({
        name: "ChatGPT Plus 5人车",
        account: null,
        cardLast4: null,
        paymentMethod: "Chase Sapphire **** 7890",
        website: "https://chatgpt.com",
        notes: "登录邮箱: alice@work.org",
      }),
    ).toEqual({
      email: "alice@work.org",
      cardName: "Chase Sapphire",
      cardLast4: "7890",
      platformId: "chatgpt",
      plan: "Plus",
    });

    expect(
      extractAiCenterHints({
        name: "Google AI Pro",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: "https://gemini.google.com/app",
        notes: "绑定 Wise 虚拟卡 尾号 3344",
      }),
    ).toEqual({
      email: null,
      cardName: "Wise 虚拟卡",
      cardLast4: "3344",
      platformId: "gemini",
      plan: "Pro",
    });

    expect(
      extractAiCenterHints({
        name: "DeepSeek API 充值",
        account: null,
        cardLast4: null,
        paymentMethod: "支付宝",
        website: "https://platform.deepseek.com",
        notes: null,
      }),
    ).toEqual({
      email: null,
      cardName: "支付宝",
      cardLast4: null,
      platformId: "deepseek",
      plan: "API",
    });

    expect(
      extractAiCenterHints({
        name: "OpenCode Zen",
        account: "dev@example.net",
        cardLast4: null,
        paymentMethod: "Bybit Card (5678)",
        website: "https://opencode.ai",
        notes: null,
      }),
    ).toEqual({
      email: "dev@example.net",
      cardName: "Bybit Card",
      cardLast4: "5678",
      platformId: "opencode",
      plan: "Zen",
    });
  });

  it("does not guess platform from email or card name alone", () => {
    expect(
      extractAiCenterHints({
        name: "自用订阅",
        account: "claude_owner@gmail.com",
        cardLast4: "1234",
        paymentMethod: "Apple Card",
        website: null,
        notes: "联系邮箱 gpt.plus@gmail.com，刷招行 Visa 卡",
      }),
    ).toEqual({
      email: "claude_owner@gmail.com",
      cardName: "Apple Card",
      cardLast4: "1234",
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "Google One 2TB",
        account: "user@gmail.com",
        cardLast4: null,
        paymentMethod: "Mastercard 9988",
        website: "https://one.google.com",
        notes: null,
      }),
    ).toEqual({
      email: "user@gmail.com",
      cardName: "Mastercard",
      cardLast4: "9988",
      platformId: null,
      plan: null,
    });
  });

  it("does not treat years, dates, email digits, URL digits, or full card numbers as cardLast4", () => {
    expect(
      extractAiCenterHints({
        name: "Claude Pro 2026",
        account: "alice8848@gmail.com",
        cardLast4: null,
        paymentMethod: "Wise 2026",
        website: "https://claude.ai/billing/2026/9876",
        notes: "2026-08-21 续费，备用邮箱 bob2025@qq.com，2025年购买",
      }),
    ).toEqual({
      email: "alice8848@gmail.com",
      cardName: "Wise",
      cardLast4: null,
      platformId: "claude",
      plan: "Pro",
    });

    expect(
      extractAiCenterHints({
        name: "ChatGPT Team",
        account: null,
        cardLast4: "4111 1111 1111 4242",
        paymentMethod: "Visa 4111-1111-1111-4242",
        website: null,
        notes: "卡号 4111 1111 1111 4242",
      }),
    ).toEqual({
      email: null,
      cardName: "Visa",
      cardLast4: null,
      platformId: "chatgpt",
      plan: "Team",
    });

    // 显式「尾号」标注即使数字像年份也能识别
    expect(
      extractAiCenterHints({
        name: "Claude Pro",
        account: null,
        cardLast4: null,
        paymentMethod: "招行 Visa 尾号 2026",
        website: null,
        notes: null,
      }).cardLast4,
    ).toBe("2026");
  });

  it("extracts card names from subscription name and notes without truncating bank names", () => {
    // 主线程真实本地 Wrangler 复现场景
    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 招商银行信用卡",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: "尾号8821",
      }),
    ).toEqual({
      email: "desk@example.invalid",
      cardName: "招商银行信用卡",
      cardLast4: "8821",
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 招行Visa",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      }),
    ).toEqual({
      email: "desk@example.invalid",
      cardName: "招行Visa",
      cardLast4: null,
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 招行8821",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      }),
    ).toEqual({
      email: "desk@example.invalid",
      cardName: "招行",
      cardLast4: "8821",
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 中信银行信用卡",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      }),
    ).toEqual({
      email: "desk@example.invalid",
      cardName: "中信银行信用卡",
      cardLast4: null,
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 汇丰银行",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: "尾号 6688",
      }),
    ).toEqual({
      email: "desk@example.invalid",
      cardName: "汇丰银行",
      cardLast4: "6688",
      platformId: null,
      plan: null,
    });

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 汇丰银行信用卡",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      }).cardName,
    ).toBe("汇丰银行信用卡");

    expect(
      extractAiCenterHints({
        name: "desk@example.invalid 建设银行全币种信用卡",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      }).cardName,
    ).toBe("建设银行全币种信用卡");
  });

  it("does not let built-in enums or custom payment method IDs override real card names in name or notes", () => {
    for (const paymentMethod of ["credit_card", "credit-card", "CREDIT_CARD", "debit_card", "apple_pay", "pm_custom_8821", "pm-5678"]) {
      expect(
        extractAiCenterHints({
          name: "desk@example.invalid 招商银行信用卡",
          account: null,
          cardLast4: null,
          paymentMethod,
          website: null,
          notes: "尾号8821",
        }),
        paymentMethod,
      ).toEqual({
        email: "desk@example.invalid",
        cardName: "招商银行信用卡",
        cardLast4: "8821",
        platformId: null,
        plan: null,
      });

      expect(
        extractAiCenterHints({
          name: "Claude Pro",
          account: null,
          cardLast4: null,
          paymentMethod,
          website: null,
          notes: "刷中信银行信用卡 尾号 9900",
        }),
        `notes fallback for ${paymentMethod}`,
      ).toEqual({
        email: null,
        cardName: "中信银行信用卡",
        cardLast4: "9900",
        platformId: "claude",
        plan: "Pro",
      });
    }

    // 没有真实卡名时，不把 credit_card / pm_* 当作卡名，也不把 pm_8821 中的数字误认成卡尾号
    for (const paymentMethod of ["credit_card", "credit-card", "pm_8821", "pm-5678", "550e8400-e29b-41d4-a716-446655440000"]) {
      expect(
        extractAiCenterHints({
          name: "desk@example.invalid",
          account: null,
          cardLast4: null,
          paymentMethod,
          website: null,
          notes: null,
        }),
        `email-only with ${paymentMethod}`,
      ).toEqual({
        email: "desk@example.invalid",
        cardName: null,
        cardLast4: null,
        platformId: null,
        plan: null,
      });
    }

    // 仅含邮箱（即便邮箱包含平台词）绝不推断平台
    expect(
      extractAiCenterHints({
        name: "claude.pro@example.invalid",
        account: null,
        cardLast4: null,
        paymentMethod: "credit_card",
        website: null,
        notes: "chatgpt@gemini.example.invalid",
      }),
    ).toEqual({
      email: "chatgpt@gemini.example.invalid",
      cardName: null,
      cardLast4: null,
      platformId: null,
      plan: null,
    });
  });

  it("handles long notes without @ or adversarial near-email text in linear time", () => {
    const longNoAt = `${"a".repeat(80_000)} 汇丰银行 尾号 4321`;
    const start1 = performance.now();
    const res1 = extractAiCenterHints({
      name: "自用记录",
      account: null,
      cardLast4: null,
      paymentMethod: "credit_card",
      website: null,
      notes: longNoAt,
    });
    const elapsed1 = performance.now() - start1;
    expect(res1).toEqual({
      email: null,
      cardName: "汇丰银行",
      cardLast4: "4321",
      platformId: null,
      plan: null,
    });
    expect(elapsed1).toBeLessThan(200);

    const adversarialAt = `${"a".repeat(50_000)}@not-a-valid-domain ${"b.".repeat(5_000)} 招行Visa`;
    const start2 = performance.now();
    const res2 = extractAiCenterHints({
      name: "自用记录",
      account: null,
      cardLast4: null,
      paymentMethod: null,
      website: null,
      notes: adversarialAt,
    });
    const elapsed2 = performance.now() - start2;
    expect(res2.email).toBeNull();
    expect(res2.cardName).toBe("招行Visa");
    expect(elapsed2).toBeLessThan(200);
  });

  it("prioritizes granular plan tiers over coarse Pro/Ultra/Plus and avoids random numbers as tiers", () => {
    const planCases: Array<[label: string, input: Partial<Parameters<typeof extractAiCenterHints>[0]> & { name: string }, expectedPlatform: string | null, expectedPlan: string | null]> = [
      // Gemini Ultra 20x / 5x（大小写 / 空格 / × / 全角）
      ["Gemini Ultra 20x", { name: "Gemini Ultra 20x" }, "gemini", "Ultra 20x"],
      ["Gemini Ultra 5x", { name: "Gemini Ultra 5x" }, "gemini", "Ultra 5x"],
      ["Google AI Ultra 20×", { name: "Google AI Ultra 20×" }, "gemini", "Ultra 20x"],
      ["GEMINI ULTRA 20 X", { name: "GEMINI ULTRA 20 X" }, "gemini", "Ultra 20x"],
      ["gemini ultra20×", { name: "gemini ultra20×" }, "gemini", "Ultra 20x"],
      ["Google AI Ultra 5 ×", { name: "Google AI Ultra 5 ×" }, "gemini", "Ultra 5x"],
      ["Gemini Ultra ２０ｘ fullwidth", { name: "Gemini Ultra ２０ｘ" }, "gemini", "Ultra 20x"],
      ["Gemini Ultra coarse fallback", { name: "Google AI Ultra" }, "gemini", "Ultra"],

      // ChatGPT Pro 100 / 200 / 500 及 Pro 5x / 20x
      ["ChatGPT Pro 100", { name: "ChatGPT Pro 100" }, "chatgpt", "Pro 100"],
      ["ChatGPT Pro 200", { name: "ChatGPT Pro 200 主力" }, "chatgpt", "Pro 200"],
      ["ChatGPT Pro 500", { name: "ChatGPT Pro 500" }, "chatgpt", "Pro 500"],
      ["ChatGPT Pro $200", { name: "ChatGPT Pro $200 月付" }, "chatgpt", "Pro 200"],
      ["GPT Pro 500", { name: "GPT Pro 500 USD" }, "chatgpt", "Pro 500"],
      ["OpenAI Pro 100", { name: "OpenAI Pro 100 5人车" }, "chatgpt", "Pro 100"],
      ["ChatGPT Pro 5x", { name: "ChatGPT Pro 5x" }, "chatgpt", "Pro 5x"],
      ["ChatGPT Pro 20x", { name: "ChatGPT Pro 20x" }, "chatgpt", "Pro 20x"],
      ["ChatGPT Pro 20×", { name: "ChatGPT Pro 20×" }, "chatgpt", "Pro 20x"],
      ["ChatGPT Pro 5 ×", { name: "ChatGPT Pro 5 ×" }, "chatgpt", "Pro 5x"],
      ["ChatGPT Pro coarse fallback", { name: "ChatGPT Pro" }, "chatgpt", "Pro"],
      ["ChatGPT Go", { name: "ChatGPT Go" }, "chatgpt", "Go"],

      // OpenCode Go / Go Plus（优先于粗略 Plus，且不影响 Zen / Black）
      ["OpenCode Go Plus", { name: "OpenCode Go Plus" }, "opencode", "Go Plus"],
      ["OpenCode go-plus", { name: "OpenCode go-plus" }, "opencode", "Go Plus"],
      ["OpenCode Go+", { name: "OpenCode Go+" }, "opencode", "Go Plus"],
      ["OpenCode Go", { name: "OpenCode Go" }, "opencode", "Go"],
      ["OpenCode Go via website", { name: "Go 月付", website: "https://opencode.ai" }, "opencode", "Go"],
      ["OpenCode Zen unchanged", { name: "OpenCode Zen" }, "opencode", "Zen"],
      ["OpenCode Black unchanged", { name: "OpenCode Black" }, "opencode", "Black"],

      // Claude Max 5x / 20x 保持正常（含 × / 空格）
      ["Claude Max 5x", { name: "Claude Max 5x" }, "claude", "Max 5x"],
      ["Claude Max 20x", { name: "Claude Max 20x" }, "claude", "Max 20x"],
      ["Claude Max 20×", { name: "Claude Max 20×" }, "claude", "Max 20x"],
      ["Claude Max 5 ×", { name: "Claude Max 5 ×" }, "claude", "Max 5x"],

      // 避免把随机数字、年份、非美元金额或人数当成档位
      ["ChatGPT Pro 2026 year", { name: "ChatGPT Pro 2026" }, "chatgpt", "Pro"],
      ["ChatGPT Pro random 300", { name: "ChatGPT Pro 300" }, "chatgpt", "Pro"],
      ["ChatGPT Pro random 42", { name: "ChatGPT Pro 42" }, "chatgpt", "Pro"],
      ["ChatGPT Pro random 1000", { name: "ChatGPT Pro 1000" }, "chatgpt", "Pro"],
      ["ChatGPT Pro random 15x", { name: "ChatGPT Pro 15x" }, "chatgpt", "Pro"],
      ["ChatGPT Pro 200元", { name: "ChatGPT Pro 200元" }, "chatgpt", "Pro"],
      ["ChatGPT Pro 100 RMB", { name: "ChatGPT Pro 100 RMB" }, "chatgpt", "Pro"],
      ["ChatGPT Pro 200人车", { name: "ChatGPT Pro 200人车" }, "chatgpt", "Pro"],
      ["ChatGPT Pro #200", { name: "ChatGPT Pro #200" }, "chatgpt", "Pro"],
      ["ChatGPT Pro 200.5", { name: "ChatGPT Pro 200.5" }, "chatgpt", "Pro"],
      ["Claude Pro 200 non-chatgpt", { name: "Claude Pro 200" }, "claude", "Pro"],
      ["Gemini Ultra 2026 year", { name: "Gemini Ultra 2026" }, "gemini", "Ultra"],
      ["Gemini Ultra random 10x", { name: "Gemini Ultra 10x" }, "gemini", "Ultra"],
      ["Gemini Ultra random 200", { name: "Gemini Ultra 200" }, "gemini", "Ultra"],
      ["Claude Max random 10x", { name: "Claude Max 10x" }, "claude", "Max"],
      ["Claude Max 2026 year", { name: "Claude Max 2026" }, "claude", "Max"],
    ];

    for (const [label, partial, expectedPlatform, expectedPlan] of planCases) {
      const hints = extractAiCenterHints({
        name: partial.name,
        account: partial.account ?? null,
        cardLast4: partial.cardLast4 ?? null,
        paymentMethod: partial.paymentMethod ?? null,
        website: partial.website ?? null,
        notes: partial.notes ?? null,
      });
      expect(hints.platformId, `${label} platformId`).toBe(expectedPlatform);
      expect(hints.plan, `${label} plan`).toBe(expectedPlan);
    }
  });

  it("handles long consecutive whitespace and common hyphenated plan labels", () => {
    const longSpaces = " ".repeat(60_000);
    const mixedWhitespace = " \t\u3000\n".repeat(15_000);

    // 长连续空白下无二义回溯，未命中细粒度后缀时正确回落到粗粒度套餐
    expect(
      extractAiCenterHints({
        name: "ChatGPT 账号",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: "https://chatgpt.com",
        notes: `pro${longSpaces}fallback`,
      }),
    ).toEqual({
      email: null,
      cardName: null,
      cardLast4: null,
      platformId: "chatgpt",
      plan: "Pro",
    });

    expect(
      extractAiCenterHints({
        name: "Claude 账号",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: "https://claude.ai",
        notes: `max${mixedWhitespace}20x`,
      }).plan,
    ).toBe("Max 20x");

    expect(
      extractAiCenterHints({
        name: "OpenCode 账号",
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: "https://opencode.ai",
        notes: `go${longSpaces}fallback`,
      }).plan,
    ).toBe("Go");

    const hyphenatedCases: Array<[label: string, name: string, expectedPlatform: string, expectedPlan: string]> = [
      ["Claude Max-20x", "Claude Max-20x", "claude", "Max 20x"],
      ["Claude Max - 5x", "Claude Max - 5x", "claude", "Max 5x"],
      ["Claude Max–20x en-dash", "Claude Max–20x", "claude", "Max 20x"],
      ["Gemini Ultra-20x", "Gemini Ultra-20x", "gemini", "Ultra 20x"],
      ["Google AI Ultra - 5×", "Google AI Ultra - 5×", "gemini", "Ultra 5x"],
      ["Gemini Ultra—20x em-dash", "Gemini Ultra—20x", "gemini", "Ultra 20x"],
      ["ChatGPT Pro-200", "ChatGPT Pro-200", "chatgpt", "Pro 200"],
      ["ChatGPT Pro - $200", "ChatGPT Pro - $200", "chatgpt", "Pro 200"],
      ["ChatGPT Pro-100", "ChatGPT Pro-100", "chatgpt", "Pro 100"],
      ["ChatGPT Pro-$500", "ChatGPT Pro-$500", "chatgpt", "Pro 500"],
      ["ChatGPT Pro-5x", "ChatGPT Pro-5x", "chatgpt", "Pro 5x"],
      ["ChatGPT Pro - 20x", "ChatGPT Pro - 20x", "chatgpt", "Pro 20x"],
      ["OpenCode Go-Plus", "OpenCode Go-Plus", "opencode", "Go Plus"],
      ["OpenCode Go - Plus", "OpenCode Go - Plus", "opencode", "Go Plus"],
      ["OpenCode Go–Plus en-dash", "OpenCode Go–Plus", "opencode", "Go Plus"],
      ["OpenCode Go +", "OpenCode Go +", "opencode", "Go Plus"],
      ["ChatGPT Pro-200元 guard", "ChatGPT Pro-200元", "chatgpt", "Pro"],
      ["ChatGPT Pro 200-500 guard", "ChatGPT Pro 200-500", "chatgpt", "Pro"],
    ];

    for (const [label, name, expectedPlatform, expectedPlan] of hyphenatedCases) {
      const hints = extractAiCenterHints({
        name,
        account: null,
        cardLast4: null,
        paymentMethod: null,
        website: null,
        notes: null,
      });
      expect(hints.platformId, `${label} platformId`).toBe(expectedPlatform);
      expect(hints.plan, `${label} plan`).toBe(expectedPlan);
    }
  });
});

describe("normalizeAiPlanKey", () => {
  it("normalizes NFKC width, collapses unicode whitespace, trims, and lowercases consistently", () => {
    expect(normalizeAiPlanKey("  Max   20x  ")).toBe("max 20x");
    expect(normalizeAiPlanKey("Ｍａｘ\u3000２０Ｘ")).toBe("max 20x");
    expect(normalizeAiPlanKey("Pro 200")).toBe("pro 200");
    expect(normalizeAiPlanKey("Go   Plus")).toBe("go plus");
    expect(normalizeAiPlanKey("Ultra 20×")).toBe("ultra 20×");
  });
});

describe("sanitizeReadCardLast4", () => {
  it("accepts only canonical 4-digit strings and rejects dirty values", () => {
    expect(sanitizeReadCardLast4("0042")).toBe("0042");
    expect(sanitizeReadCardLast4(" 8821 ")).toBe("8821");
    expect(sanitizeReadCardLast4(null)).toBeNull();
    expect(sanitizeReadCardLast4("")).toBeNull();
    expect(sanitizeReadCardLast4("123")).toBeNull();
    expect(sanitizeReadCardLast4("12345")).toBeNull();
    expect(sanitizeReadCardLast4("尾号 8821")).toBeNull();
    expect(sanitizeReadCardLast4("**** 8821")).toBeNull();
    expect(sanitizeReadCardLast4("abcd")).toBeNull();
    expect(sanitizeReadCardLast4("4111 1111 1111 4242")).toBeNull();
  });
});

describe("sensitive value and full card number guards", () => {
  it("detects full card numbers and credentials while allowing normal metadata", () => {
    expect(containsFullCardNumber("4111 1111 1111 1111")).toBe(true);
    expect(containsFullCardNumber("4111-1111-1111-1111")).toBe(true);
    expect(containsFullCardNumber("1234-5678-9012-3456")).toBe(true);
    expect(containsFullCardNumber("378282246310005")).toBe(true);
    expect(containsFullCardNumber("招行 Visa 8848")).toBe(false);
    expect(containsFullCardNumber("13800138000@163.com")).toBe(false);
    expect(containsFullCardNumber("550e8400-e29b-41d4-a716-446655440000")).toBe(false);

    expect(containsSensitiveValue("sk-proj-1234567890abcdef1234567890")).toBe(true);
    expect(containsSensitiveValue("AIzaSyDummyKey1234567890abcdefg")).toBe(true);
    expect(containsSensitiveValue("password: mySecret123")).toBe(true);
    expect(containsSensitiveValue("密码：abc12345")).toBe(true);
    expect(containsSensitiveValue("CVV 842")).toBe(true);

    // 正常的登录方式描述必须放行
    expect(containsSensitiveValue("Email + Password")).toBe(false);
    expect(containsSensitiveValue("邮箱密码")).toBe(false);
    expect(containsSensitiveValue("Google OAuth")).toBe(false);
    expect(containsSensitiveValue("1Password")).toBe(false);
    expect(containsSensitiveValue("主力 Claude Max 20x")).toBe(false);

    expect(maskFullCardNumbers("Visa 4111 1111 1111 4242")).toBe("Visa ••••4242");
    expect(maskFullCardNumbers("招行 Visa 4242")).toBe("招行 Visa 4242");
  });
});
