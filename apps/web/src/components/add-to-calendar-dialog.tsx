import { useRef, useState } from "react";
import { CalendarPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MobileBottomDrawerContent, MobileDrawerRoot } from "@/components/ui/mobile-drawer";
import {
  createSubscriptionCalendarLoadingSlots,
  SubscriptionCalendarScaffold,
} from "@/components/subscription-calendar-scaffold";
import { createLazyDialogResource, useLazyDialogSession } from "@/hooks/use-lazy-dialog-session";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useI18n } from "@/i18n/I18nProvider";
import type { Subscription, SubscriptionCollectionItem } from "@/types/subscription";

const calendarDialogContentResource = createLazyDialogResource(() =>
  import("@/components/add-to-calendar-dialog-content").then((module) => module.SubscriptionCalendarDialogContent),
);

export function preloadAddToCalendarDialog(): Promise<void> {
  return calendarDialogContentResource.load().then(() => undefined);
}

interface AddToCalendarDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null 表示上层详情已被清理；此时不能渲染会创建 token 的子弹窗。 */
  subscription: Subscription | null;
  loadingPreview: SubscriptionCollectionItem | null;
  loading?: boolean | undefined;
}

/**
 * 添加到日历弹窗外壳。
 *
 * 桌面 Dialog / 移动抽屉壳层与标题焦点同步渲染，避免打开时 Portal 抖动；
 * 日历 feed、ICS 下载与外部日历链接正文仅在弹窗实际打开时按需加载。
 */
export function AddToCalendarDialog({
  open,
  onOpenChange,
  subscription,
  loadingPreview,
  loading,
}: AddToCalendarDialogProps) {
  const isMobile = useMediaQuery("(max-width: 639px)");
  const { t } = useI18n();
  const desktopTitleRef = useRef<HTMLHeadingElement>(null);
  const [contentResource, setContentResource] = useState(calendarDialogContentResource);
  const activeOpen = open && Boolean(subscription || loading);
  const { value: Content, error, sessionKey } = useLazyDialogSession(activeOpen, contentResource);
  if (!subscription && !loading) return null;

  const titleSubscription = subscription ?? loadingPreview;
  const isExpiryEvent = titleSubscription?.billingCycle === "one-time";
  const title = titleSubscription
    ? isExpiryEvent
      ? t("subscription.addToCalendarExpiryTitle")
      : t("subscription.addToCalendarTitle")
    : t("subscription.addToCalendar");
  const description = titleSubscription
    ? isExpiryEvent
      ? t("subscription.addToCalendarExpiryDescription", { name: titleSubscription.name })
      : t("subscription.addToCalendarDescription", { name: titleSubscription.name })
    : t("common.loading");
  const contentPending = Content === null && !error;
  const isBusy = loading === true || contentPending;
  const content = Content ? (
    <Content
      key={sessionKey}
      open={open}
      subscription={subscription}
      isExpiryEvent={isExpiryEvent}
      loading={loading === true}
      loadingLabel={t("common.loading")}
    />
  ) : error ? (
    <div
      className="h5-mobile-sheet-scroll grid min-h-0 flex-1 content-start gap-4 px-5 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
      data-dialog-scroll-region="subscription-calendar"
    >
      <p role="alert" className="text-sm text-destructive">{t("error.generic")}</p>
      <Button
        type="button"
        variant="outline"
        className="h-11 justify-center border-border"
        onClick={() => setContentResource({ ...calendarDialogContentResource })}
      >
        {t("system.retry")}
      </Button>
    </div>
  ) : (
    <SubscriptionCalendarScaffold
      {...createSubscriptionCalendarLoadingSlots(t("common.loading"))}
      data-testid="subscription-calendar-data-loading"
    />
  );

  if (isMobile) {
    return (
      <MobileDrawerRoot open={open} onOpenChange={onOpenChange} shouldScaleBackground={false}>
        {open ? (
          <MobileBottomDrawerContent
            title={title}
            description={description}
            descriptionMode={titleSubscription ? "visible" : "sr-only"}
            closeLabel={t("common.close")}
            icon={<CalendarPlus className="h-5 w-5 shrink-0 text-primary" />}
            className="h-[calc(var(--app-viewport-height)-1rem)]"
            headerClassName="shrink-0 border-b border-border pb-4"
            bodyClassName={null}
            aria-busy={isBusy ? true : undefined}
          >
            {content}
          </MobileBottomDrawerContent>
        ) : null}
      </MobileDrawerRoot>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        layout="frame"
        closeLabel={t("common.close")}
        className="h5-dialog-frame gap-0 overflow-hidden border-border bg-card p-0 sm:max-w-md"
        aria-busy={isBusy ? true : undefined}
        onOpenAutoFocus={(event) => {
          // 静态标题先接收初始焦点，避免弹窗打开即把键盘用户带到会产生外部副作用的首个日历操作。
          event.preventDefault();
          desktopTitleRef.current?.focus();
        }}
      >
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
          <DialogTitle ref={desktopTitleRef} tabIndex={-1} className="flex items-center gap-2 text-base leading-6">
            <CalendarPlus className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
            <span className="min-w-0 wrap-break-word">{title}</span>
          </DialogTitle>
          <DialogDescription className={titleSubscription ? "text-left leading-5" : "sr-only"}>
            {description}
          </DialogDescription>
        </DialogHeader>
        {content}
      </DialogContent>
    </Dialog>
  );
}
