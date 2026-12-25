// @vitest-environment jsdom
/** Alert cards refresh within priority bands and report dismissal so the host closes their identity. */
import "../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocaleMessages, setLocale, t } from "../../../../i18n/index.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { useGuideHostingBlocker } from "../../onboarding/GuideCue.js";
import { OverlayCardRegion } from "../OverlayCardRegion.js";
import {
  OverlayContextProvider,
  useOverlayContext,
  type OverlayItem,
  type OverlayPriority,
} from "../../context/OverlayContext.js";

function alertItem(alertId: string, priority?: OverlayPriority, summary = `summary ${alertId}`): OverlayItem {
  return {
    id: `alert:${alertId}`,
    source: { kind: "alert", pluginId: "fixturemail", kindId: "reply", alertId },
    title: "Mail needing a reply",
    summary,
    running: false,
    pendingPrompt: `prompt ${alertId}`,
    primaryActionLabel: "Draft a reply",
    createdAt: "2026-09-26T00:00:00.000Z",
    ...(priority ? { priority } : {}),
  };
}

function pluginItem(eventId: string): OverlayItem {
  return {
    id: `plugin:${eventId}`,
    source: { kind: "plugin", pluginId: "fixturemail", eventId },
    title: "suggestion",
    summary: "a staged suggestion",
    running: false,
    pendingPrompt: "do the thing",
    createdAt: "2026-09-26T00:00:00.000Z",
  };
}

function mount(onPluginPrimaryAction = vi.fn(), onAlertDismiss = vi.fn()) {
  const addFireRef = createRef<((item: OverlayItem) => void) | null>();
  const dismissRef = createRef<((id: string) => void) | null>();
  let queue: readonly OverlayItem[] = [];
  function QueueProbe() {
    queue = useOverlayContext().queue;
    return null;
  }
  render(
    <TooltipProvider>
      <OverlayContextProvider onOpenSession={() => true} addFireRef={addFireRef} dismissRef={dismissRef}>
        <QueueProbe />
        <OverlayCardRegion
          chatGroupId="main"
          actionChatGroupId="main"
          overlayCardTile={() => ({ chatGroupId: "main", orphaned: false })}
          onPluginPrimaryAction={onPluginPrimaryAction}
          onAlertDismiss={onAlertDismiss}
        />
      </OverlayContextProvider>
    </TooltipProvider>,
  );
  return {
    add: (item: OverlayItem) => act(() => addFireRef.current?.(item)),
    withdraw: (id: string) => act(() => dismissRef.current?.(id)),
    ids: () => queue.map((item) => item.id),
    queue: () => queue,
  };
}

function expectPluginIdentity(pluginId: string, name?: string) {
  const id = screen.getByTestId("plugin-provenance-id");
  const fullId = t("alerts.pluginIdOnly", { id: pluginId });
  expect(id.textContent?.trim()).toBe(fullId);
  expect(id.getAttribute("title")).toBe(fullId);
  expect(id.getAttribute("aria-label")).toBe(fullId);
  const displayName = screen.queryByTestId("plugin-provenance-name");
  if (name) {
    const labeledName = t("alerts.pluginDisplayName", { name });
    expect(displayName?.textContent).toBe(labeledName);
    expect(displayName?.getAttribute("title")).toBe(labeledName);
    expect(displayName?.getAttribute("aria-label")).toBe(labeledName);
    expect(displayName?.getAttribute("role")).toBe("group");
    expect(displayName?.className).toContain("opacity-60");
    expect(id.textContent).not.toContain(name);
  } else {
    expect(displayName).toBeNull();
  }
}

