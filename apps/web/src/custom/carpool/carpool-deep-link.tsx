/**
 * 拼车页面深链解析与提示辅助模块。
 *
 * 处理来自 AI 中心的 `/carpool?planId=<encoded>&subscriptionId=<encoded>` 跳转：
 * - 校验并解析 URL 参数，剔除 `planId`/`subscriptionId` 时保留其他 query 参数。
 * - 提供非破坏性的状态提示条（定位到目标车可一键打开编辑器；失效或不匹配时可返回计划列表）。
 */
import { Button } from "@/components/ui/button";
import { CarpoolApiError } from "@/custom/carpool/api";

export const CARPOOL_PLAN_ID_PARAM = "planId";
export const CARPOOL_SUBSCRIPTION_ID_PARAM = "subscriptionId";

export type ParsedCarpoolDeepLink =
  | { kind: "none" }
  | { kind: "invalid"; reason: "missing_plan" | "invalid_plan" }
  | {
      kind: "plan";
      planId: string;
      subscriptionId: string | null;
      invalidSubscriptionParam: boolean;
    };

export interface CarpoolDeepLinkRequest {
  token: string;
  planId: string;
  subscriptionId: string | null;
  invalidSubscriptionParam: boolean;
}

function normalizeDeepLinkId(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\?#\s]/.test(trimmed)) return null;
  return trimmed;
}

export function parseCarpoolDeepLink(search: string): ParsedCarpoolDeepLink {
  const params = new URLSearchParams(search);
  const hasPlanParam = params.has(CARPOOL_PLAN_ID_PARAM);
  const hasSubscriptionParam = params.has(CARPOOL_SUBSCRIPTION_ID_PARAM);
  if (!hasPlanParam && !hasSubscriptionParam) return { kind: "none" };
  if (!hasPlanParam) return { kind: "invalid", reason: "missing_plan" };

  const planId = normalizeDeepLinkId(params.get(CARPOOL_PLAN_ID_PARAM));
  if (!planId) return { kind: "invalid", reason: "invalid_plan" };

  if (!hasSubscriptionParam) {
    return { kind: "plan", planId, subscriptionId: null, invalidSubscriptionParam: false };
  }

  const subscriptionId = normalizeDeepLinkId(params.get(CARPOOL_SUBSCRIPTION_ID_PARAM));
  return {
    kind: "plan",
    planId,
    subscriptionId,
    invalidSubscriptionParam: subscriptionId === null,
  };
}

export function stripCarpoolDeepLinkSearch(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(CARPOOL_PLAN_ID_PARAM);
  params.delete(CARPOOL_SUBSCRIPTION_ID_PARAM);
  const next = params.toString();
  return next ? `?${next}` : "";
}

export function isCarpoolPlanNotFoundError(error: unknown): boolean {
  return error instanceof CarpoolApiError && error.status === 404;
}

export function CarpoolDeepLinkNotice({
  variant,
  message,
  actionLabel,
  onAction,
  secondaryLabel,
  onSecondary,
  onDismiss,
}: {
  variant: "info" | "warning";
  message: string;
  actionLabel?: string | undefined;
  onAction?: (() => void) | undefined;
  secondaryLabel?: string | undefined;
  onSecondary?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const toneClass = variant === "warning"
    ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
    : "border-primary/40 bg-primary/5 text-foreground";

  return (
    <div
      role={variant === "warning" ? "alert" : "status"}
      className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-sm ${toneClass}`}
    >
      <span>{message}</span>
      <div className="flex flex-wrap items-center gap-2">
        {actionLabel && onAction ? (
          <Button type="button" size="sm" variant={variant === "warning" ? "outline" : "default"} onClick={onAction}>
            {actionLabel}
          </Button>
        ) : null}
        {secondaryLabel && onSecondary ? (
          <Button type="button" size="sm" variant="outline" onClick={onSecondary}>
            {secondaryLabel}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>
            关闭
          </Button>
        ) : null}
      </div>
    </div>
  );
}
