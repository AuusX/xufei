/**
 * AI 中心本地规则 hints 识别器与敏感卡号/凭据守卫单元测试。
 */
import { describe, expect, it } from "vitest";
import { containsFullCardNumber, containsSensitiveValue, maskFullCardNumbers } from "./contract";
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
