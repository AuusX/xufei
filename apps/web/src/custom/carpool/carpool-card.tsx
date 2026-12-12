/**
 * 拼车小轿车卡片组件：结构固定（车顶 + 车厢滚动 + 车底），整张卡片可点击进入管理。
 */
import { Bot, CarFront, CreditCard, Mail, MessageCircle } from "lucide-react";
import { CopyButton } from "@/custom/carpool/copy-button";
import { computeSubscriptionYourShare, type CarpoolCurrencyRates } from "@/custom/carpool/carpool-amounts";
import type { CarpoolMember, CarpoolMemberStatus, CarpoolSubscription } from "@/custom/carpool/api";

const STATUS_LABEL: Record<CarpoolMemberStatus, string> = { active: "使用中", paused: "暂停", expired: "已过期" };

function formatMoney(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency}`;
}

function formatCny(amount: number): string {
  return `¥${amount.toFixed(2)}`;
}

function daysUntil(dateStr: string | null): number | null {
  if (!dateStr) return null;
  const target = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - today.getTime()) / 86_400_000);
}

function expiryBadge(member: CarpoolMember): { text: string; className: string } | null {
  const expiry = member.effectiveExpiry;
  if (!expiry) return null;
  const days = daysUntil(expiry);
  if (days === null) return null;
  if (days < 0) return { text: "已过期", className: "bg-destructive/10 text-destructive" };
  const withinReminder = member.reminderDays >= 0 && days <= member.reminderDays;
  if (withinReminder) return { text: `${days}天后到期`, className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" };
  return { text: `到期 ${expiry}`, className: "text-muted-foreground" };
}

function memberPayText(member: CarpoolMember, sub: Pick<CarpoolSubscription, "currency" | "splitMode">): string {
  if (sub.splitMode === "custom") {
    if (member.monthlyAmountCny != null) return `${formatCny(member.monthlyAmountCny)}/月`;
    return `${formatMoney(member.amount, member.currency ?? sub.currency)}/月`;
  }
  return `${formatMoney(member.amount, sub.currency)}/月`;
}

export function CarCard({
  subscription: sub,
  exchange,
  highlighted = false,
  cardRef,
  onManage,
}: {
  subscription: CarpoolSubscription;
  exchange: CarpoolCurrencyRates;
  highlighted?: boolean;
  cardRef?: (node: HTMLDivElement | null) => void;
  onManage: () => void;
}) {
  const occupied = sub.enabled && sub.members.length > 0;
  const yourShare = computeSubscriptionYourShare(sub, exchange);
  return (
    <div
      ref={cardRef}
      role="button"
      tabIndex={0}
      data-deep-link-target={highlighted ? "true" : undefined}
      onClick={onManage}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onManage(); } }}
      className={`flex h-full cursor-pointer flex-col overflow-hidden rounded-2xl border bg-card text-left shadow-sm transition hover:border-primary/60 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        highlighted ? "border-primary ring-2 ring-primary/40" : ""
      }`}
    >
      <div className="bg-linear-to-b from-primary/15 to-transparent px-4 pb-3 pt-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <CarFront className="h-5 w-5 shrink-0 text-primary" />
            <span className="truncate font-semibold">{sub.name}</span>
          </div>
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${occupied ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}>
            {occupied ? `拼车中·${sub.members.length}人` : "空车"}
          </span>
        </div>
        {sub.account || sub.cardLast4 ? (
          <div className="mt-2 space-y-1">
            {sub.account ? (
              <div className="flex items-center gap-1.5 text-xs">
                <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono" title={sub.account}>{sub.account}</span>
                <CopyButton value={sub.account} />
              </div>
            ) : null}
            {sub.cardLast4 ? (
              <div className="flex items-center gap-1.5 text-xs">
                <CreditCard className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono">尾号 {sub.cardLast4}</span>
                <CopyButton value={sub.cardLast4} />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="max-h-52 flex-1 space-y-1.5 overflow-y-auto px-4 pb-2">
        {sub.members.length > 0 ? (
          sub.members.map((member) => {
            const badge = expiryBadge(member);
            // 已过期的人不再显示「使用中」——否则同一行会同时挂着「使用中」和「已过期」两个互相矛盾的标签。
            const statusChip = member.status !== "active" ? STATUS_LABEL[member.status] : member.collectible ? STATUS_LABEL.active : null;
            return (
              <div key={member.id} className="border-t py-1.5 text-sm first:border-t-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium">{member.name}</span>
                    {statusChip ? <span className="shrink-0 rounded bg-muted px-1 text-[11px] text-muted-foreground">{statusChip}</span> : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                    <span>{memberPayText(member, sub)}</span>
                    {badge ? <span className={`rounded px-1 text-[11px] ${badge.className}`}>{badge.text}</span> : null}
                  </span>
                </div>
                {/* 固定两行：第一行微信、第二行邮箱，各占一行并截断超长内容，缺失时占位「—」，保证每张卡片等高。 */}
                <div className="mt-0.5 space-y-0.5 text-[11px] text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-1">
                    <MessageCircle className="h-3 w-3 shrink-0" />
                    {member.wechat ? (
                      <>
                        <span className="truncate">{member.wechat}</span>
                        <CopyButton value={member.wechat} />
                      </>
                    ) : (
                      <span className="text-muted-foreground/50">—</span>
                    )}
                  </div>
                  <div className="flex min-w-0 items-center gap-1">
                    <Mail className="h-3 w-3 shrink-0" />
                    {member.email ? (
                      <>
                        <span className="truncate">{member.email}</span>
                        <CopyButton value={member.email} />
                      </>
                    ) : (
                      <span className="text-muted-foreground/50">—</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        ) : (
          <p className="py-2 text-sm text-muted-foreground">还没有车友，点击卡片添加</p>
        )}
      </div>

      <div className="border-t px-4 py-2 text-xs text-muted-foreground">
        总价 {formatMoney(sub.price, sub.currency)}/月 · 你承担{" "}
        {yourShare.ok ? (
          `${formatMoney(yourShare.amount, sub.currency)}/月`
        ) : (
          <span className="text-amber-600 dark:text-amber-400">
            暂不可计算（缺 {yourShare.missingCurrencies.join("/")} 汇率）
          </span>
        )}
      </div>
    </div>
  );
}
