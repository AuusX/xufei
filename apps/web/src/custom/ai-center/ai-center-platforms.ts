/**
 * AI 中心平台管理纯函数、账号编辑草稿校验与按用户隔离的非敏感视图记忆。
 */
import { AI_ACCOUNT_STATUSES, type AiAccountStatus, type AiLink, type AiPlatform } from "./api";

export const LINK_FIELD_LIMITS = {
  alias: 80,
  email: 254,
  cardName: 80,
  cardLast4: 4,
  plan: 80,
  loginMethod: 80,
  usage: 200,
  platformName: 60,
  platformId: 64,
} as const;

export type BuiltInViewId = "all" | "carpool" | "expiring" | "expired";
export type AiCenterViewId = BuiltInViewId | (string & {});

const BUILT_IN_VIEWS = new Set<string>(["all", "carpool", "expiring", "expired"]);
const LAST_VIEW_STORAGE_PREFIX = "ai-center:last-view:";

export function isPlatformView(view: AiCenterViewId): boolean {
  return !BUILT_IN_VIEWS.has(view);
}

export function isAiAccountStatus(value: string | undefined): value is AiAccountStatus {
  return typeof value === "string" && (AI_ACCOUNT_STATUSES as readonly string[]).includes(value);
}

// ---------------- 账号明细草稿与校验 ----------------

export interface AiLinkDraft {
  subscriptionId: string;
  platformId: string;
  alias: string;
  email: string;
  cardName: string;
  cardLast4: string;
  plan: string;
  loginMethod: string;
  usage: string;
  accountStatus: AiAccountStatus;
}

export function toAiLinkDraft(link: AiLink): AiLinkDraft {
  return {
    subscriptionId: link.subscriptionId,
    platformId: link.platformId,
    alias: link.alias ?? "",
    email: link.email ?? "",
    cardName: link.cardName ?? "",
    cardLast4: link.cardLast4 ?? "",
    plan: link.plan ?? "",
    loginMethod: link.loginMethod ?? "",
    usage: link.usage ?? "",
    accountStatus: isAiAccountStatus(link.accountStatus) ? link.accountStatus : "normal",
  };
}

export function isAiLinkDraftDirty(draft: AiLinkDraft, baseline: AiLinkDraft): boolean {
  return (
    draft.platformId !== baseline.platformId ||
    draft.accountStatus !== baseline.accountStatus ||
    draft.alias !== baseline.alias ||
    draft.email !== baseline.email ||
    draft.cardName !== baseline.cardName ||
    draft.cardLast4 !== baseline.cardLast4 ||
    draft.plan !== baseline.plan ||
    draft.loginMethod !== baseline.loginMethod ||
    draft.usage !== baseline.usage
  );
}

export function validateAndBuildAiLink(
  draft: AiLinkDraft,
  validPlatformIds: ReadonlySet<string>,
): { ok: true; link: AiLink } | { ok: false; message: string } {
  if (!validPlatformIds.has(draft.platformId)) {
    return { ok: false, message: "请选择有效的所属平台" };
  }
  const alias = draft.alias.trim();
  const email = draft.email.trim();
  const cardName = draft.cardName.trim();
  const cardLast4 = draft.cardLast4.trim();
  const plan = draft.plan.trim();
  const loginMethod = draft.loginMethod.trim();
  const usage = draft.usage.trim();

  if (alias.length > LINK_FIELD_LIMITS.alias) {
    return { ok: false, message: `别名最多 ${LINK_FIELD_LIMITS.alias} 个字符` };
  }
  if (email.length > LINK_FIELD_LIMITS.email) {
    return { ok: false, message: `邮箱最多 ${LINK_FIELD_LIMITS.email} 个字符` };
  }
  if (cardName.length > LINK_FIELD_LIMITS.cardName) {
    return { ok: false, message: `信用卡名称最多 ${LINK_FIELD_LIMITS.cardName} 个字符` };
  }
  if (cardLast4.length > 0 && !/^\d{4}$/.test(cardLast4)) {
    return { ok: false, message: "卡尾号必须留空或为 4 位数字" };
  }
  if (plan.length > LINK_FIELD_LIMITS.plan) {
    return { ok: false, message: `套餐名称最多 ${LINK_FIELD_LIMITS.plan} 个字符` };
  }
  if (loginMethod.length > LINK_FIELD_LIMITS.loginMethod) {
    return { ok: false, message: `登录方式最多 ${LINK_FIELD_LIMITS.loginMethod} 个字符` };
  }
  if (usage.length > LINK_FIELD_LIMITS.usage) {
    return { ok: false, message: `用途备注最多 ${LINK_FIELD_LIMITS.usage} 个字符` };
  }

  // 可选覆盖字段留空时不写入，确保始终动态读取拼车/订阅的实时自动值。
  const link: AiLink = {
    subscriptionId: draft.subscriptionId,
    platformId: draft.platformId,
    accountStatus: draft.accountStatus,
  };
  if (alias) link.alias = alias;
  if (email) link.email = email;
  if (cardName) link.cardName = cardName;
  if (cardLast4) link.cardLast4 = cardLast4;
  if (plan) link.plan = plan;
  if (loginMethod) link.loginMethod = loginMethod;
  if (usage) link.usage = usage;

  return { ok: true, link };
}