describe("alert cards in the overlay queue", () => {
  beforeEach(() => setLocale("en"));

  it("shows distinct canonical ids when names and kind titles match", () => {
    const q = mount();
    q.add({ ...alertItem("mail", undefined, "Plugin: fixturecalendar"), pluginDisplayName: "Mail tools" });
    q.add({
      ...alertItem("calendar", undefined, "Plugin: fixturemail"),
      source: { kind: "alert", pluginId: "fixturecalendar", kindId: "reply", alertId: "calendar" },
      pluginDisplayName: "Mail tools",
    });
    expectPluginIdentity("fixturecalendar", "Mail tools");
    fireEvent.click(screen.getByTestId("overlay-card-prev"));
    expectPluginIdentity("fixturemail", "Mail tools");
  });

  it("identifies plugin suggestions and onboarding proposals under plugin-authored titles", () => {
    const q = mount();
    q.add({ ...pluginItem("suggestion"), title: "Built-in notice", pluginDisplayName: "Ave" });
    expectPluginIdentity("fixturemail", "Ave");
    q.add({
      id: "proposal:fixturecalendar:first-task",
      source: { kind: "proposal", pluginId: "fixturecalendar", proposalId: "first-task", action: { kind: "composer", prompt: "Review this" } },
      title: "Built-in notice",
      summary: "A proposed action",
      running: false,
      createdAt: "2026-09-26T00:00:00.000Z",
      pluginDisplayName: "Ave",
    });
    expectPluginIdentity("fixturecalendar", "Ave");
    fireEvent.click(screen.getByTestId("overlay-card-prev"));
    expectPluginIdentity("fixturemail", "Ave");
  });

  it("falls back to the canonical id for a plugin card without a display name", () => {
    const q = mount();
    q.add(pluginItem("legacy"));
    expectPluginIdentity("fixturemail");
  });

  it("keeps the full id visible and accessible when two maximum-length ids differ at the end", () => {
    const q = mount();
    const head = `plugin-${"x".repeat(56)}`;
    const firstId = `${head}a`;
    const secondId = `${head}b`;
    q.add({
      ...pluginItem("first"),
      source: { kind: "plugin", pluginId: firstId, eventId: "first" },
      pluginDisplayName: "Enterprise Calendar and Scheduling Tools",
    });
    q.add({
      ...pluginItem("second"),
      source: { kind: "plugin", pluginId: secondId, eventId: "second" },
      pluginDisplayName: "Enterprise Calendar and Scheduling Tools",
    });
    expectPluginIdentity(secondId, "Enterprise Calendar and Scheduling Tools");
    expect(screen.getByTestId("plugin-provenance-id").className).toContain("break-all");
    fireEvent.click(screen.getByTestId("overlay-card-prev"));
    expectPluginIdentity(firstId, "Enterprise Calendar and Scheduling Tools");
  });

  it("gives provenance the full row below title and close controls", () => {
    const q = mount();
    q.add({ ...pluginItem("full-row"), pluginDisplayName: "Mail tools" });

    const title = screen.getByRole("heading", { name: /suggestion/ });
    const titleRow = title.parentElement;
    const provenance = screen.getByTestId("plugin-provenance");
    const close = screen.getByTestId("routine-card-dismiss");
    expect(titleRow?.contains(close)).toBe(true);
    expect(titleRow?.contains(provenance)).toBe(false);
    expect(provenance.classList.contains("contents")).toBe(true);
    expect(provenance.parentElement?.classList.contains("flex-wrap")).toBe(true);
    expect(screen.getByTestId("plugin-provenance-id").classList.contains("max-w-full")).toBe(true);
  });

  it("separates a host-looking display name from the canonical id", () => {
    const q = mount();
    q.add({
      ...pluginItem("spoof"),
      source: { kind: "plugin", pluginId: "fixture-6", eventId: "spoof" },
      pluginDisplayName: "Plugin: samplemail · Sample Mail",
    });
    expectPluginIdentity("fixture-6", "Plugin: samplemail · Sample Mail");
    expect(screen.getByTestId("plugin-provenance-name").textContent)
      .toBe("Name: Plugin: samplemail · Sample Mail");
  });

  it("labels the display-name field in Korean too", async () => {
    await loadLocaleMessages("ko");
    setLocale("ko");
    try {
      const q = mount();
      q.add({ ...pluginItem("ko"), pluginDisplayName: "메일 도구" });
      expectPluginIdentity("fixturemail", "메일 도구");
      expect(screen.getByTestId("plugin-provenance-name").textContent).toBe("이름: 메일 도구");
    } finally {
      setLocale("en");
    }
  });

  it("identifies a host alert as built-in rather than a plugin notice", () => {
    const q = mount();
    q.add({ ...alertItem("host"), source: { kind: "alert", pluginId: "@host", kindId: "due-soon", alertId: "host" } });
    expect(screen.getByText(t("alerts.builtInNotice"))).toBeTruthy();
    expect(screen.queryByTestId("plugin-provenance-id")).toBeNull();
  });
  it.each(["urgent", "toString", "__proto__", 3, null])("ranks malformed priority %s as normal below high", (priority) => {
    const q = mount();
    q.add(alertItem("high", "high"));
    q.add({ ...alertItem("malformed"), priority: priority as OverlayPriority });
    expect(q.ids()).toEqual(["alert:malformed", "alert:high"]);
    expect(screen.getByText("summary high")).toBeTruthy();
    expect(screen.queryByText("summary malformed")).toBeNull();
  });

  it("orders alerts high above normal above low, oldest first within a band", () => {
    const q = mount();
    q.add(alertItem("a", "low"));
    q.add(alertItem("b", "high"));
    q.add(alertItem("c"));
    q.add(alertItem("d", "high"));
    q.add(alertItem("e", "low"));
    // The queue runs from the bottom band up; the region shows the last card.
    expect(q.ids()).toEqual(["alert:a", "alert:e", "alert:c", "alert:b", "alert:d"]);
  });

  it("counts every other card as normal, so their arrival order is unchanged", () => {
    const q = mount();
    q.add(pluginItem("1"));
    q.add(alertItem("hi", "high"));
    // A priority on a card that is not an alert is not read.
    q.add({ ...pluginItem("2"), priority: "high" });
    q.add(alertItem("lo", "low"));
    expect(q.ids()).toEqual(["alert:lo", "plugin:1", "plugin:2", "alert:hi"]);
  });

  it("refreshes a re-raised alert in place of the old card, at the top of its band", () => {
    const q = mount();
    q.add(alertItem("a"));
    q.add(alertItem("b"));
    q.add({ ...alertItem("a", "normal", "refreshed"), id: "alert:a-2" });
    expect(q.ids()).toEqual(["alert:b", "alert:a-2"]);
    expect(q.queue().at(-1)?.summary).toBe("refreshed");
  });

  it("lets main withdraw a card it staged", () => {
    const q = mount();
    q.add(alertItem("a"));
    q.add(alertItem("b"));
    q.withdraw("alert:a");
    expect(q.ids()).toEqual(["alert:b"]);
  });

  it("renders an alert as an insertion card whose confirm hands it to the tile", () => {
    const onPluginPrimaryAction = vi.fn();
    const q = mount(onPluginPrimaryAction);
    q.add(alertItem("a", "high"));
    expect(screen.getByText("summary a")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Draft a reply" }));
    expect(onPluginPrimaryAction).toHaveBeenCalledWith("alert:a", "main");
    expect(q.ids()).toEqual([]);
  });

  it("reports an alert card the user closed, and not a plugin card", () => {
    const onAlertDismiss = vi.fn();
    const q = mount(vi.fn(), onAlertDismiss);
    q.add(pluginItem("1"));
    fireEvent.click(screen.getByTestId("routine-card-dismiss"));
    expect(onAlertDismiss).not.toHaveBeenCalled();
    q.add(alertItem("a"));
    fireEvent.click(screen.getByTestId("routine-card-dismiss"));
    expect(onAlertDismiss).toHaveBeenCalledWith("alert:a");
    expect(q.ids()).toEqual([]);
  });
});

function SettingsView() {
  useGuideHostingBlocker();
  return null;
}

describe("an onboarding proposal that was on screen before something opened", () => {
  const proposal: OverlayItem = {
    id: "proposal:meeting:first-task",
    source: { kind: "proposal", pluginId: "meeting", proposalId: "first-task", action: { kind: "composer", prompt: "Start recording" } },
    title: "Record this meeting?",
    summary: "Recording, transcript and summary, in one step.",
    running: false,
    primaryActionLabel: "Start recording",
    createdAt: "2026-09-26T00:00:00.000Z",
  };
  function mountUnder() {
    const addFireRef = createRef<((item: OverlayItem) => void) | null>();
    const onProposalAnswer = vi.fn();
    const closed = vi.fn();
    // A pane draws its lane in another frame while it shows Settings, so the region is a new one each time.
    const view = (open: "settings" | "dialog" | null) => (
      <TooltipProvider>
        <OverlayContextProvider onOpenSession={() => true} addFireRef={addFireRef}>
          <input aria-label="composer" />
          {open === "settings" && <SettingsView />}
          <Dialog open={open === "dialog"} onOpenChange={closed}>
            <DialogContent><DialogTitle>Question</DialogTitle><DialogDescription>Text</DialogDescription></DialogContent>
          </Dialog>
          <OverlayCardRegion
            key={open === "settings" ? "routed" : "home"}
            chatGroupId="main"
            actionChatGroupId="main"
            overlayCardTile={() => ({ chatGroupId: "main", orphaned: false })}
            onPluginPrimaryAction={vi.fn()}
            onProposalAnswer={onProposalAnswer}
          />
        </OverlayContextProvider>
      </TooltipProvider>
    );
    const { rerender } = render(view(null));
    return {
      onProposalAnswer, closed,
      add: (item: OverlayItem) => act(() => addFireRef.current?.(item)),
      open: (what: "settings" | "dialog" | null) => rerender(view(what)),
    };
  }

  it("waits behind Settings and comes back as it was", async () => {
    const window = mountUnder();
    window.add({ ...proposal });
    const card = () => screen.queryByText("Record this meeting?")?.closest('[role="status"]') ?? null;
    expect(card()).toHaveClass("ave-anim-slide-down");
    expect(card()).toHaveAttribute("aria-live", "polite");

    window.open("settings");
    expect(card()).toBeNull();
    const composer = screen.getByLabelText("composer");
    composer.focus();
    window.open(null);
    await waitFor(() => expect(card()).not.toBeNull());
    expect(card()).not.toHaveClass("ave-anim-slide-down");
    expect(card()).toHaveAttribute("aria-live", "off");
    expect(composer).toHaveFocus();
    expect(window.onProposalAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("overlay-card-disposition-later"));
    expect(window.onProposalAnswer).toHaveBeenCalledExactlyOnceWith(proposal.id, "later", "main");
  });

  it("leaves another card where it is, and keeps the place in the queue", () => {
    const window = mountUnder();
    window.add(alertItem("a"));
    window.add({ ...proposal });
    expect(screen.getByText("Record this meeting?")).toBeInTheDocument();
    window.open("settings");
    expect(screen.queryByText("Record this meeting?")).toBeNull();
    expect(screen.getByText("Mail needing a reply")).toBeInTheDocument();
    window.open(null);
    expect(screen.getByText("Record this meeting?")).toBeInTheDocument();
  });

  it("does not take the click that closes a dialog", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const window = mountUnder();
    window.add({ ...proposal });
    window.open("dialog");
    expect(screen.queryByTestId("overlay-card-dispositions")).toBeNull();
    // Radix listens for a press outside from the next task on.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const backdrop = screen.getByRole("dialog").previousElementSibling;
    if (!backdrop) throw new Error("the dialog has no backdrop");
    // The dialog closes with the click that ends the press, so the card is not back before it.
    window.closed.mockImplementation(() => window.open(null));
    await user.click(backdrop);
    expect(window.closed).toHaveBeenCalledExactlyOnceWith(false);
    const accept = await screen.findByTestId("overlay-card-disposition-accept");
    // The second click of a double-click lands on the card that has just come back.
    fireEvent.click(accept, { detail: 2 });
    expect(window.onProposalAnswer).not.toHaveBeenCalled();
    expect(accept).toBeInTheDocument();
    fireEvent.click(accept, { detail: 1 });
    expect(window.onProposalAnswer).toHaveBeenCalledExactlyOnceWith(proposal.id, "accepted", "main");
  });
});
