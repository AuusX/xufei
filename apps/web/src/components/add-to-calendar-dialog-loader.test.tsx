import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { assertDateOnly } from "@/lib/time/date-only";
import type { Subscription } from "@/types/subscription";
import { AddToCalendarDialog } from "./add-to-calendar-dialog";

const moduleGate = vi.hoisted(() => {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
});

vi.mock("@/components/add-to-calendar-dialog-content", async () => {
  await moduleGate.promise;
  return {
    SubscriptionCalendarDialogContent: () => (
      <div data-testid="calendar-dialog-real-content">真实日历内容</div>
    ),
  };
});

const subscription: Subscription = {
  id: "sub-1",
  name: "Fastmail",
  logo: undefined,
  price: "5",
  currency: "USD",
  billingCycle: "monthly",
  customDays: undefined,
  customCycleUnit: undefined,
  oneTimeTermCount: undefined,
  oneTimeTermUnit: undefined,
  category: "productivity",
  status: "active",
  paymentMethod: undefined,
  startDate: assertDateOnly("2026-05-15"),
  nextBillingDate: assertDateOnly("2026-06-15"),
  autoRenew: false,
  autoCalculateNextBillingDate: true,
  trialEndDate: undefined,
  website: undefined,
  notes: undefined,
  tags: [],
  reminderDays: 7,
  repeatReminderEnabled: false,
  repeatReminderInterval: "1h",
  repeatReminderWindow: "72h",
  extra: {},
  pinned: false,
  publicHidden: false,
};

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开日历</button>
      <AddToCalendarDialog
        open={open}
        onOpenChange={setOpen}
        subscription={subscription}
        loadingPreview={subscription}
      />
    </>
  );
}

describe("AddToCalendarDialog lazy loader", () => {
  it("renders synchronous loading scaffold while module loads and reuses cached module on reopen", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const dialog = screen.getByRole("dialog", { name: "添加到日历" });
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("subscription-calendar-data-loading")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await act(async () => {
      moduleGate.release();
      await moduleGate.promise;
    });
    expect(screen.queryByTestId("calendar-dialog-real-content")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "打开日历" }));
    expect(await screen.findByTestId("calendar-dialog-real-content")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "添加到日历" })).not.toHaveAttribute("aria-busy");
    expect(screen.queryByTestId("subscription-calendar-data-loading")).not.toBeInTheDocument();
  });
});
