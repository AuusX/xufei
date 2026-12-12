/**
 * AI 中心 API 路由（`/api/custom/ai-center/state`）。
 *
 * 架构位置：通过 `registerAiCenterRoutes(app)` 挂到上游 Hono `app`（见 `apps/worker/src/index.ts` 与
 * `patches/0002-mount-carpool-routes.patch`）。复用上游全局 locale middleware、CSRF 同源检查、
 * 维护模式短路、`requireAuth` 鉴权、`http.ts` 响应助手与 `onError` 错误信封。
 */
import type { Hono } from "hono";
import { requireAuth } from "../../auth";
import { errorResponse, methodNotAllowed, readJson, requestLocale, successJson, type AppLocale } from "../../http";
import type { Env } from "../../types";
import { putAiCenterStateSchema } from "./contract";
import { getAiCenterState, saveAiCenterState } from "./store";

type AppBindings = { Bindings: Env; Variables: { locale: AppLocale } };

const AI_CENTER_STATE_PATH = "/api/custom/ai-center/state";
const CONFLICT_MESSAGE = "AI 中心配置已在其他页面更新，请先刷新最新数据后再保存";
const SUBSCRIPTION_NOT_FOUND_MESSAGE = "部分关联的订阅不存在或无权访问";

/** 将 AI 中心路由注册到上游 Hono app。 */
export function registerAiCenterRoutes(app: Hono<AppBindings>): void {
  app.get(AI_CENTER_STATE_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, c.env);
    return successJson(await getAiCenterState(c.env, auth.user.id));
  });

  app.put(AI_CENTER_STATE_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, c.env);
    const body = await readJson(c.req.raw, putAiCenterStateSchema, requestLocale(c.req.raw));
    const result = await saveAiCenterState(c.env, auth.user.id, body);
    if (!result.ok) {
      if (result.reason === "conflict") {
        return errorResponse(409, CONFLICT_MESSAGE, "AI_CENTER_CONFLICT", {
          currentRevision: result.currentRevision,
        });
      }
      return errorResponse(404, SUBSCRIPTION_NOT_FOUND_MESSAGE, "NOT_FOUND");
    }
    return successJson({ revision: result.revision });
  });

  app.all(AI_CENTER_STATE_PATH, (c) => methodNotAllowed(c.get("locale") ?? requestLocale(c.req.raw)));
}
