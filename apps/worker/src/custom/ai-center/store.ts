/**
 * AI 中心只读聚合与用户级原子持久化存储层。
 *
 * 架构职责：
 * - GET：一次性批量聚合登录用户的 AI 中心配置（revision / platforms / links）与全部订阅只读快照
 *   （复用拼车 store.ts 的月均折算、成员应收与 overlay 读取，补齐真实拼车计划、基础字段与本地识别 hints）。
 *   每个订阅只返回一次（不会因同时加入多个拼车计划而被重复计费），且过滤已删除订阅防止残留展示。
 * - PUT：在同一个 D1 batch 内通过 revision 乐观锁 guard + subscription 归属 guard 原子全量替换当前用户的
 *   AI 元数据；使用分片 `json_each(?)` 避开 D1 100 绑定参数限制，绝不触碰上游 subscriptions 或拼车表。
 */
import type { Env } from "../../types";
import { ensureCarpoolSchema } from "../carpool/schema";
import {
  buildSubscriptionView,
  fetchCarMetaMap,
  fetchOverlayMap,
  SUBSCRIPTION_COLUMNS,
  type CarpoolMemberView,
  type SubscriptionViewRow,
} from "../carpool/store";
import { todayForUser } from "../carpool/time";
import {
  DEFAULT_AI_CENTER_PLATFORMS,
  maskFullCardNumbers,
  normalizeAiPlanKey,
  sanitizeReadCardLast4,
  toAccountStatus,
  type AiCenterLink,
  type AiCenterPlanPrice,
  type AiCenterPlatform,
  type AiCenterSource,
  type AiCenterSourceMember,
  type AiCenterSourcePlanRef,
  type AiCenterStateResponse,
  type PutAiCenterStateInput,
} from "./contract";
import { extractAiCenterHints } from "./hints";
import { ensureAiCenterSchema } from "./schema";

const OWNERSHIP_CHUNK_SIZE = 200;
const WRITE_CHUNK_SIZE = 100;

interface AiCenterSubscriptionRow extends SubscriptionViewRow {
  payment_method: string | null;
  website: string | null;
  notes: string | null;
}

interface AiCenterStateRow {
  revision: number;
}

interface AiCenterPlatformRow {
  id: string;
  name: string;
  pinned: number;
}

interface AiCenterLinkRow {
  subscription_id: string;
  platform_id: string;
  alias: string | null;
  email: string | null;
  card_name: string | null;
  card_last4: string | null;
  plan: string | null;
  login_method: string | null;
  usage: string | null;
  account_status: string | null;
}

interface AiCenterPlanPriceRow {
  platform_id: string;
  plan: string;
  usd_cents: number;
}

interface SubscriptionPlanJoinRow {
  subscription_id: string;
  plan_id: string;
  plan_name: string;
}

