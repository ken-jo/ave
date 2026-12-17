import { setContainerWidths, triggerIntersection } from "../../../../test/renderer/setup.js";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApprovalDock, ApprovalLaneCard } from "../components/permissions/ApprovalDock.js";
import { FloatingRightLane } from "../components/FloatingRightLane.js";
import { ApprovalHelpContext } from "../onboarding/approval-help-context.js";
import { OnboardingSurfaceVisibilityContext, registerOpenModal } from "../../../components/ui/modal-presence.js";
import type { ApprovalRequest } from "../types.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import type { AutoTipClaimOutcome } from "../onboarding/auto-tip.js";
import { TEST_IDS } from "../../../shared/test-ids.js";

function request(id: string): ApprovalRequest {
  return {
    id, category: "tool", kind: "tool", toolName: "edit_file", toolCategory: "write", source: "builtin",
    args: { path: "/workspace/project/a.txt" }, reason: "Review edit", createdAt: 1, requireExplicit: false,
    reviewerVerdict: { level: "medium", reason: "Review edit" }, sessionId: "side-session",
    persistentAllowAllowed: true, exactRecordAllowed: true, persistentApprovalCwd: "/workspace/project",
  };
}

const helpExpanded = (scope: HTMLElement) => within(scope).getByTestId("approval-help-toggle").getAttribute("aria-expanded");

beforeEach(() => { vi.spyOn(document, "hasFocus").mockReturnValue(true); });
afterEach(() => { cleanup(); setContainerWidths({ canvasWidth: Infinity }); vi.restoreAllMocks(); });