// ---------------- 平台数组操作（数组顺序即展示顺序，置顶项位于前缀区） ----------------

export function createPlatformId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `${rand()}-${rand().slice(0, 4)}-4${rand().slice(1, 4)}-a${rand().slice(1, 4)}-${rand()}${rand().slice(0, 4)}`;
}

export function normalizePlatformOrder(platforms: readonly AiPlatform[]): AiPlatform[] {
  const pinned = platforms.filter((p) => p.pinned);
  const unpinned = platforms.filter((p) => !p.pinned);
  return [...pinned, ...unpinned];
}

export function validatePlatformName(
  rawName: string,
  platforms: readonly AiPlatform[],
  excludeId?: string,
): { ok: true; name: string } | { ok: false; message: string } {
  const name = rawName.trim();
  if (!name) return { ok: false, message: "平台名称不能为空" };
  if (name.length > LINK_FIELD_LIMITS.platformName) {
    return { ok: false, message: `平台名称最多 ${LINK_FIELD_LIMITS.platformName} 个字符` };
  }
  const duplicate = platforms.some(
    (p) => p.id !== excludeId && p.name.trim().toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) return { ok: false, message: `已存在名为「${name}」的平台` };
  return { ok: true, name };
}

export function addPlatformItem(
  platforms: readonly AiPlatform[],
  rawName: string,
): { ok: true; platforms: AiPlatform[]; created: AiPlatform } | { ok: false; message: string } {
  const validated = validatePlatformName(rawName, platforms);
  if (!validated.ok) return validated;
  const created: AiPlatform = {
    id: createPlatformId().slice(0, LINK_FIELD_LIMITS.platformId),
    name: validated.name,
    pinned: false,
  };
  return {
    ok: true,
    platforms: normalizePlatformOrder([...platforms, created]),
    created,
  };
}

export function renamePlatformItem(
  platforms: readonly AiPlatform[],
  platformId: string,
  rawName: string,
): { ok: true; platforms: AiPlatform[] } | { ok: false; message: string } {
  const validated = validatePlatformName(rawName, platforms, platformId);
  if (!validated.ok) return validated;
  return {
    ok: true,
    platforms: platforms.map((p) => (p.id === platformId ? { ...p, name: validated.name } : p)),
  };
}

export function togglePinPlatformItem(
  platforms: readonly AiPlatform[],
  platformId: string,
): AiPlatform[] {
  const target = platforms.find((p) => p.id === platformId);
  if (!target) return [...platforms];
  const rest = platforms.filter((p) => p.id !== platformId);
  const pinned = rest.filter((p) => p.pinned);
  const unpinned = rest.filter((p) => !p.pinned);
  if (target.pinned) {
    return [...pinned, { ...target, pinned: false }, ...unpinned];
  }
  return [...pinned, { ...target, pinned: true }, ...unpinned];
}

export function canMovePlatform(
  platforms: readonly AiPlatform[],
  platformId: string,
  direction: "up" | "down",
): boolean {
  const ordered = normalizePlatformOrder(platforms);
  const index = ordered.findIndex((p) => p.id === platformId);
  if (index < 0) return false;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  const current = ordered[index];
  const neighbor = ordered[targetIndex];
  if (!current || !neighbor) return false;
  return current.pinned === neighbor.pinned;
}

export function movePlatformItem(
  platforms: readonly AiPlatform[],
  platformId: string,
  direction: "up" | "down",
): AiPlatform[] {
  const ordered = normalizePlatformOrder(platforms);
  if (!canMovePlatform(ordered, platformId, direction)) return ordered;
  const index = ordered.findIndex((p) => p.id === platformId);
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  const next = [...ordered];
  const current = next[index];
  const neighbor = next[targetIndex];
  if (!current || !neighbor) return ordered;
  next[index] = neighbor;
  next[targetIndex] = current;
  return next;
}

export function deleteEmptyPlatformItem(
  platforms: readonly AiPlatform[],
  links: readonly AiLink[],
  platformId: string,
): { ok: true; platforms: AiPlatform[] } | { ok: false; message: string } {
  const count = links.filter((l) => l.platformId === platformId).length;
  if (count > 0) {
    return { ok: false, message: `该平台下仍有 ${count} 个关联账号，请先调整平台或移出后再删除` };
  }
  return {
    ok: true,
    platforms: platforms.filter((p) => p.id !== platformId),
  };
}

// ---------------- 按用户隔离的非敏感上次视图记忆（绝不写入任何隐私明文） ----------------

export function readLastSelectedView(userId: string | null): AiCenterViewId | null {
  if (!userId || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${LAST_VIEW_STORAGE_PREFIX}${userId}`);
    if (!raw || raw.length > LINK_FIELD_LIMITS.platformId) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeLastSelectedView(userId: string | null, viewId: AiCenterViewId): void {
  if (!userId || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`${LAST_VIEW_STORAGE_PREFIX}${userId}`, viewId);
  } catch {
    return;
  }
}

export function resolveValidViewId(
  candidate: AiCenterViewId | null,
  platforms: readonly AiPlatform[],
): AiCenterViewId {
  if (!candidate) return "all";
  if (BUILT_IN_VIEWS.has(candidate)) return candidate;
  if (platforms.some((p) => p.id === candidate)) return candidate;
  return "all";
}
