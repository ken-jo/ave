// @vitest-environment jsdom
import { setContainerWidths } from "./setup.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../../src/ui/renderer/App.js";
import { DEFAULT_TOUR_STATE, type TourStateReadResult } from "../../src/shared/tour-contract.js";
import type { OverlayItem } from "../../src/ui/renderer/context/OverlayContext.js";
import { deferred, splitIntoTwoTiles, toggleTileMaximized } from "./helpers.js";
import { makeMockAveApi, makeMockAveNamespace } from "./mock-ave-api.js";

const returning = {
  ok: true,
  state: DEFAULT_TOUR_STATE,
  decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
} satisfies TourStateReadResult;

const nextProposal: OverlayItem = {
  id: "proposal:example:next",
  source: { kind: "proposal", pluginId: "example", proposalId: "next", action: { kind: "none" } },
  title: "Try the next extension feature",
  summary: "Review the next feature.",
  running: false,
  primaryActionLabel: "Continue",
  createdAt: new Date().toISOString(),
};

async function mountApp() {
  setContainerWidths({ shellWidth: 1600, canvasWidth: 1600 });
  const { api, emitOverlayShow, emitOverlayDismiss } = makeMockAveApi({ hasApiKey: true });
  const { ns } = makeMockAveNamespace();
  const boot = deferred<TourStateReadResult>();
  const listPending = vi.fn(async () => ({ ok: true, pending: [] }));
  const answer = vi.fn(async () => ({ ok: true, pending: [] }));
  Object.assign(api.tour, { getState: () => boot.promise });
  Object.assign(api.onboarding, { listPending, answer });
  vi.stubGlobal("aveApi", api);
  vi.stubGlobal("ave", ns);
  const { container } = render(<App />);
  const [other, settings] = await splitIntoTwoTiles(container);
  if (!other || !settings) throw new Error("Expected two panes");
  return { boot, listPending, answer, other, settings, emitOverlayShow, emitOverlayDismiss };
}

describe("onboarding proposals with split-pane Settings", () => {
  it("waits for visible Settings and makes the initial request when its pane is hidden", async () => {
    const { boot, listPending, other, settings } = await mountApp();
    await act(async () => { fireEvent.click(screen.getByTestId("sidebar-settings")); });
    const route = within(settings.element).getByTestId("main-pane-shell");
    expect(route).toHaveAttribute("data-view", "settings");
    await toggleTileMaximized(other);
    expect(route).not.toBeVisible();
    await toggleTileMaximized(other);
    expect(route).toBeVisible();

    await act(async () => { boot.resolve(returning); });
    expect(listPending).not.toHaveBeenCalled();

    await toggleTileMaximized(other);
    expect(route).toBeInTheDocument();
    expect(route).not.toBeVisible();
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    await toggleTileMaximized(other);
    expect(route).toBeVisible();
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("holds the next host push after acceptance until the Settings pane is hidden", async () => {
    const { boot, listPending, answer, other, settings, emitOverlayShow, emitOverlayDismiss } = await mountApp();
    await act(async () => { boot.resolve(returning); });
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    const first: OverlayItem = {
      ...nextProposal,
      id: "proposal:example:setup",
      source: { kind: "proposal", pluginId: "example", proposalId: "setup", action: { kind: "settings", path: "appearance" } },
      title: "Configure the extension",
      primaryActionLabel: "Open Settings",
    };
    answer.mockImplementation(async () => {
      emitOverlayShow(nextProposal);
      return { ok: true, pending: [] };
    });
    act(() => emitOverlayShow(first));
    await act(async () => {
      fireEvent.click(within(settings.element).getByRole("button", { name: "Open Settings" }));
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith("example:setup", "accepted", expect.any(String));
    const route = within(settings.element).getByTestId("main-pane-shell");
    expect(route).toBeVisible();
    expect(screen.queryByText(nextProposal.title)).toBeNull();

    await toggleTileMaximized(other);
    expect(route).not.toBeVisible();
    expect(await within(other.element).findByText(nextProposal.title)).toBeVisible();

    await toggleTileMaximized(other);
    expect(route).toBeVisible();
    const later = { ...nextProposal, id: "proposal:example:later", title: "A later proposal" };
    act(() => {
      emitOverlayDismiss(nextProposal.id);
      emitOverlayShow(later);
    });
    expect(screen.queryByText(later.title)).toBeNull();
    await toggleTileMaximized(other);
    expect(await within(other.element).findByText(later.title)).toBeVisible();
  });
});
