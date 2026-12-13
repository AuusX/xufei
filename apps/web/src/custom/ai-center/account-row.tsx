/**
 * AI 账号紧凑列表行 + 展开明细面板（含编辑、跳转链接、移出确认与拼车详情）。
 *
 * 布局保证：
 * - 多账号、长邮箱、长卡名、移动端均通过 min-w-0 + truncate / wrap-break-word 防止横向溢出。
 * - 不嵌套交互按钮，所有操作均支持键盘 Tab / Enter / Space。
 * - 隐私模式下严格脱敏邮箱、卡名、尾号、原始订阅名与拼车成员姓名（含 title 属性）。
 */
import { useState } from "react";
import {
  CarFront,
  ChevronDown,
  ChevronUp,
  Copy,
  CreditCard,
  ExternalLink,
  Link2,
  Loader2,
  Mail,
  Pencil,
  Unlink,
  User,
} from "lucide-react";
import Link from "@/components/router-link";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import type { CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import type { DateOnly } from "@/lib/time/date-only";
import { cn } from "@/lib/utils";
import type { AiAccountStatus, AiPlatform } from "./api";
import {
  ACCOUNT_STATUS_LABELS,
  CNY,
  FIELD_SOURCE_LABELS,
  PAYMENT_METHOD_LABELS,
  SUBSCRIPTION_STATUS_LABELS,
  computeAccountMonthlyCost,
  formatBillingCycleText,
  formatCardSourceSummary,
  formatCny,
  formatMoney,
  formatUsdCents,
  getMaskedSubscriptionTitle,
  maskCardLast4,
  maskCardName,
  maskEmail,
  maskLoginMethodForPrivacy,
  maskPaymentMethodForPrivacy,
  maskPlanForPrivacy,
  maskUsageForPrivacy,
  resolveAccountPrimaryDisplay,
  type AiAccountView,
  type AiLinkDraft,
} from "./ai-center-model";
import { AccountCarpoolPanel } from "./account-carpool-panel";
import { AccountEditForm } from "./account-edit-form";
import { PlatformIcon } from "./platform-icons";

interface AccountRowProps {
  account: AiAccountView;
  index: number;
  platforms: readonly AiPlatform[];
  showPlatformTag: boolean;
  privacyMode: boolean;
  onExitPrivacyMode: () => void;
  today: DateOnly | string;
  exchange: CarpoolCurrencyRates;
  expanded: boolean;
  onToggleExpand: () => void;
  onLookupQuery: (query: string) => void;
  editingDraft: AiLinkDraft | null;
  hasUnsavedDraft?: boolean;
  saving: boolean;
  conflictMessage: string | null;
  reloadingLatest: boolean;
  onStartEdit: () => void;
  onChangeDraft: (patch: Partial<AiLinkDraft>) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onReloadLatest: () => void;
  onConfirmUnlink: () => void;
}

function accountStatusBadgeClass(status: AiAccountStatus): string {
  switch (status) {
    case "normal":
      return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25";
    case "backup":
      return "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25";
    case "restricted":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
    case "banned":
      return "bg-destructive/12 text-destructive border-destructive/30";
    case "archived":
      return "bg-muted text-muted-foreground border-border";
  }
}

function getMainExpiryBadge(account: AiAccountView): { text: string; className: string } {
  if (account.isBuyout) {
    return {
      text: "买断 · 永久有效",
      className: "border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
    };
  }
  if (account.effectiveStatus === "expired") {
    return {
      text: `已过期 · ${account.subscription.nextBillingDate}`,
      className: "border-destructive/30 bg-destructive/12 text-destructive",
    };
  }
  if (account.effectiveStatus === "paused" || account.effectiveStatus === "cancelled") {
    return {
      text: SUBSCRIPTION_STATUS_LABELS[account.effectiveStatus],
      className: "border-border bg-muted text-muted-foreground",
    };
  }
  if (account.isExpiringSoon && account.daysUntilExpiry !== null) {
    const label = account.daysUntilExpiry === 0 ? "今天到期" : `${account.daysUntilExpiry}天后到期`;
    return {
      text: `${label} · ${account.subscription.nextBillingDate}`,
      className: "border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    };
  }
  const prefix = account.effectiveStatus === "trial" ? "试用 · " : "";
  return {
    text: `${prefix}${account.subscription.nextBillingDate}`,
    className: "border-border bg-muted/50 text-muted-foreground",
  };
}

function CopyEmailButton({ value }: { value: string }) {
  return (
    <button
      type="button"
      aria-label="复制邮箱"
      title="复制邮箱"
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => {
        if (!navigator.clipboard) {
          toast.error("复制失败", { description: "浏览器不支持或非安全上下文" });
          return;
        }
        void navigator.clipboard.writeText(value).then(
          () => toast.success("已复制邮箱"),
          () => toast.error("复制失败"),
        );
      }}
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );
}

export function AccountRow({
  account,
  index,
  platforms,
  showPlatformTag,
  privacyMode,
  onExitPrivacyMode,
  today,
  exchange,
  expanded,
  onToggleExpand,
  onLookupQuery,
  editingDraft,
  hasUnsavedDraft = false,
  saving,
  conflictMessage,
  reloadingLatest,
  onStartEdit,
  onChangeDraft,
  onSaveEdit,
  onCancelEdit,
  onReloadLatest,
  onConfirmUnlink,
}: AccountRowProps) {
  const [confirmingUnlink, setConfirmingUnlink] = useState(false);

  const sub = account.subscription;
  const cost = computeAccountMonthlyCost(account, exchange);
  const expiryBadge = getMainExpiryBadge(account);
  const primaryDisplay = resolveAccountPrimaryDisplay(account);

  // 隐私模式下绝不暴露原始订阅名称或手写别名（常含邮箱、姓名或卡名）。
  const displayTitle = privacyMode
    ? getMaskedSubscriptionTitle(account.platformName, account.plan.value, index + 1)
    : primaryDisplay.title;

  const displayPlan = account.plan.value
    ? privacyMode
      ? maskPlanForPrivacy(account.plan.value)
      : account.plan.value
    : "";

  const displayEmail = account.email.value
    ? privacyMode
      ? maskEmail(account.email.value)
      : account.email.value
    : "";

  const showEmailTextInMeta = Boolean(
    displayEmail && (privacyMode || !primaryDisplay.duplicateEmailInTitle),
  );

  const displayCardName = account.cardName.value
    ? privacyMode
      ? maskCardName(account.cardName.value)
      : account.cardName.value
    : "";

  const displayCardLast4 = account.cardLast4.value
    ? privacyMode
      ? maskCardLast4(account.cardLast4.value)
      : account.cardLast4.value
    : "";

  const hasCardInfo = Boolean(displayCardName || displayCardLast4);
  const cardLabel =
    displayCardName && displayCardLast4
      ? `${displayCardName} · ${displayCardLast4}`
      : displayCardName || (displayCardLast4 ? `尾号 ${displayCardLast4}` : "");

  const cardSourceSummary = formatCardSourceSummary(account.cardName, account.cardLast4);

  const isEditing = editingDraft !== null;
  const cardLookupTarget = account.cardLast4.value || account.cardName.value;
  const rawPaymentMethodLabel = sub.paymentMethod
    ? PAYMENT_METHOD_LABELS[sub.paymentMethod] ?? sub.paymentMethod
    : null;
  const displayPaymentMethod = sub.paymentMethod
    ? privacyMode
      ? maskPaymentMethodForPrivacy(sub.paymentMethod)
      : rawPaymentMethodLabel
    : null;
  const displayLoginMethod = account.loginMethod
    ? privacyMode
      ? maskLoginMethodForPrivacy(account.loginMethod)
      : account.loginMethod
    : "";
  const displayUsage = account.usage
    ? privacyMode
      ? maskUsageForPrivacy(account.usage)
      : account.usage
    : "";

  return (
    <article
      className={cn(
        "overflow-hidden rounded-xl border bg-card transition",
        account.effectiveStatus === "expired"
          ? "border-destructive/35 border-l-2 border-l-destructive bg-destructive/2.5"
          : account.isExpiringSoon
            ? "border-amber-500/40 border-l-2 border-l-amber-500 bg-amber-500/2.5"
            : "border-border",
        expanded && "shadow-sm ring-1 ring-primary/15",
      )}
    >
      {/* 紧凑主行：移动端标题独占首行可用宽度，到期与标签排次行，避免被挤成几字 */}
      <div className="flex flex-col gap-1.5 px-3 py-2.5 sm:gap-2 sm:px-4 sm:py-3">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 sm:flex sm:items-center sm:gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="group flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlatformIcon
              platformId={account.platformId}
              platformName={account.platformName}
              size="md"
            />
            <span
              className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground group-hover:text-primary sm:text-[15px]"
              title={privacyMode ? undefined : displayTitle}
            >
              {displayTitle}
            </span>
          </button>

          <button
            type="button"
            aria-label={expanded ? "收起明细" : "展开明细"}
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:order-3"
          >
            {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>

          <div className="col-span-2 flex flex-wrap items-center gap-1.5 sm:order-2 sm:col-span-1 sm:shrink-0">
            <span
              className={cn(
                "order-first shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums sm:order-last",
                expiryBadge.className,
              )}
            >
              {expiryBadge.text}
            </span>
            {showPlatformTag ? (
              <span className="max-w-28 truncate rounded-md border bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {account.platformName}
              </span>
            ) : null}
            {displayPlan ? (
              <span className="max-w-28 truncate rounded-md border border-primary/20 bg-primary/8 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                {displayPlan}
              </span>
            ) : null}
            {account.listPrice.usdCents !== null ? (
              <span className="shrink-0 rounded-md border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                标价 {formatUsdCents(account.listPrice.usdCents)}
              </span>
            ) : null}
            {account.accountStatus !== "normal" ? (
              <span
                className={cn(
                  "shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
                  accountStatusBadgeClass(account.accountStatus),
                )}
              >
                {ACCOUNT_STATUS_LABELS[account.accountStatus]}
              </span>
            ) : null}
          </div>
        </div>

        {/* 次行：邮箱（不重复主标题）、信用卡反查、拼车/自用、费用简览 */}
        <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 pl-0 text-xs sm:pl-8">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            {showEmailTextInMeta ? (
              <span className="flex max-w-full min-w-0 items-center gap-1 text-muted-foreground">
                <Mail className="h-3.5 w-3.5 shrink-0" />
                <span
                  className="max-w-52 truncate font-mono text-foreground/90 sm:max-w-64"
                  title={privacyMode ? undefined : account.email.value}
                >
                  {displayEmail}
                </span>
                {!privacyMode ? <CopyEmailButton value={account.email.value} /> : null}
              </span>
            ) : !privacyMode && displayEmail ? (
              <CopyEmailButton value={account.email.value} />
            ) : !displayEmail ? (
              <span className="flex items-center gap-1 text-muted-foreground/70">
                <Mail className="h-3.5 w-3.5 shrink-0" />
                <span>未填邮箱</span>
              </span>
            ) : null}

            {hasCardInfo ? (
              privacyMode ? (
                <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-muted-foreground">
                  <CreditCard className="h-3.5 w-3.5 shrink-0" />
                  <span className="max-w-44 truncate sm:max-w-44">{cardLabel}</span>
                </span>
              ) : (
                <button
                  type="button"
                  title={`点击反查使用「${cardLookupTarget}」的所有 AI 账号`}
                  aria-label={`按卡信息反查 ${cardLabel}`}
                  onClick={() => onLookupQuery(cardLookupTarget)}
                  className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-foreground/90 transition hover:border-primary/40 hover:bg-primary/8 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <CreditCard className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="max-w-44 truncate sm:max-w-44">{cardLabel}</span>
                </button>
              )
            ) : null}

            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                account.isCarpoolActive
                  ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  : "bg-muted text-muted-foreground",
              )}
            >
              {account.isCarpoolActive ? (
                <>
                  <CarFront className="h-3 w-3 shrink-0" />
                  <span>
                    {sub.members.length > 0 ? `拼车 · ${sub.members.length}人` : "拼车 · 空车"}
                  </span>
                </>
              ) : (
                <>
                  <User className="h-3 w-3 shrink-0" />
                  <span>自用</span>
                </>
              )}
            </span>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
            {cost.isBuyout ? (
              <span>买断 {formatMoney(cost.grossNative, cost.currency)}</span>
            ) : !cost.includedInEffectiveSpend ? (
              <span>不计月费（原 {formatMoney(cost.grossNative, cost.currency)}/月）</span>
            ) : (
              <>
                <span>月费 {formatMoney(cost.grossNative, cost.currency)}</span>
                {account.isCarpoolActive ? (
                  <span className="font-medium text-foreground">
                    · 个人{" "}
                    {cost.personalNative.ok
                      ? formatMoney(cost.personalNative.amount, cost.currency)
                      : "暂不可算"}
                  </span>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      {/* 展开明细面板 */}
      {expanded ? (
        <div className="space-y-3 border-t bg-muted/20 px-3 py-3 sm:space-y-4 sm:px-4 sm:py-3.5">
          {privacyMode && !isEditing ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <span>隐私模式已隐藏敏感明细，并暂停编辑、复制与跳往明文页面。</span>
              <button
                type="button"
                onClick={onExitPrivacyMode}
                className="shrink-0 font-medium underline-offset-2 hover:underline"
              >
                退出隐私模式
              </button>
            </div>
          ) : null}

          {/* 快捷操作栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {!isEditing ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={privacyMode}
                  onClick={onStartEdit}
                >
                  <Pencil className="mr-1.5 h-3.5 w-3.5" />
                  编辑账号明细
                </Button>
              ) : null}
              {privacyMode ? (
                <Button type="button" size="sm" variant="outline" disabled>
                  <Link2 className="mr-1.5 h-3.5 w-3.5" />
                  查看订阅
                </Button>
              ) : (
                <Button type="button" size="sm" variant="outline" asChild>
                  <Link href={`/subscriptions?aiSubscriptionId=${encodeURIComponent(sub.id)}`}>
                    <Link2 className="mr-1.5 h-3.5 w-3.5" />
                    查看订阅
                  </Link>
                </Button>
              )}
              {account.safeWebsiteUrl ? (
                privacyMode ? (
                  <Button type="button" size="sm" variant="ghost" disabled>
                    <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                    访问官网
                  </Button>
                ) : (
                  <Button type="button" size="sm" variant="ghost" asChild>
                    <a href={account.safeWebsiteUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                      访问官网
                    </a>
                  </Button>
                )
              ) : null}
            </div>

            {!confirmingUnlink ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                disabled={saving}
                onClick={() => setConfirmingUnlink(true)}
              >
                <Unlink className="mr-1.5 h-3.5 w-3.5" />
                移出 AI 中心
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs">
                <span className="text-destructive">仅解除关联，不删除原订阅与拼车记录</span>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="h-7 px-2 text-xs"
                  disabled={saving}
                  onClick={() => {
                    setConfirmingUnlink(false);
                    onConfirmUnlink();
                  }}
                >
                  {saving ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : null}
                  确认移出
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={saving}
                  onClick={() => setConfirmingUnlink(false)}
                >
                  取消
                </Button>
              </div>
            )}
          </div>

          {isEditing ? (
            <AccountEditForm
              account={account}
              draft={editingDraft}
              platforms={platforms}
              privacyMode={privacyMode}
              isDirty={hasUnsavedDraft}
              saving={saving}
              conflictMessage={conflictMessage}
              reloadingLatest={reloadingLatest}
              onChange={onChangeDraft}
              onSave={onSaveEdit}
              onCancel={onCancelEdit}
              onReloadLatest={onReloadLatest}
              onExitPrivacyMode={onExitPrivacyMode}
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="space-y-2 rounded-xl border bg-card p-3">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold text-muted-foreground">账号档案与来源</h4>
                  <span
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
                      accountStatusBadgeClass(account.accountStatus),
                    )}
                  >
                    状态：{ACCOUNT_STATUS_LABELS[account.accountStatus]}
                  </span>
                </div>
                <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">原始订阅</dt>
                    <dd className="mt-0.5 wrap-break-word font-medium text-foreground">
                      {privacyMode ? "隐私模式已隐藏原始订阅名" : sub.name}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">
                      邮箱{" "}
                      <span className="text-[10px] text-muted-foreground/80">
                        ({FIELD_SOURCE_LABELS[account.email.source]})
                      </span>
                    </dt>
                    <dd className="mt-0.5 wrap-break-word font-mono text-foreground">
                      {displayEmail || "—"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">
                      信用卡{" "}
                      <span className="text-[10px] text-muted-foreground/80">
                        ({cardSourceSummary})
                      </span>
                    </dt>
                    <dd className="mt-0.5 wrap-break-word text-foreground">{cardLabel || "—"}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">
                      套餐{" "}
                      <span className="text-[10px] text-muted-foreground/80">
                        ({FIELD_SOURCE_LABELS[account.plan.source]})
                      </span>
                    </dt>
                    <dd className="mt-0.5 wrap-break-word text-foreground">
                      {displayPlan || "—"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">套餐标价（筛选排序用）</dt>
                    <dd className="mt-0.5 tabular-nums text-foreground">
                      {account.listPrice.usdCents !== null
                        ? `标价 ${formatUsdCents(account.listPrice.usdCents)}（${
                            account.listPrice.source === "manual" ? "自定义标价" : "默认标价"
                          }）`
                        : "未定价"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">登录方式</dt>
                    <dd className="mt-0.5 wrap-break-word text-foreground">
                      {displayLoginMethod || "—"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">计费周期 / 支付方式</dt>
                    <dd className="mt-0.5 wrap-break-word text-foreground">
                      {formatBillingCycleText(sub)}
                      {displayPaymentMethod ? ` · ${displayPaymentMethod}` : ""}
                    </dd>
                  </div>
                  {displayUsage ? (
                    <div className="min-w-0 sm:col-span-2">
                      <dt className="text-muted-foreground">用途备注</dt>
                      <dd className="mt-0.5 wrap-break-word text-foreground">{displayUsage}</dd>
                    </div>
                  ) : null}
                </dl>
              </div>

              <div className="space-y-2 rounded-xl border bg-card p-3">
                <h4 className="text-xs font-semibold text-muted-foreground">月均费用与分摊核算</h4>
                <div className="grid grid-cols-3 gap-2 text-xs">
                  <div className="rounded-lg bg-muted/40 p-2">
                    <div className="text-[11px] text-muted-foreground">月均费用</div>
                    <div className="mt-0.5 font-semibold tabular-nums">
                      {cost.isBuyout ? "不计月费" : formatMoney(cost.grossNative, cost.currency)}
                    </div>
                    {!cost.isBuyout && cost.includedInEffectiveSpend && cost.currency !== CNY ? (
                      <div className="text-[11px] tabular-nums text-muted-foreground">
                        {cost.grossCny.ok ? `≈ ${formatCny(cost.grossCny.amount)}` : "缺汇率"}
                      </div>
                    ) : null}
                  </div>

                  <div className="rounded-lg bg-muted/40 p-2">
                    <div className="text-[11px] text-muted-foreground">拼车月均应收</div>
                    <div className="mt-0.5 font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      {!cost.includedInEffectiveSpend
                        ? "¥0.00"
                        : cost.receivableCny.ok
                          ? formatCny(cost.receivableCny.amount)
                          : "暂不可计算"}
                    </div>
                    <div className="text-[11px] text-muted-foreground">预计应收</div>
                  </div>

                  <div className="rounded-lg bg-muted/40 p-2">
                    <div className="text-[11px] text-muted-foreground">预计个人承担</div>
                    <div className="mt-0.5 font-semibold tabular-nums text-primary">
                      {!cost.includedInEffectiveSpend
                        ? "¥0.00"
                        : cost.personalCny.ok
                          ? formatCny(cost.personalCny.amount)
                          : "暂不可计算"}
                    </div>
                    {cost.includedInEffectiveSpend &&
                    cost.personalNative.ok &&
                    cost.currency !== CNY ? (
                      <div className="text-[11px] tabular-nums text-muted-foreground">
                        {formatMoney(cost.personalNative.amount, cost.currency)}
                      </div>
                    ) : null}
                  </div>
                </div>
                {!cost.includedInEffectiveSpend ? (
                  <p className="text-[11px] text-muted-foreground">
                    {cost.isBuyout
                      ? "一次性买断记录不计入周期性有效月支出。"
                      : `当前订阅有效状态为「${SUBSCRIPTION_STATUS_LABELS[account.effectiveStatus]}」，不纳入有效支出统计。`}
                  </p>
                ) : null}
              </div>
            </div>
          )}

          <AccountCarpoolPanel account={account} privacyMode={privacyMode} today={today} />
        </div>
      ) : null}
    </article>
  );
}
