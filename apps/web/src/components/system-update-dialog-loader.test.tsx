import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { SystemUpdateDialog } from "./system-update-dialog";

const moduleGate = vi.hoisted(() => {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
});

vi.mock("@/components/system-update-dialog-content", async () => {
  await moduleGate.promise;
  return {
    SystemUpdateDialogContent: () => (
      <div data-testid="system-update-real-content">系统更新正文</div>
    ),
  };
});

vi.mock("@/hooks/use-system-version", () => ({
  useSystemVersion: () => ({
    data: { currentVersion: "1.0.0", latestVersion: "1.0.0", hasUpdate: false },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/i18n/I18nProvider", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => ({
      "common.close": "关闭",
      "system.badgeVersion": `v${params?.["version"] ?? ""}`,
      "system.checking": "正在检查版本...",
      "system.currentVersion": "当前版本",
      "system.openUpdateDialog": "打开系统更新",
      "system.retry": "重试",
      "system.checkFailedTitle": "版本检查失败",
    }[key] ?? key),
  }),
}));

function Harness() {
  const [open, setOpen] = useState(false);
  return <SystemUpdateDialog open={open} onOpenChange={setOpen} canManageUpdates />;
}

describe("SystemUpdateDialog lazy loader", () => {
  it("keeps trigger and popover shell synchronous while lazy content loads and reuses cached module", async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole("button", { name: "打开系统更新" });
    await user.click(trigger);

    expect(screen.getByText("当前版本")).toBeInTheDocument();
    expect(screen.getByTestId("dialog-module-pending")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("dialog-module-pending")).not.toBeInTheDocument());

    await act(async () => {
      moduleGate.release();
      await moduleGate.promise;
    });
    expect(screen.queryByTestId("system-update-real-content")).not.toBeInTheDocument();

    await user.click(trigger);
    expect(await screen.findByTestId("system-update-real-content")).toBeInTheDocument();
    expect(screen.queryByTestId("dialog-module-pending")).not.toBeInTheDocument();
  });
});
