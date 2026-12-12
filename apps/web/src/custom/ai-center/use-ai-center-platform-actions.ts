/**
 * AI 中心平台管理写操作封装（新增、改名、置顶、排序、删除空平台）。
 */
import { toast } from "@/components/ui/sonner";
import type { AiLink, AiPlatform, SaveAiCenterStateInput } from "./api";
import {
  addPlatformItem,
  deleteEmptyPlatformItem,
  movePlatformItem,
  renamePlatformItem,
  togglePinPlatformItem,
  type AiCenterViewId,
} from "./ai-center-model";

export type CommitAiCenterStateFn = (
  input: SaveAiCenterStateInput,
  options: { successMessage: string; onConflict: (message: string) => void },
) => Promise<{ ok: true; revision: number } | { ok: false }>;

export interface PlatformActionContext {
  revision: number | undefined;
  platforms: AiPlatform[];
  links: AiLink[];
  activeView: AiCenterViewId;
  commitState: CommitAiCenterStateFn;
  onConflict: (message: string) => void;
  onResetToAll: () => void;
}

export async function runAddPlatform(ctx: PlatformActionContext, name: string): Promise<boolean> {
  if (ctx.revision === undefined) return false;
  const result = addPlatformItem(ctx.platforms, name);
  if (!result.ok) {
    toast.error("新增平台失败", { description: result.message });
    return false;
  }
  const res = await ctx.commitState(
    { revision: ctx.revision, platforms: result.platforms, links: ctx.links },
    { successMessage: `已新增平台「${result.created.name}」`, onConflict: ctx.onConflict },
  );
  return res.ok;
}

export async function runRenamePlatform(
  ctx: PlatformActionContext,
  platformId: string,
  name: string,
): Promise<boolean> {
  if (ctx.revision === undefined) return false;
  const result = renamePlatformItem(ctx.platforms, platformId, name);
  if (!result.ok) {
    toast.error("改名失败", { description: result.message });
    return false;
  }
  const res = await ctx.commitState(
    { revision: ctx.revision, platforms: result.platforms, links: ctx.links },
    { successMessage: "已更新平台名称", onConflict: ctx.onConflict },
  );
  return res.ok;
}

export function runTogglePinPlatform(ctx: PlatformActionContext, platformId: string): void {
  if (ctx.revision === undefined) return;
  void ctx.commitState(
    { revision: ctx.revision, platforms: togglePinPlatformItem(ctx.platforms, platformId), links: ctx.links },
    { successMessage: "已更新置顶状态", onConflict: ctx.onConflict },
  );
}

export function runMovePlatform(
  ctx: PlatformActionContext,
  platformId: string,
  direction: "up" | "down",
): void {
  if (ctx.revision === undefined) return;
  void ctx.commitState(
    {
      revision: ctx.revision,
      platforms: movePlatformItem(ctx.platforms, platformId, direction),
      links: ctx.links,
    },
    { successMessage: "已调整平台顺序", onConflict: ctx.onConflict },
  );
}

export function runDeletePlatform(ctx: PlatformActionContext, platformId: string): void {
  if (ctx.revision === undefined) return;
  const result = deleteEmptyPlatformItem(ctx.platforms, ctx.links, platformId);
  if (!result.ok) {
    toast.error("无法删除平台", { description: result.message });
    return;
  }
  void ctx
    .commitState(
      { revision: ctx.revision, platforms: result.platforms, links: ctx.links },
      { successMessage: "已删除空平台", onConflict: ctx.onConflict },
    )
    .then((res) => {
      if (res.ok && ctx.activeView === platformId) ctx.onResetToAll();
    });
}
