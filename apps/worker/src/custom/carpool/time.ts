/**
 * 拼车的「今天 / 现在几点 / 下一次本地 09:00 窗口」一律按**用户设置的时区**计算，而不是 UTC。
 *
 * 卡片上的到期徽标是浏览器本地时间算的，续费和提醒却跑在 Worker 上；如果服务端用 UTC，UTC+8 的用户
 * 在凌晨 0–8 点操作就会差一天——续费可能续到「今天」（等于没续），提醒文案也会说错天数。
 * 时区取自上游 `getSettings().timezone`（与自动续订、云备份、通知调度同一个设置）。
 *
 * 本地墙钟转 UTC instant 复用 `@renewlet/shared/schedule-time`（与上游共享 DST 处理契约），
 * 其余 date-only / 小时读取保持自包含，避免依赖 Worker 内部会搬家的工具路径。
 */
import { scheduleInstantUtc } from "@renewlet/shared/schedule-time";
import { getSettings } from "../../db";
import type { Env } from "../../types";

/** 无效时区退回 UTC，避免脏设置让 Intl / Temporal 抛错。 */
export function safeTimeZone(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
    return timezone;
  } catch {
    return "UTC";
  }
}

/** 读用户时区；设置读不到时退回 UTC（与上游 fallback 行为一致）。 */
export async function userTimezone(env: Env, userId: string): Promise<string> {
  try {
    const settings = await getSettings(env, userId);
    return safeTimeZone(settings.timezone || "UTC");
  } catch {
    return "UTC";
  }
}

/** 指定时区下的 date-only（YYYY-MM-DD）。 */
export function dateOnlyInZone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTimeZone(timezone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/** 用户时区下的今天（YYYY-MM-DD）。 */
export async function todayForUser(env: Env, userId: string, now: Date = new Date()): Promise<string> {
  return dateOnlyInZone(now, await userTimezone(env, userId));
}

/** 指定时区下的当前小时（0-23）；用于把提醒推送控制在用户本地 09:00–09:59 窗口内。 */
export function hourInZone(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTimeZone(timezone),
    hour: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).formatToParts(now);
  const parsed = Number.parseInt(parts.find((part) => part.type === "hour")?.value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 对 YYYY-MM-DD 增减天数（纯日历日期算术，不受本地时区影响）。 */
export function addDateOnlyDays(dateOnly: string, days: number): string {
  const base = Date.parse(`${dateOnly}T00:00:00.000Z`);
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

function localHourStartIso(localDate: string, targetHour: number, timezone: string): string {
  const timeText = `${String(targetHour).padStart(2, "0")}:00`;
  return new Date(Date.parse(scheduleInstantUtc(localDate, timeText, timezone))).toISOString();
}

/**
 * 计算严格晚于 `now` 的下一次用户本地整点（如 09:00）的规范 UTC ISO 字符串（统一 24 位毫秒格式）。
 * - 当前在 09:00 之前：返回今天本地 09:00。
 * - 当前已在 09:00 或之后：返回明天本地 09:00。
 */
export function nextLocalHourStartUtc(now: Date, timezone: string, targetHour: number): string {
  const tz = safeTimeZone(timezone);
  const today = dateOnlyInZone(now, tz);
  const todayStart = localHourStartIso(today, targetHour, tz);
  if (Date.parse(todayStart) > now.getTime()) return todayStart;
  return localHourStartIso(addDateOnlyDays(today, 1), targetHour, tz);
}

/**
 * 计算当前所在用户本地整点窗口的结束时刻（如 09:00–09:59 窗口对应当天本地 10:00 的 UTC ISO 字符串）。
 */
export function currentLocalHourEndUtc(now: Date, timezone: string, targetHour: number): string {
  const tz = safeTimeZone(timezone);
  const today = dateOnlyInZone(now, tz);
  if (targetHour >= 23) return localHourStartIso(addDateOnlyDays(today, 1), 0, tz);
  return localHourStartIso(today, targetHour + 1, tz);
}