describe("approval help on docked and lane cards", () => {
  it("opens by itself on a visible side-chat dock, and not on a hidden one", async () => {
    const claim = vi.fn(async () => ({ token: "approval-help-token" }));
    const { unmount } = render(
      <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
        <OnboardingSurfaceVisibilityContext.Provider value={false}>
          <ApprovalDock conversationLabel="Side chat" queue={[request("side-hidden")]} onDecide={vi.fn()} />
        </OnboardingSurfaceVisibilityContext.Provider>
      </ApprovalHelpContext.Provider>,
    );
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("false");
    expect(claim).not.toHaveBeenCalled();
    unmount();

    render(
      <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
        <ApprovalDock conversationLabel="Side chat" queue={[request("side-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).toHaveBeenCalledExactlyOnceWith("approval-card-v1");
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("true"));
  });

  it("opens by itself on a visible lane card only, and never inside a hidden retained pane", async () => {
    const claim = vi.fn(async () => ({ token: "approval-help-token" }));
    const retained = render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-retained")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    retained.unmount();
    expect(claim).not.toHaveBeenCalled();

    render(
      <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).toHaveBeenCalledExactlyOnceWith("approval-card-v1");
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
  });

  it("waits behind an open modal and opens once it closes", async () => {
    const claim = vi.fn(async () => ({ token: "approval-help-token" }));
    const release = registerOpenModal();
    render(
      <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-behind-modal")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).not.toHaveBeenCalled();
    act(() => release());
    expect(claim).toHaveBeenCalledExactlyOnceWith("approval-card-v1");
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
  });

  it("claims the lesson once when a hidden document becomes visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const claim = vi.fn(async () => ({ token: "approval-help-token" }));
      render(
        <ApprovalHelpContext.Provider value={{ claim, ackShown: () => {}, release: () => {}, revision: 0 }}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("hidden-window")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>,
      );
      const lane = screen.getByTestId(TEST_IDS.approvalLaneCard);
      expect(claim).not.toHaveBeenCalled();
      expect(helpExpanded(lane)).toBe("false");
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(helpExpanded(lane)).toBe("true"));
      fireEvent(document, new Event("visibilitychange"));
      expect(claim).toHaveBeenCalledExactlyOnceWith("approval-card-v1");
    } finally {
      visibility.mockRestore();
    }
  });

  it("releases a pending claim when the pane hides before the help can paint", async () => {
    const pending = deferred<AutoTipClaimOutcome>();
    const claim = vi.fn(() => pending.promise);
    const release = vi.fn(async (_token: string) => {});
    const ack = vi.fn(async (_token: string) => {});
    const guide = { claim, release, ackShown: ack, revision: 0 };
    const pane = (visible: boolean) => (
      <OnboardingSurfaceVisibilityContext.Provider value={visible}>
        <ApprovalHelpContext.Provider value={guide}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("pending-pane")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </OnboardingSurfaceVisibilityContext.Provider>
    );
    const { rerender } = render(pane(true));
    expect(claim).toHaveBeenCalledOnce();
    rerender(pane(false));
    await act(async () => pending.resolve({ token: "approval-help-token" }));
    expect(release).toHaveBeenCalledWith("approval-help-token");
    expect(ack).not.toHaveBeenCalled();
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("false");
  });

  it.each(["document hidden", "card closed", "pane switched"] as const)(
    "releases an expansion outside the viewport when the %s", async (abandonment) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const claim = vi.fn(async () => ({ token: "approval-help-token" }));
      const release = vi.fn(async (_token: string) => {});
      const ack = vi.fn(async (_token: string) => {});
      const queue = [request("abandoned")];
      const pane = (visible = true, cards = queue) => (
        <OnboardingSurfaceVisibilityContext.Provider value={visible}>
          <ApprovalHelpContext.Provider value={{ claim, release, ackShown: ack, revision: 0 }}>
            <ApprovalLaneCard conversationLabel="Host request" queue={cards} onDecide={vi.fn()} />
          </ApprovalHelpContext.Provider>
        </OnboardingSurfaceVisibilityContext.Provider>
      );
      try {
        const { rerender, unmount } = render(pane());
        const help = await screen.findByTestId("approval-help");
        expect(ack).not.toHaveBeenCalled();

        if (abandonment === "document hidden") {
          visibility.mockReturnValue("hidden");
          fireEvent(document, new Event("visibilitychange"));
        } else {
          rerender(abandonment === "pane switched" ? pane(false) : pane(true, []));
        }
        const opening = within(help).getByTestId("approval-help-why");
        assert(opening);
        act(() => { expect(triggerIntersection(opening)).toBe(0); });
        expect(release).toHaveBeenCalledExactlyOnceWith("approval-help-token");
        expect(ack).not.toHaveBeenCalled();
        unmount();

        visibility.mockReturnValue("visible");
        render(pane(true, [request("next-visible")]));
        const nextHelp = await screen.findByTestId("approval-help");
        expect(ack).not.toHaveBeenCalled();
        const nextOpening = within(nextHelp).getByTestId("approval-help-why");
        assert(nextOpening);
        act(() => { triggerIntersection(nextOpening); });
        await waitFor(() => expect(ack).toHaveBeenCalledExactlyOnceWith("approval-help-token"));
      } finally {
        visibility.mockRestore();
      }
    },
  );

  it("scrolls a clipped reason into view and acknowledges only when both observers see it", async () => {
    const claim = vi.fn(async () => ({ token: "approval-help-token" }));
    const ack = vi.fn(async (_token: string) => {});
    const release = vi.fn(async (_token: string) => {});
    const scrolledCard = () => screen.queryByTestId("approval-help")?.closest("section.overflow-y-auto");
    const measure = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const scrollSection = scrolledCard();
      if (this === scrollSection) return new DOMRect(0, 328.11, 400, 200);
      if (this.dataset.testid === "approval-action-primary" && scrollSection) {
        return new DOMRect(0, 420 - scrollSection.scrollTop, 400, 48);
      }
      if (this.dataset.testid === "approval-help-why" && scrollSection) {
        return new DOMRect(0, 566.74 - scrollSection.scrollTop, 400, 34);
      }
      return measure.call(this);
    });
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")?.get;
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return this === scrolledCard() ? 200 : clientHeight?.call(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this === scrolledCard() ? 300 : 0;
    });
    render(
      <ApprovalHelpContext.Provider value={{ claim, release, ackShown: ack, revision: 0 }}>
        <ApprovalDock conversationLabel="Long command" queue={[{
          ...request("long-evidence"), toolName: "bash", toolCategory: "shell",
          args: { command: "echo line\n".repeat(150) },
        }]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    const focus = document.activeElement;
    const windowScrollY = window.scrollY;
    const help = await screen.findByTestId("approval-help");
    const scrollSection = help.closest("section.overflow-y-auto");
    const opening = within(help).getByTestId("approval-help-why");
    assert(scrollSection instanceof HTMLElement);
    assert(opening);
    expect(screen.getByTestId("approval-action-primary").textContent?.length).toBeGreaterThan(1000);
    expect(566.74).toBeGreaterThan(scrollSection.getBoundingClientRect().bottom);
    expect(opening.getBoundingClientRect().bottom).toBeLessThanOrEqual(scrollSection.getBoundingClientRect().bottom);
    const deliverRatios = (cardRatio: number, viewportRatio: number) => {
      act(() => {
        expect(triggerIntersection(opening, cardRatio, scrollSection)).toBe(1);
        expect(triggerIntersection(opening, viewportRatio, null)).toBe(1);
      });
    };
    for (const [cardRatio, viewportRatio] of [[0.49, 0.5], [0.5, 0.49]] as const) {
      deliverRatios(cardRatio, viewportRatio);
      await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
      expect(ack).not.toHaveBeenCalled();
    }
    deliverRatios(0.5, 0.5);
    await waitFor(() => expect(ack).toHaveBeenCalledExactlyOnceWith("approval-help-token"));
    act(() => { triggerIntersection(opening); });
    expect(ack).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(window.scrollY).toBe(windowScrollY);
    expect(document.activeElement).toBe(focus);
  });

  it.each([
    { label: "already visible", dockHeight: 371, footerHeight: 25, commandTop: 288.1, reasonTop: 549.7, reasonHeight: 17.1, expectedOffset: 0 },
    { label: "outer scroll", dockHeight: 371, footerHeight: 25, commandTop: 288.1, reasonTop: 614, reasonHeight: 17.1, expectedOffset: 40 },
    { label: "native rounding at a 45.5 px clamp", dockTop: 232.53125, dockHeight: 371, footerHeight: 25, commandTop: 278.03125, reasonTop: 560.25, reasonHeight: 91, expectedOffset: 45 },
    { label: "reason covered by the footer", dockHeight: 371, footerHeight: 60, commandTop: 288.1, reasonTop: 600, reasonHeight: 17.1, expectedOffset: null },
    { label: "tiny dock", dockHeight: 245, footerHeight: 25, commandTop: 288.1, reasonTop: 549.7, reasonHeight: 17.1, expectedOffset: null },
  ])("reveals Help in the nested dock only when it fits ($label)", async ({ dockTop = 245.4, dockHeight, footerHeight, commandTop, reasonTop, reasonHeight, expectedOffset }) => {
    const claim = vi.fn(async () => ({ token: "nested-dock-help" }));
    const ackShown = vi.fn();
    const dock = () => screen.queryByTestId(TEST_IDS.approvalDock);
    const body = () => dock()?.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > section');
    const footer = () => dock()?.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > footer');
    const evidenceHeight = () => body()?.classList.contains("overflow-y-auto") ? Math.min(250, dockHeight - 121) : 420;
    const footerTop = dockTop + dockHeight - footerHeight;
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(776);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const dockOffset = dock()?.scrollTop ?? 0;
      const offset = dockOffset + (body()?.scrollTop ?? 0);
      if (this === dock()) return new DOMRect(0, dockTop, 400, dockHeight);
      if (this === body()) return new DOMRect(0, 277.6 - dockOffset, 400, evidenceHeight());
      if (this === footer()) return new DOMRect(0, footerTop, 400, footerHeight);
      if (this.dataset.testid === "conversation-scrollport") return new DOMRect(0, 77, 400, 690);
      if (this.dataset.testid === "approval-action-primary") return new DOMRect(0, commandTop - offset, 400, 28);
      if (this.dataset.testid === "approval-help-why") return new DOMRect(0, reasonTop - offset, 400, reasonHeight);
      return new DOMRect();
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return this.getBoundingClientRect().height;
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      if (this === body()) return 420;
      return this === dock() && evidenceHeight() === 420 ? 541 : this.clientHeight;
    });

    render(
      <div data-testid="conversation-scrollport" style={{ overflowY: "hidden" }}>
        <button type="button">Conversation</button>
        <ApprovalHelpContext.Provider value={{ claim, release: vi.fn(), ackShown, revision: 0 }}>
          <ApprovalDock conversationLabel="Conversation" queue={[{
            ...request("nested-dock"), toolName: "bash", toolCategory: "shell", args: { command: "echo line" },
          }]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </div>,
    );
    const outer = dock();
    const evidence = body();
    assert(outer && evidence);
    let dockOffset = 0;
    Object.defineProperty(outer, "scrollTop", {
      get: () => dockOffset,
      set: (value: number) => { dockOffset = Math.round(value); },
    });
    outer.style.overflowY = "auto";
    const conversation = screen.getByTestId("conversation-scrollport");
    const focus = screen.getByRole("button", { name: "Conversation" });
    focus.focus();
    conversation.scrollTop = 42;
    const windowScrollY = window.scrollY;
    const reason = await screen.findByTestId("approval-help-why");
    const command = within(evidence).getByTestId("approval-action-primary");
    const visibleRatio = (...clips: DOMRect[]) => {
      const { top, bottom, height } = reason.getBoundingClientRect();
      return Math.max(0, Math.min(bottom, ...clips.map((clip) => clip.bottom)) -
        Math.max(top, ...clips.map((clip) => clip.top))) / height;
    };
    const root = evidence.classList.contains("overflow-y-auto") ? evidence : outer;
    const rootRatio = visibleRatio(root.getBoundingClientRect(), evidence.getBoundingClientRect());
    const windowRatio = visibleRatio(root.getBoundingClientRect(), evidence.getBoundingClientRect(),
      outer.getBoundingClientRect(), conversation.getBoundingClientRect(), new DOMRect(0, 0, 1250, window.innerHeight));
    expect(evidence.scrollTop).toBe(0);
    act(() => {
      expect(triggerIntersection(reason, rootRatio, root)).toBe(1);
      expect(triggerIntersection(reason, windowRatio, null)).toBe(1);
    });
    expect(ackShown).not.toHaveBeenCalled();
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    if (expectedOffset !== null) {
      expect(ackShown).toHaveBeenCalledExactlyOnceWith("nested-dock-help");
      expect(root).toBe(outer);
      expect(visibleRatio(root.getBoundingClientRect(), new DOMRect(0, 0, 1250, footerTop))).toBeGreaterThanOrEqual(0.5);
      expect(outer.scrollTop).toBe(expectedOffset);
    } else {
      if (dockHeight === 245) expect(windowRatio).toBe(0);
      else expect(windowRatio).toBeGreaterThanOrEqual(0.5);
      expect(ackShown).not.toHaveBeenCalled();
      expect(outer.scrollTop).toBe(0);
    }
    const { top, bottom } = command.getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(Math.max(root.getBoundingClientRect().top, outer.getBoundingClientRect().top));
    expect(bottom).toBeLessThanOrEqual(Math.min(root.getBoundingClientRect().bottom, outer.getBoundingClientRect().bottom));
    if (root === outer) expect(bottom).toBeLessThanOrEqual(footerTop);
    expect(claim).toHaveBeenCalledOnce();
    expect(conversation.scrollTop).toBe(42);
    expect(window.scrollY).toBe(windowScrollY);
    expect(document.activeElement).toBe(focus);
  });

  it.each([
    "clipped reason", "ack", "ancestor moves", "wheel then ancestor moves", "scrollTop changes then ancestor moves", "close",
    "dock wheel then ancestor moves", "dock scroll then ancestor moves", "composer keydown then ancestor moves", "attention loss",
    "dock scroll pending at attention loss",
  ])("preserves short-dock Help behavior when the scenario is %s", async (scenario) => {
    const claim = vi.fn(async () => ({ token: "short-dock-help" }));
    const ackShown = vi.fn();
    const release = vi.fn();
    const observeResize = vi.spyOn(ResizeObserver.prototype, "observe");
    const disconnectResize = vi.spyOn(ResizeObserver.prototype, "disconnect");
    const addListener = vi.spyOn(HTMLElement.prototype, "addEventListener");
    const removeListener = vi.spyOn(HTMLElement.prototype, "removeEventListener");
    let reasonTop = scenario === "clipped reason" ? 428 : 400;
    let dockTop = 328;
    const dockBottom = 408;
    const dock = () => screen.queryByTestId(TEST_IDS.approvalDock);
    const body = () => dock()?.querySelector<HTMLElement>('[data-testid="tool-approval-card"] > section');
    const pane = () => screen.queryByTestId("conversation-scrollport");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const offset = body()?.scrollTop ?? 0;
      if (this === dock()) return new DOMRect(0, dockTop, 400, dockBottom - dockTop);
      if (this === body()) return new DOMRect(0, 328, 400, 82);
      if (this === pane()) return new DOMRect(0, 300, 400, 200);
      if (this.dataset.testid === "approval-action-primary") return new DOMRect(0, 336 - offset, 400, 16);
      if (this.dataset.testid === "approval-help-why") return new DOMRect(0, reasonTop - offset, 400, 32);
      return new DOMRect();
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      return this === body() ? 82 : this === dock() ? dockBottom - dockTop : this === pane() ? 200 : 0;
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this === body() ? 160 : this === dock() ? 150 : 0;
    });
    render(
      <div data-testid="conversation-scrollport" style={{ overflowY: "hidden" }}>
        <textarea aria-label="Composer" />
        <ApprovalHelpContext.Provider value={{ claim, release, ackShown, revision: 0 }}>
          <ApprovalDock conversationLabel="Short split pane" queue={[{
            ...request("short-dock"), toolName: "bash", toolCategory: "shell",
            args: { command: "echo line" },
          }]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </div>,
    );
    const outer = dock();
    const evidence = body();
    assert(outer && evidence);
    outer.style.overflowY = "auto";
    const conversation = screen.getByTestId("conversation-scrollport");
    conversation.scrollTop = 42;
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    const windowScrollY = window.scrollY;
    const reason = await screen.findByTestId("approval-help-why");
    const command = within(evidence).getByTestId("approval-action-primary");
    const visibleTop = Math.max(evidence.getBoundingClientRect().top, outer.getBoundingClientRect().top);
    const visibleBottom = Math.min(evidence.getBoundingClientRect().bottom, outer.getBoundingClientRect().bottom);
    expect(command.getBoundingClientRect().top).toBeGreaterThanOrEqual(visibleTop);
    expect(command.getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom);
    expect(evidence.scrollTop).toBe(scenario === "clipped reason" ? 0 : 8);
    expect(outer.scrollTop).toBe(0);
    expect(conversation.scrollTop).toBe(42);
    expect(window.scrollY).toBe(windowScrollY);
    expect(document.activeElement).toBe(composer);

    const losesAttention = scenario.endsWith("attention loss");
    if (losesAttention) {
      const dockScrollPending = scenario === "dock scroll pending at attention loss";
      const expectedOffset = dockScrollPending ? 8 : 0;
      if (dockScrollPending) outer.scrollTop = 1;
      release.mockImplementation(() => expect(evidence.scrollTop).toBe(expectedOffset));
      vi.mocked(document.hasFocus).mockReturnValue(false);
      fireEvent.blur(window);
      expect(evidence.scrollTop).toBe(expectedOffset);
      expect(helpExpanded(outer)).toBe("false");
      expect(release).toHaveBeenCalledExactlyOnceWith("short-dock-help");
      expect(ackShown).not.toHaveBeenCalled();
    } else if (scenario.endsWith("ancestor moves")) {
      if (scenario === "wheel then ancestor moves") fireEvent.wheel(evidence, { deltaY: 1 });
      if (scenario === "scrollTop changes then ancestor moves") evidence.scrollTop = 9;
      if (scenario === "dock wheel then ancestor moves") fireEvent.wheel(outer, { deltaY: 1 });
      if (scenario === "dock scroll then ancestor moves") {
        outer.scrollTop = 1;
        fireEvent.scroll(outer);
      }
      if (scenario === "composer keydown then ancestor moves") fireEvent.keyDown(composer, { key: "a" });
      const shouldRestore = scenario === "ancestor moves" || scenario === "composer keydown then ancestor moves";
      const userOffset = scenario === "scrollTop changes then ancestor moves" ? 9 : 8;
      dockTop = 332;
      act(() => { triggerIntersection(command, (command.getBoundingClientRect().bottom - dockTop) / 16, null); });
      if (shouldRestore) {
        expect(evidence.scrollTop).toBe(0);
        expect(command.getBoundingClientRect().top).toBeGreaterThanOrEqual(dockTop);
        expect(command.getBoundingClientRect().bottom).toBeLessThanOrEqual(dockBottom);
      } else {
        expect(evidence.scrollTop).toBe(userOffset);
      }
      act(() => {
        const { top, bottom, height } = reason.getBoundingClientRect();
        triggerIntersection(reason, (Math.min(bottom, 410) - Math.max(top, 328)) / height, evidence);
        triggerIntersection(reason, (Math.min(bottom, dockBottom) - Math.max(top, dockTop)) / height, null);
      });
      await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
      expect(ackShown).not.toHaveBeenCalled();
      if (!shouldRestore) {
        // The next layout would let Help reveal half the reason by scrolling back to 4.
        reasonTop = 396;
        fireEvent(window, new Event("resize"));
        expect(evidence.scrollTop).toBe(userOffset);
      }
      return;
    } else if (scenario === "close") {
      fireEvent.click(within(outer).getByTestId("approval-help-toggle"));
      expect(evidence.scrollTop).toBe(0);
    } else {
      const { top, bottom, height } = reason.getBoundingClientRect();
      const visibleRatio = (clipBottom: number) => Math.max(0, Math.min(bottom, clipBottom) - Math.max(top, visibleTop)) / height;
      const windowRatio = visibleRatio(visibleBottom);
      expect(windowRatio).toBe(scenario === "clipped reason" ? 0 : 0.5);
      act(() => {
        expect(triggerIntersection(reason, visibleRatio(evidence.getBoundingClientRect().bottom), evidence)).toBe(1);
        expect(triggerIntersection(reason, windowRatio, null)).toBe(1);
      });
      await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    }
    if (scenario !== "ack") {
      expect(ackShown).not.toHaveBeenCalled();
    } else {
      expect(ackShown).toHaveBeenCalledExactlyOnceWith("short-dock-help");
    }
    expect(claim).toHaveBeenCalledOnce();
    if (scenario === "ack" || scenario === "close" || losesAttention) {
      const resizeIndex = observeResize.mock.calls.findIndex(([target]) => target === reason);
      expect(resizeIndex).toBeGreaterThanOrEqual(0);
      expect(disconnectResize.mock.contexts).toContain(observeResize.mock.contexts[resizeIndex]);
      expect(triggerIntersection(reason, 1, evidence)).toBe(0);
      expect(triggerIntersection(reason, 1, null)).toBe(0);
      expect(triggerIntersection(command, 1, null)).toBe(0);
      for (const element of [evidence, outer, conversation]) {
        for (const event of ["wheel", "keydown", "pointerdown", "scroll"]) {
          const index = addListener.mock.calls.findIndex(([type], i) => type === event && addListener.mock.contexts[i] === element);
          expect(index).toBeGreaterThanOrEqual(0);
          const listener = addListener.mock.calls[index]?.[1];
          expect(removeListener.mock.calls.some(([type, callback, capture], i) => type === event && callback === listener &&
            Boolean(capture) === (event !== "scroll") && removeListener.mock.contexts[i] === element)).toBe(true);
        }
      }
    }
  });

  it.each(["lane clip", "pane clip", "resize"] as const)("reveals provisional Help after accounting for the %s", async (scenario) => {
    const claim = vi.fn(async () => ({ token: "narrow-lane-help" }));
    const ackShown = vi.fn();
    const lane = () => screen.queryByTestId("floating-right-lane");
    const card = () => screen.queryByTestId(TEST_IDS.approvalLaneCard);
    const body = () => card()?.querySelector<HTMLElement>("section.overflow-y-auto");
    const pane = () => screen.queryByTestId("conversation-scrollport");
    const paneClips = scenario === "pane clip";
    let narrow = scenario !== "resize";
    const measure = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const outer = card();
      if (paneClips && this === pane()) return new DOMRect(0, 290, 200, 155);
      if (this === lane()) return new DOMRect(0, 290, narrow ? 200 : 260, narrow ? 175 : 110);
      if (this === outer) return new DOMRect(0, 300, narrow ? 200 : 260, 200);
      if (this === body()) return new DOMRect(0, 340 - (outer?.scrollTop ?? 0), narrow ? 200 : 260, narrow ? 400 : 160);
      const offset = (outer?.scrollTop ?? 0) + (body()?.scrollTop ?? 0);
      if (this.dataset.testid === "approval-action-primary") {
        return new DOMRect(0, (narrow ? 352 : 384) - offset, narrow ? 200 : 260, 16);
      }
      if (this.dataset.testid === "approval-help-why") {
        return new DOMRect(0, (narrow ? 448 : 408) - offset, narrow ? 200 : 260, 34);
      }
      return measure.call(this);
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
      if (paneClips && this === pane()) return 155;
      return this === lane() ? (narrow ? 175 : 110) : this === card() ? 200 : this === body() ? (narrow ? 400 : 160) : 0;
    });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this === card() ? (narrow ? 480 : 200) : this === body() ? 400 : 0;
    });
    render(
      <div data-testid="conversation-scrollport" style={paneClips ? { overflowY: "hidden" } : undefined}>
        <button type="button">Composer</button>
        <ApprovalHelpContext.Provider value={{ claim, release: vi.fn(), ackShown, revision: 0 }}>
          <FloatingRightLane>
            <ApprovalLaneCard conversationLabel="Narrow lane" queue={[{
              ...request("long-lane-evidence"), toolName: "bash", toolCategory: "shell",
              args: { command: "echo line\n".repeat(150) },
            }]} onDecide={vi.fn()} />
          </FloatingRightLane>
        </ApprovalHelpContext.Provider>
      </div>,
    );
    const conversation = screen.getByTestId("conversation-scrollport");
    const laneRoot = screen.getByTestId("floating-right-lane");
    // The unit DOM has no generated stylesheet or container-query layout.
    laneRoot.style.overflowY = "auto";
    laneRoot.scrollTop = 0;
    conversation.scrollTop = 42;
    const composer = screen.getByRole("button", { name: "Composer" });
    composer.focus();
    const windowScrollY = window.scrollY;
    const reason = await screen.findByTestId("approval-help-why");
    const outer = card();
    const evidence = body();
    assert(outer && evidence);
    const ratio = (...clips: DOMRect[]) => {
      const { top, bottom, height } = reason.getBoundingClientRect();
      return Math.max(0, Math.min(bottom, ...clips.map((clip) => clip.bottom)) -
        Math.max(top, ...clips.map((clip) => clip.top))) / height;
    };
    const deliver = (root: HTMLElement) => act(() => {
      const cardRatio = ratio(evidence.getBoundingClientRect(), root.getBoundingClientRect());
      const windowClips = [evidence.getBoundingClientRect(), outer.getBoundingClientRect(),
        laneRoot.getBoundingClientRect(), new DOMRect(0, 0, window.innerWidth, window.innerHeight)];
      if (paneClips) windowClips.push(conversation.getBoundingClientRect());
      expect(triggerIntersection(reason, cardRatio, root)).toBe(1);
      expect(triggerIntersection(reason, ratio(...windowClips), null)).toBe(1);
    });
    if (scenario === "resize") {
      deliver(evidence);
      expect(ackShown).not.toHaveBeenCalled();
      const previousBodyOffset = evidence.scrollTop;
      narrow = true;
      await act(async () => { setContainerWidths({ canvasWidth: 200 }); });
      expect(previousBodyOffset).toBeGreaterThan(0);
      expect(triggerIntersection(reason, 0, evidence)).toBe(0);
      expect(screen.getByTestId("approval-help-why")).toBe(reason);
    }
    deliver(outer);
    await waitFor(() => expect(ackShown).toHaveBeenCalledExactlyOnceWith("narrow-lane-help"));
    expect(claim).toHaveBeenCalledOnce();
    expect(outer.scrollTop).toBe(paneClips ? 37 : 17);
    expect(body()?.scrollTop).toBe(0);
    expect(laneRoot.scrollTop).toBe(0);
    expect(conversation.scrollTop).toBe(42);
    expect(window.scrollY).toBe(windowScrollY);
    expect(document.activeElement).toBe(composer);
  });

  it("keeps the next eligible card closed after the first card acknowledges Help", async () => {
    const ackShown = vi.fn();
    const claim = vi.fn<() => Promise<AutoTipClaimOutcome>>(async () => (
      ackShown.mock.calls.length ? "already-seen" : { token: "approval-help-token" }
    ));
    const guide = { claim, release: vi.fn(), ackShown, revision: 0 };
    const card = (id: string) => (
      <ApprovalHelpContext.Provider value={guide}>
        <ApprovalLaneCard key={id} conversationLabel="Host request" queue={[request(id)]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>
    );
    const { rerender } = render(card("first"));
    const reason = await screen.findByTestId("approval-help-why");
    act(() => { triggerIntersection(reason); });
    await waitFor(() => expect(ackShown).toHaveBeenCalledExactlyOnceWith("approval-help-token"));

    await act(async () => rerender(card("second")));
    expect(claim).toHaveBeenCalledTimes(2);
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("false");
    expect(ackShown).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"])("retries a mounted card when another reservation releases %s the refusal", async (order) => {
    const refusal = deferred<AutoTipClaimOutcome>();
    const claim = vi.fn<() => Promise<AutoTipClaimOutcome>>()
      .mockImplementationOnce(() => refusal.promise)
      .mockResolvedValue({ token: "available-token" });
    const view = (revision: number) => (
      <ApprovalHelpContext.Provider value={{ claim, ackShown: vi.fn(), release: vi.fn(), revision }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("waiting-card")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>
    );
    const { rerender } = render(view(0));
    const card = screen.getByTestId(TEST_IDS.approvalLaneCard);
    expect(claim).toHaveBeenCalledOnce();
    if (order === "before") rerender(view(1));
    await act(async () => refusal.resolve("budget-reserved"));
    if (order === "after") {
      expect(claim).toHaveBeenCalledOnce();
      rerender(view(1));
    }
    expect(await screen.findByTestId("approval-help")).toBeInTheDocument();
    expect(screen.getByTestId(TEST_IDS.approvalLaneCard)).toBe(card);
    expect(claim.mock.calls).toEqual([["approval-card-v1"], ["approval-card-v1"]]);
  });

  it("leaves another visible card in the blocker registry and uses no token for manual expansion", () => {
    const claim = vi.fn(async () => ({ token: "approval-help-token" }));
    const release = vi.fn();
    const ackShown = vi.fn();
    render(
      <ApprovalHelpContext.Provider value={{ claim, release, ackShown, revision: 0 }}>
        <ApprovalLaneCard conversationLabel="First" queue={[request("first")]} onDecide={vi.fn()} />
        <ApprovalLaneCard conversationLabel="Second" queue={[request("second")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    for (const card of screen.getAllByTestId(TEST_IDS.approvalLaneCard)) {
      expect(helpExpanded(card)).toBe("false");
    }
    const [firstToggle] = screen.getAllByTestId("approval-help-toggle");
    assert(firstToggle);
    fireEvent.click(firstToggle);
    const reason = screen.getByTestId("approval-help-why");
    act(() => { expect(triggerIntersection(reason)).toBe(0); });
    expect(claim).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(ackShown).not.toHaveBeenCalled();
  });

  it("answers the lane card's decision keys the same with the help open or closed", async () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn().mockResolvedValue({ ok: true }) } });
    const run = async (withHelp: boolean) => {
      const results: unknown[] = [];
      for (const key of ["a", "d", "Escape"]) {
        for (const target of ["panel", "help-toggle"] as const) {
          const onDecide = vi.fn();
          const { unmount } = render(<ApprovalLaneCard conversationLabel="Host request" queue={[request(`lane-${key}-${target}`)]} onDecide={onDecide} />);
          const lane = screen.getByTestId(TEST_IDS.approvalLaneCard);
          const toggle = within(lane).getByTestId("approval-help-toggle");
          if (withHelp) fireEvent.click(toggle);
          const element = target === "panel" ? within(lane).getByTestId("tool-approval-panel") : toggle;
          element.focus();
          const early = createEvent.keyDown(element, { key });
          Object.defineProperty(early, "timeStamp", { value: 0 });
          fireEvent(element, early);
          expect(onDecide).not.toHaveBeenCalled();
          expect(element).toHaveFocus();
          const armed = createEvent.keyDown(element, { key });
          Object.defineProperty(armed, "timeStamp", { value: armed.timeStamp + 600 });
          fireEvent(element, armed);
          expect(element).toHaveFocus();
          await act(async () => { await Promise.resolve(); });
          results.push([key, target, onDecide.mock.calls]);
          unmount();
        }
      }
      return results;
    };
    const closed = await run(false);
    expect(await run(true)).toEqual(closed);
    expect(closed).toContainEqual(["a", "panel", [["allow-once", undefined]]]);
    // The help's own toggle handles no decision key: they reach the card as from any other control on it.
    expect(closed).toContainEqual(["a", "help-toggle", [["allow-once", undefined]]]);
    expect(closed).toContainEqual(["d", "help-toggle", [["deny-once", undefined]]]);
    expect(closed).toContainEqual(["Escape", "help-toggle", [["deny-once", undefined]]]);
    vi.unstubAllGlobals();
  });
});
