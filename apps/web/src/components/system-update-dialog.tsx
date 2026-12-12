import { useState } from "react";
import { Button } from "@/components/ui/button";
import { DialogModulePending } from "@/components/ui/dialog-module-pending";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { createLazyDialogResource, useLazyDialogSession } from "@/hooks/use-lazy-dialog-session";
import { useSystemVersion } from "@/hooks/use-system-version";
import { useI18n } from "@/i18n/I18nProvider";
import { clientBuildVersion } from "@/lib/client-build-info";
import { cn } from "@/lib/utils";

interface SystemUpdateDialogProps {
  badgeClassName?: string | undefined;
  canManageUpdates: boolean;
  contentAlign?: "center" | "end" | "start";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerClassName?: string | undefined;
}

const systemUpdateDialogContentResource = createLazyDialogResource(() =>
  import("@/components/system-update-dialog-content").then((module) => module.SystemUpdateDialogContent),
);

function preloadSystemUpdateDialogContent(): void {
  void systemUpdateDialogContentResource.load().catch(() => undefined);
}

export const systemRestartBrowser = {
  reload() {
    window.location.reload();
  },
};

/**
 * 系统更新弹窗外壳。
 *
 * 触发徽章和 Popover 壳层同步渲染，保留键盘导航与固定定位；
 * 更新操作、重启轮询与原始错误详情弹层只在打开或交互意图触发后按需加载。
 */
export function SystemUpdateDialog({
  badgeClassName,
  canManageUpdates,
  contentAlign = "end",
  open,
  onOpenChange,
  triggerClassName,
}: SystemUpdateDialogProps) {
  const { t } = useI18n();
  const [resource, setResource] = useState(systemUpdateDialogContentResource);
  const { value: Content, error, sessionKey } = useLazyDialogSession(open, resource);

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn("inline-flex max-w-full rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2", triggerClassName)}
          aria-label={t("system.openUpdateDialog")}
          onFocus={preloadSystemUpdateDialogContent}
          onPointerEnter={preloadSystemUpdateDialogContent}
          onTouchStart={preloadSystemUpdateDialogContent}
        >
          <SystemVersionBadge className={badgeClassName} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={contentAlign}
        sideOffset={10}
        mobileTitle={t("system.currentVersion")}
        mobileCloseLabel={t("common.close")}
        mobilePresentation="anchored"
        className="flex max-h-[min(calc(var(--app-viewport-height)-1rem),var(--radix-popover-content-available-height,38rem))] w-[min(calc(100vw-2rem),20rem)] flex-col rounded-xl border-border bg-card p-0 shadow-xl"
        aria-busy={!Content && !error ? true : undefined}
      >
        {Content ? (
          <Content
            key={sessionKey}
            canManageUpdates={canManageUpdates}
            open={open}
            restartBrowser={systemRestartBrowser}
          />
        ) : (
          <>
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <span className="text-sm font-semibold text-foreground">{t("system.currentVersion")}</span>
            </div>
            {error ? (
              <div className="space-y-3 p-4">
                <p role="alert" className="text-sm text-destructive">{t("system.checkFailedTitle")}</p>
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  onClick={() => setResource({ ...systemUpdateDialogContentResource })}
                >
                  {t("system.retry")}
                </Button>
              </div>
            ) : (
              <DialogModulePending label={t("system.checking")} className="py-7" />
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function SystemVersionBadge({ className }: { className?: string | undefined } = {}) {
  const { t } = useI18n();
  const versionQuery = useSystemVersion(true, false);
  const version = versionQuery.data;
  const currentVersion = version?.currentVersion ?? clientBuildVersion;
  const label = version?.hasUpdate ? t("system.badgeUpdate", { version: version.latestVersion }) : t("system.badgeVersion", { version: currentVersion });

  return (
    <span
      className={cn(
        "inline-flex h-7 max-w-32 cursor-pointer items-center gap-1.5 overflow-hidden rounded-lg border px-2.5 text-xs font-medium transition-colors sm:max-w-none",
        version?.hasUpdate
          ? "border-amber-300 bg-amber-100 text-amber-800 hover:bg-amber-200 dark:border-amber-800/50 dark:bg-amber-900/30 dark:text-amber-300 dark:hover:bg-amber-900/50"
          : "border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground",
        className,
      )}
    >
      <span className="truncate">{label}</span>
      {version?.hasUpdate ? (
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
        </span>
      ) : null}
    </span>
  );
}
