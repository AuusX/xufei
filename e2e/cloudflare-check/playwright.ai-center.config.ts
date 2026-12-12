/// <reference types="node" />
import { defineConfig, devices } from "@playwright/test";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function readOptionalIsolatedBaseURL(): string | undefined {
  const raw = process.env.RENEWLET_E2E_BASE_URL?.trim();
  if (!raw) return undefined;
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `AI 中心本地隔离配置仅允许本地回环 HTTP 站点，已拒绝目标地址：${parsed.origin}。禁止指向生产或远端 Cloudflare 站点。`,
    );
  }
  return parsed.toString().replace(/\/$/, "");
}

const baseURL = readOptionalIsolatedBaseURL();

export default defineConfig({
  testDir: ".",
  testMatch: "**/ai-center.spec.ts",
  outputDir: "../../test-results/cloudflare-ai-center-local",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "../../playwright-report/cloudflare-ai-center-local" }],
  ],
  timeout: 120_000,
  expect: {
    timeout: 10_000,
  },
  use: {
    ...(baseURL ? { baseURL } : {}),
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "ai-center-local-cloudflare",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
  ],
});