export type SaveAiCenterStateResult =
  | { ok: true; revision: number }
  | { ok: false; reason: "conflict"; currentRevision: number }
  | { ok: false; reason: "subscription_not_found" };

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function normalizeOptionalText(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function maskRequiredText(value: string): string {
  return maskFullCardNumbers(value) ?? "";
}

/** 仅透出展示与 `carpool-amounts` 所需字段；成员微信、邮箱、备注不进入 AI 中心响应，姓名防完整卡号透出。 */
function sanitizeMemberView(member: CarpoolMemberView): AiCenterSourceMember {
  return {
    id: member.id,
    name: maskRequiredText(member.name),
    ...(member.currency ? { currency: member.currency } : {}),
    ...(member.customAmount !== undefined ? { customAmount: member.customAmount } : {}),
    amount: member.amount,
    joinDate: member.joinDate,
    expiryDate: member.expiryDate,
    status: member.status,
    billingCycle: member.billingCycle,
    customDays: member.customDays,
    autoCalcExpiry: member.autoCalcExpiry,
    effectiveExpiry: member.effectiveExpiry,
    reminderDays: member.reminderDays,
    wechat: null,
    email: null,
    amountCny: member.amountCny,
    monthlyAmountCny: member.monthlyAmountCny,
    collectible: member.collectible,
  };
}

function rowToLink(row: AiCenterLinkRow): AiCenterLink {
  const accountStatus = toAccountStatus(row.account_status);
  const cardLast4 = sanitizeReadCardLast4(row.card_last4);
  return {
    subscriptionId: row.subscription_id,
    platformId: row.platform_id,
    ...(row.alias ? { alias: row.alias } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.card_name ? { cardName: row.card_name } : {}),
    ...(cardLast4 ? { cardLast4 } : {}),
    ...(row.plan ? { plan: row.plan } : {}),
    ...(row.login_method ? { loginMethod: row.login_method } : {}),
    ...(row.usage ? { usage: row.usage } : {}),
    ...(accountStatus ? { accountStatus } : {}),
  };
}

async function readCurrentRevision(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT revision FROM ai_center_state WHERE user_id = ? LIMIT 1`)
    .bind(userId)
    .first<AiCenterStateRow>();
  return row ? Number(row.revision) : 0;
}

async function allSubscriptionsOwnedByUser(env: Env, userId: string, subscriptionIds: readonly string[]): Promise<boolean> {
  if (subscriptionIds.length === 0) return true;
  const chunks = chunkArray(subscriptionIds, OWNERSHIP_CHUNK_SIZE);
  const counts = await Promise.all(
    chunks.map(async (chunk) => {
      const row = await env.DB.prepare(
        `SELECT COUNT(DISTINCT s.id) AS count
         FROM subscriptions s
         JOIN json_each(?) j ON s.id = j.value
         WHERE s.user_id = ?`,
      )
        .bind(JSON.stringify(chunk), userId)
        .first<{ count: number }>();
      return Number(row?.count ?? 0) === chunk.length;
    }),
  );
  return counts.every(Boolean);
}

/** 读取当前用户的 AI 中心状态及全部订阅只读聚合视图。 */
export async function getAiCenterState(env: Env, userId: string): Promise<AiCenterStateResponse> {
  await Promise.all([ensureAiCenterSchema(env), ensureCarpoolSchema(env)]);

  // 配置四表（revision / platforms / links / planPrices）与订阅/计划在同一 D1 batch 事务快照内读取，
  // 防止与并发 PUT 交错读出混合新旧状态而绕过乐观锁版本校验。
  const [snapshotResults, overlayMap, carMetaMap, today] = await Promise.all([
    env.DB.batch([
      env.DB.prepare(`SELECT revision FROM ai_center_state WHERE user_id = ? LIMIT 1`).bind(userId),
      env.DB.prepare(`SELECT id, name, pinned FROM ai_center_platform WHERE user_id = ? ORDER BY sort_order ASC`).bind(userId),
      env.DB.prepare(
        `SELECT l.subscription_id, l.platform_id, l.alias, l.email, l.card_name, l.card_last4,
                l.plan, l.login_method, l.usage, l.account_status
         FROM ai_center_link l
         JOIN subscriptions s ON s.id = l.subscription_id AND s.user_id = l.user_id
         WHERE l.user_id = ?
         ORDER BY l.sort_order ASC`,
      ).bind(userId),
      env.DB.prepare(
        `SELECT platform_id, plan, usd_cents
         FROM ai_center_plan_price
         WHERE user_id = ?
         ORDER BY sort_order ASC, platform_id ASC, plan_key ASC`,
      ).bind(userId),
      env.DB.prepare(
        `SELECT ${SUBSCRIPTION_COLUMNS}, s.payment_method, s.website, s.notes
         FROM subscriptions s
         WHERE s.user_id = ?
         ORDER BY s.next_billing_date ASC, s.id ASC`,
      ).bind(userId),
      env.DB.prepare(
        `SELECT ps.subscription_id AS subscription_id, p.id AS plan_id, p.name AS plan_name
         FROM carpool_plan_subscription ps
         JOIN carpool_plan p ON p.id = ps.plan_id AND p.user_id = ps.user_id
         WHERE ps.user_id = ?
         ORDER BY p.created_at ASC, p.id ASC`,
      ).bind(userId),
    ]),
    fetchOverlayMap(env, userId),
    fetchCarMetaMap(env, userId),
    todayForUser(env, userId),
  ]);

  const [stateResult, platformResult, linkResult, planPriceResult, subResult, planJoinResult] = snapshotResults;
  const stateRow = (stateResult?.results?.[0] as AiCenterStateRow | undefined) ?? null;
  const platformRows = (platformResult?.results ?? []) as AiCenterPlatformRow[];
  const linkRows = (linkResult?.results ?? []) as AiCenterLinkRow[];
  const planPriceRows = (planPriceResult?.results ?? []) as AiCenterPlanPriceRow[];
  const subRows = (subResult?.results ?? []) as AiCenterSubscriptionRow[];
  const planJoinRows = (planJoinResult?.results ?? []) as SubscriptionPlanJoinRow[];

  const plansBySubId = new Map<string, AiCenterSourcePlanRef[]>();
  const seenPlanBySubId = new Map<string, Set<string>>();
  for (const row of planJoinRows) {
    let seen = seenPlanBySubId.get(row.subscription_id);
    if (!seen) {
      seen = new Set<string>();
      seenPlanBySubId.set(row.subscription_id, seen);
    }
    if (seen.has(row.plan_id)) continue;
    seen.add(row.plan_id);
    const list = plansBySubId.get(row.subscription_id) ?? [];
    list.push({ id: row.plan_id, name: maskRequiredText(row.plan_name) });
    plansBySubId.set(row.subscription_id, list);
  }

  const liveSubIds = new Set<string>();
  const subscriptions: AiCenterSource[] = subRows.map((row) => {
    liveSubIds.add(row.id);
    const carpoolView = buildSubscriptionView(row, overlayMap, carMetaMap, today);
    const rawCarMeta = carMetaMap.get(row.id);
    const hints = extractAiCenterHints({
      name: row.name,
      account: rawCarMeta?.account ?? null,
      cardLast4: rawCarMeta?.cardLast4 ?? null,
      paymentMethod: row.payment_method,
      website: row.website,
      notes: row.notes,
    });
    return {
      id: carpoolView.id,
      name: maskRequiredText(carpoolView.name),
      logo: carpoolView.logo,
      price: carpoolView.price,
      currency: carpoolView.currency,
      status: carpoolView.status,
      nextBillingDate: carpoolView.nextBillingDate,
      updatedAt: carpoolView.updatedAt,
      account: maskFullCardNumbers(carpoolView.account),
      cardLast4: sanitizeReadCardLast4(carpoolView.cardLast4),
      enabled: carpoolView.enabled,
      collectionReminderEnabled: carpoolView.collectionReminderEnabled,
      splitMode: carpoolView.splitMode,
      members: carpoolView.members.map(sanitizeMemberView),
      yourShare: carpoolView.yourShare,
      plans: plansBySubId.get(row.id) ?? [],
      billingCycle: row.billing_cycle,
      oneTimeTermCount: row.one_time_term_count ?? null,
      oneTimeTermUnit: row.one_time_term_unit ?? null,
      paymentMethod: maskFullCardNumbers(row.payment_method),
      website: row.website ?? null,
      hints,
    };
  });

  if (!stateRow) {
    return {
      revision: 0,
      platforms: DEFAULT_AI_CENTER_PLATFORMS.map((platform) => ({ ...platform })),
      links: [],
      planPrices: [],
      subscriptions,
    };
  }

  const platforms: AiCenterPlatform[] = platformRows.map((row) => ({
    id: row.id,
    name: row.name,
    pinned: row.pinned === 1,
  }));
  const platformIds = new Set(platforms.map((platform) => platform.id));
  const links: AiCenterLink[] = linkRows
    .filter((row) => liveSubIds.has(row.subscription_id) && platformIds.has(row.platform_id))
    .map(rowToLink);
  const planPrices: AiCenterPlanPrice[] = planPriceRows
    .filter((row) => platformIds.has(row.platform_id))
    .map((row) => ({
      platformId: row.platform_id,
      plan: row.plan,
      usdCents: Number(row.usd_cents),
    }));

  return {
    revision: Number(stateRow.revision),
    platforms,
    links,
    planPrices,
    subscriptions,
  };
}

/**
 * 全量原子替换当前用户的 AI 中心配置（乐观锁 revision + 订阅归属校验）。
 * 任何校验或并发冲突都会整批回滚，不会产生部分写入，也绝不修改或删除任何订阅/拼车数据。
 */
export async function saveAiCenterState(
  env: Env,
  userId: string,
  input: PutAiCenterStateInput,
): Promise<SaveAiCenterStateResult> {
  await ensureAiCenterSchema(env);

  const currentRevision = await readCurrentRevision(env, userId);
  if (currentRevision !== input.revision) {
    return { ok: false, reason: "conflict", currentRevision };
  }

  const subscriptionIds = input.links.map((link) => link.subscriptionId);
  if (subscriptionIds.length > 0 && !(await allSubscriptionsOwnedByUser(env, userId, subscriptionIds))) {
    return { ok: false, reason: "subscription_not_found" };
  }

  const nextRevision = input.revision + 1;
  const now = new Date().toISOString();

  const statements: D1PreparedStatement[] = [
    // 1. 事务内 revision 乐观锁守卫：并发写已推进版本时抛异常回滚整批。
    env.DB.prepare(
      `SELECT CASE WHEN COALESCE((SELECT revision FROM ai_center_state WHERE user_id = ?), 0) = ?
         THEN 1 ELSE json('AI_CENTER_REVISION_CONFLICT') END AS revision_guard`,
    ).bind(userId, input.revision),
  ];

  // 2. 事务内归属守卫：按分片验证全部 subscriptionId 均存在且属于当前用户，避免并发删除漏网或超 100 参数上限。
  for (const chunk of chunkArray(subscriptionIds, OWNERSHIP_CHUNK_SIZE)) {
    statements.push(
      env.DB.prepare(
        `SELECT CASE WHEN (
           SELECT COUNT(DISTINCT s.id)
           FROM subscriptions s
           JOIN json_each(?) j ON s.id = j.value
           WHERE s.user_id = ?
         ) = ? THEN 1 ELSE json('AI_CENTER_OWNERSHIP_INVALID') END AS ownership_guard`,
      ).bind(JSON.stringify(chunk), userId, chunk.length),
    );
  }

  // 3. 推进 revision 并原子替换当前用户的关联与平台（先清子表 link 再清父表 platform）。
  statements.push(
    env.DB.prepare(
      `INSERT INTO ai_center_state (user_id, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         revision = excluded.revision,
         updated_at = excluded.updated_at`,
    ).bind(userId, nextRevision, now, now),
    env.DB.prepare(`DELETE FROM ai_center_link WHERE user_id = ?`).bind(userId),
    env.DB.prepare(`DELETE FROM ai_center_platform WHERE user_id = ?`).bind(userId),
  );

  const platformPayload = input.platforms.map((platform, index) => ({
    id: platform.id,
    name: platform.name,
    pinned: platform.pinned ? 1 : 0,
    sortOrder: index,
  }));
  for (const chunk of chunkArray(platformPayload, WRITE_CHUNK_SIZE)) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO ai_center_platform (user_id, id, name, pinned, sort_order)
         SELECT
           ?,
           json_extract(value, '$.id'),
           json_extract(value, '$.name'),
           json_extract(value, '$.pinned'),
           json_extract(value, '$.sortOrder')
         FROM json_each(?)`,
      ).bind(userId, JSON.stringify(chunk)),
    );
  }

  const linkPayload = input.links.map((link, index) => ({
    subscriptionId: link.subscriptionId,
    platformId: link.platformId,
    alias: normalizeOptionalText(link.alias),
    email: normalizeOptionalText(link.email),
    cardName: normalizeOptionalText(link.cardName),
    cardLast4: normalizeOptionalText(link.cardLast4),
    plan: normalizeOptionalText(link.plan),
    loginMethod: normalizeOptionalText(link.loginMethod),
    usage: normalizeOptionalText(link.usage),
    accountStatus: link.accountStatus ?? null,
    sortOrder: index,
  }));
  for (const chunk of chunkArray(linkPayload, WRITE_CHUNK_SIZE)) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO ai_center_link (
           user_id, subscription_id, platform_id, alias, email, card_name, card_last4,
           plan, login_method, usage, account_status, sort_order
         )
         SELECT
           ?,
           json_extract(value, '$.subscriptionId'),
           json_extract(value, '$.platformId'),
           json_extract(value, '$.alias'),
           json_extract(value, '$.email'),
           json_extract(value, '$.cardName'),
           json_extract(value, '$.cardLast4'),
           json_extract(value, '$.plan'),
           json_extract(value, '$.loginMethod'),
           json_extract(value, '$.usage'),
           json_extract(value, '$.accountStatus'),
           json_extract(value, '$.sortOrder')
         FROM json_each(?)`,
      ).bind(userId, JSON.stringify(chunk)),
    );
  }

  // 4. 套餐标价覆盖：显式传入 planPrices 时全量替换（[] 清空）；未传时保留仍存在平台下的标价并清理已删平台。
  if (input.planPrices !== undefined) {
    statements.push(env.DB.prepare(`DELETE FROM ai_center_plan_price WHERE user_id = ?`).bind(userId));
    const planPricePayload = input.planPrices.map((item, index) => ({
      platformId: item.platformId,
      planKey: normalizeAiPlanKey(item.plan),
      plan: item.plan,
      usdCents: item.usdCents,
      sortOrder: index,
    }));
    for (const chunk of chunkArray(planPricePayload, WRITE_CHUNK_SIZE)) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO ai_center_plan_price (
             user_id, platform_id, plan_key, plan, usd_cents, sort_order, updated_at
           )
           SELECT
             ?,
             json_extract(value, '$.platformId'),
             json_extract(value, '$.planKey'),
             json_extract(value, '$.plan'),
             json_extract(value, '$.usdCents'),
             json_extract(value, '$.sortOrder'),
             ?
           FROM json_each(?)`,
        ).bind(userId, now, JSON.stringify(chunk)),
      );
    }
  } else {
    statements.push(
      env.DB.prepare(
        `DELETE FROM ai_center_plan_price
         WHERE user_id = ?
           AND NOT EXISTS (
             SELECT 1
             FROM ai_center_platform p
             WHERE p.user_id = ai_center_plan_price.user_id
               AND p.id = ai_center_plan_price.platform_id
           )`,
      ).bind(userId),
    );
  }

  try {
    await env.DB.batch(statements);
  } catch (error) {
    // 仅在 batch 回滚后回读区分并发冲突、订阅已删除与真实存储故障。
    const latestRevision = await readCurrentRevision(env, userId).catch(() => {
      throw error;
    });
    if (latestRevision !== input.revision) {
      return { ok: false, reason: "conflict", currentRevision: latestRevision };
    }
    if (subscriptionIds.length > 0 && !(await allSubscriptionsOwnedByUser(env, userId, subscriptionIds).catch(() => {
      throw error;
    }))) {
      return { ok: false, reason: "subscription_not_found" };
    }
    throw error;
  }

  return { ok: true, revision: nextRevision };
}
