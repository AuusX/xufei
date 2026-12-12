/**
 * AI 账号展开面板中的「拼车详情」子区块。
 *
 * 展示挂靠的拼车计划链接（/carpool?planId=...&subscriptionId=...）、多计划不重复计费提示，
 * 以及主账号到期与各成员到期/状态/月均分摊的对照列表（不展示成员联系方式）。
 */
import { CarFront, ExternalLink } from "lucide-react";
import Link from "@/components/router-link";
import type { CarpoolMemberStatus } from "@/custom/carpool/api";
import type { DateOnly } from "@/lib/time/date-only";
import { cn } from "@/lib/utils";
import {
  formatMemberShareText,
  getMemberExpiryState,
  maskCarpoolPlanName,
  maskMemberName,
  type AiAccountView,
} from "./ai-center-model";

const MEMBER_STATUS_LABEL: Record<CarpoolMemberStatus, string> = {
  active: "使用中",
  paused: "暂停",
  expired: "已过期",
};

interface AccountCarpoolPanelProps {
  account: AiAccountView;
  privacyMode: boolean;
  today: DateOnly | string;
}

export function AccountCarpoolPanel({
  account,
  privacyMode,
  today,
}: AccountCarpoolPanelProps) {
  const sub = account.subscription;

  return (
    <div className="space-y-2.5 rounded-xl border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <CarFront className="h-3.5 w-3.5 text-primary" />
            <span>拼车详情</span>
          </h4>
          <span className="text-[11px] text-muted-foreground">
            主账号到期：{account.isBuyout ? "一次性买断" : sub.nextBillingDate}
          </span>
          {account.isCarpoolActive ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {sub.splitMode === "equal" ? "均摊模式" : "自定义金额"}
            </span>
          ) : null}
        </div>

        {sub.plans.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {sub.plans.map((plan, planIdx) =>
              privacyMode ? (
                <span
                  key={plan.id}
                  className="inline-flex items-center gap-1 rounded-md border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground"
                >
                  <span>{maskCarpoolPlanName(planIdx)}</span>
                </span>
              ) : (
                <Link
                  key={plan.id}
                  href={`/carpool?planId=${encodeURIComponent(plan.id)}&subscriptionId=${encodeURIComponent(sub.id)}`}
                  className="inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary/8 px-2 py-0.5 text-xs font-medium text-primary transition hover:bg-primary/15"
                >
                  <span>拼车计划：{plan.name}</span>
                  <ExternalLink className="h-3 w-3" />
                </Link>
              ),
            )}
          </div>
        ) : privacyMode ? (
          <span className="text-xs text-muted-foreground">隐私模式已暂停跳转</span>
        ) : (
          <Link
            href="/carpool"
            className="text-xs text-muted-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            去拼车页管理
          </Link>
        )}
      </div>

      {sub.plans.length > 1 ? (
        <p className="text-[11px] text-muted-foreground">
          该订阅同时挂靠 {sub.plans.length} 个拼车计划，月费与应收仅按订阅本身计算一次，不会重复统计。
        </p>
      ) : null}

      {sub.plans.length === 0 ? (
        <p className="text-xs text-muted-foreground">未加入拼车计划，当前按自用账号核算。</p>
      ) : !sub.enabled ? (
        <p className="text-xs text-muted-foreground">
          已加入拼车计划，但未开启分摊，当前按自用账号核算。
        </p>
      ) : sub.members.length === 0 ? (
        <p className="text-xs text-muted-foreground">已开启拼车但暂无车友（空车）。</p>
      ) : (
        <div className="divide-y rounded-lg border bg-muted/20">
          {sub.members.map((member, memberIdx) => {
            const memberExpiry = getMemberExpiryState(member, today);
            const memberStatusChip =
              member.status !== "active"
                ? MEMBER_STATUS_LABEL[member.status]
                : member.collectible
                  ? MEMBER_STATUS_LABEL.active
                  : "已过期";
            return (
              <div
                key={member.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-foreground">
                    {privacyMode ? maskMemberName(memberIdx) : member.name}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[11px]",
                      memberStatusChip === "已过期"
                        ? "bg-destructive/12 text-destructive"
                        : member.status === "paused"
                          ? "bg-muted text-muted-foreground"
                          : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
                    )}
                  >
                    {memberStatusChip}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 tabular-nums">
                  <span className="text-muted-foreground">
                    成员到期：
                    {memberExpiry ? (
                      <span
                        className={cn(
                          "ml-0.5 rounded px-1 py-0.5",
                          memberExpiry.tone === "expired"
                            ? "bg-destructive/12 text-destructive"
                            : memberExpiry.tone === "warning"
                              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              : "text-foreground",
                        )}
                      >
                        {memberExpiry.text}
                      </span>
                    ) : (
                      <span>—</span>
                    )}
                  </span>

                  <span className="font-medium text-foreground">
                    分摊 {formatMemberShareText(member, sub)}
                  </span>
                  {!member.collectible ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      不计入应收
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
