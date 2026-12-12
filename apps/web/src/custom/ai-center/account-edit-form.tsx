/**
 * AI 账号明细内联编辑表单。
 *
 * 规则：
 * - 可选覆盖字段（alias/email/cardName/cardLast4/plan/loginMethod/usage）默认留空，
 *   并在下方展示自动值与来源，绝不把拼车实时字段复制进输入框固化。
 * - 不管理额度或密码凭据。
 * - 409 冲突时保留当前草稿并提供显式「加载最新数据」按钮；保存中禁用按钮防双提交。
 */
import { Eye, Loader2, RefreshCw, Save, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AI_ACCOUNT_STATUSES, type AiAccountStatus, type AiPlatform } from "./api";
import {
  ACCOUNT_STATUS_LABELS,
  FIELD_SOURCE_LABELS,
  LINK_FIELD_LIMITS,
  maskCardLast4,
  maskCardName,
  maskEmail,
  maskPlanForPrivacy,
  type AiAccountView,
  type AiLinkDraft,
  type ResolvedField,
} from "./ai-center-model";

interface AccountEditFormProps {
  account: AiAccountView;
  draft: AiLinkDraft;
  platforms: readonly AiPlatform[];
  privacyMode: boolean;
  isDirty?: boolean;
  saving: boolean;
  conflictMessage: string | null;
  reloadingLatest: boolean;
  onChange: (patch: Partial<AiLinkDraft>) => void;
  onSave: () => void;
  onCancel: () => void;
  onReloadLatest: () => void;
  onExitPrivacyMode?: () => void;
}

function formatAutoHint(
  field: ResolvedField,
  privacyMode: boolean,
  kind: "email" | "cardName" | "cardLast4" | "plan",
): string {
  if (!field.value || field.source === "none") {
    return "留空不覆盖（暂无自动值）";
  }
  const sourceLabel = FIELD_SOURCE_LABELS[field.source];
  if (privacyMode) {
    if (kind === "email") return `留空自动使用（${sourceLabel}）：${maskEmail(field.value)}`;
    if (kind === "cardName") return `留空自动使用（${sourceLabel}）：${maskCardName(field.value)}`;
    if (kind === "cardLast4") return `留空自动使用（${sourceLabel}）：${maskCardLast4(field.value)}`;
    if (kind === "plan") return `留空自动使用（${sourceLabel}）：${maskPlanForPrivacy(field.value)}`;
  }
  return `留空自动使用（${sourceLabel}）：${field.value}`;
}

export function AccountEditForm({
  account,
  draft,
  platforms,
  privacyMode,
  isDirty = false,
  saving,
  conflictMessage,
  reloadingLatest,
  onChange,
  onSave,
  onCancel,
  onReloadLatest,
  onExitPrivacyMode,
}: AccountEditFormProps) {
  const { autoPreview } = account;

  if (privacyMode) {
    return (
      <div
        role="status"
        className="space-y-3 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs sm:p-4"
      >
        <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-medium">隐私模式已隐藏编辑表单</p>
            <p className="text-muted-foreground">
              {isDirty
                ? "未保存的修改草稿已暂存，不会丢失；退出隐私模式后可继续编辑并保存。"
                : "为避免暴露手动覆盖值与登录信息，隐私模式下暂停明文编辑。"}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onExitPrivacyMode ? (
            <Button type="button" size="sm" variant="outline" onClick={onExitPrivacyMode}>
              <Eye className="mr-1.5 h-3.5 w-3.5" />
              退出隐私并继续编辑
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
            <X className="mr-1 h-3.5 w-3.5" />
            {isDirty ? "放弃草稿" : "关闭编辑"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="space-y-3.5 rounded-xl border bg-background p-3.5 sm:p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">编辑账号明细</h3>
            {isDirty ? (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                有未保存修改
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            留空项自动跟随拼车与订阅，保存仅更新 AI 中心记录。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
            <X className="mr-1 h-3.5 w-3.5" />
            取消
          </Button>
          <Button type="submit" size="sm" disabled={saving || reloadingLatest}>
            {saving ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="mr-1 h-3.5 w-3.5" />
            )}
            保存修改
          </Button>
        </div>
      </div>

      {conflictMessage ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>{conflictMessage}（当前输入草稿已保留）</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reloadingLatest}
            onClick={onReloadLatest}
          >
            {reloadingLatest ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-3.5 w-3.5" />
            )}
            加载最新数据
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-platform-${account.subscriptionId}`} className="text-xs">
            所属平台
          </Label>
          <select
            id={`ai-edit-platform-${account.subscriptionId}`}
            value={draft.platformId}
            disabled={saving}
            onChange={(e) => onChange({ platformId: e.target.value })}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {platforms.map((platform) => (
              <option key={platform.id} value={platform.id}>
                {platform.name}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-status-${account.subscriptionId}`} className="text-xs">
            账号状态（独立于订阅状态）
          </Label>
          <select
            id={`ai-edit-status-${account.subscriptionId}`}
            value={draft.accountStatus}
            disabled={saving}
            onChange={(e) => onChange({ accountStatus: e.target.value as AiAccountStatus })}
            className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {AI_ACCOUNT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {ACCOUNT_STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-alias-${account.subscriptionId}`} className="text-xs">
            账号别名（可选）
          </Label>
          <Input
            id={`ai-edit-alias-${account.subscriptionId}`}
            value={draft.alias}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.alias}
            placeholder={privacyMode ? "留空显示隐私占位名" : "例如：主力 Claude 开发号"}
            onChange={(e) => onChange({ alias: e.target.value })}
            className="h-9 text-sm"
          />
          <p className="truncate text-[11px] text-muted-foreground">
            {privacyMode
              ? "留空回退至原始订阅名（隐私模式下已隐藏）"
              : `留空自动显示原始订阅名：${account.subscription.name}`}
          </p>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-plan-${account.subscriptionId}`} className="text-xs">
            套餐档位（可选覆盖）
          </Label>
          <Input
            id={`ai-edit-plan-${account.subscriptionId}`}
            value={draft.plan}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.plan}
            placeholder="例如：Max 20x / Pro / Team"
            onChange={(e) => onChange({ plan: e.target.value })}
            className="h-9 text-sm"
          />
          <p className="truncate text-[11px] text-muted-foreground">
            {formatAutoHint(autoPreview.plan, privacyMode, "plan")}
          </p>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-email-${account.subscriptionId}`} className="text-xs">
            账号邮箱（可选覆盖）
          </Label>
          <Input
            id={`ai-edit-email-${account.subscriptionId}`}
            value={draft.email}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.email}
            placeholder="留空则跟随拼车/订阅自动值"
            onChange={(e) => onChange({ email: e.target.value })}
            className="h-9 text-sm"
          />
          <p className="truncate text-[11px] text-muted-foreground">
            {formatAutoHint(autoPreview.email, privacyMode, "email")}
          </p>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-cardname-${account.subscriptionId}`} className="text-xs">
            信用卡名称（可选覆盖）
          </Label>
          <Input
            id={`ai-edit-cardname-${account.subscriptionId}`}
            value={draft.cardName}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.cardName}
            placeholder="例如：招行全币卡 / Wise"
            onChange={(e) => onChange({ cardName: e.target.value })}
            className="h-9 text-sm"
          />
          <p className="truncate text-[11px] text-muted-foreground">
            {formatAutoHint(autoPreview.cardName, privacyMode, "cardName")}
          </p>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-cardlast4-${account.subscriptionId}`} className="text-xs">
            卡尾号（留空或 4 位数字）
          </Label>
          <Input
            id={`ai-edit-cardlast4-${account.subscriptionId}`}
            value={draft.cardLast4}
            disabled={saving}
            inputMode="numeric"
            maxLength={LINK_FIELD_LIMITS.cardLast4}
            placeholder="例如：4242"
            onChange={(e) => onChange({ cardLast4: e.target.value })}
            className="h-9 font-mono text-sm"
          />
          <p className="truncate text-[11px] text-muted-foreground">
            {formatAutoHint(autoPreview.cardLast4, privacyMode, "cardLast4")}
          </p>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`ai-edit-login-${account.subscriptionId}`} className="text-xs">
            登录方式（可选，不存密码）
          </Label>
          <Input
            id={`ai-edit-login-${account.subscriptionId}`}
            value={draft.loginMethod}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.loginMethod}
            placeholder="例如：Google / 邮箱验证码 / Apple"
            onChange={(e) => onChange({ loginMethod: e.target.value })}
            className="h-9 text-sm"
          />
        </div>

        <div className="min-w-0 space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor={`ai-edit-usage-${account.subscriptionId}`} className="text-xs">
            用途备注（可选，最多 {LINK_FIELD_LIMITS.usage} 字）
          </Label>
          <Textarea
            id={`ai-edit-usage-${account.subscriptionId}`}
            value={draft.usage}
            disabled={saving}
            maxLength={LINK_FIELD_LIMITS.usage}
            rows={2}
            placeholder="例如：主力写代码、家庭拼车共享、仅做备用"
            onChange={(e) => onChange({ usage: e.target.value })}
            className="text-sm"
          />
        </div>
      </div>
    </form>
  );
}
