import "../../../../test/renderer/setup.js";
import { it, expect, vi } from "vitest";
import { act, waitFor, fireEvent, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { t } from "../../../i18n/runtime.js";
import { renderApp } from "../../../../test/renderer/render-app.js";

async function summaryApp() {
  return renderApp({ hasApiKey: true, workspaceRoots: [{ path: "/work/project", isDefault: true }],
    history: { sessionId: "settled-review-session", projectRoot: "/work/project",
      messages: [{ index: 0, role: "user", content: "Update the source." }, { index: 1, role: "assistant", content: "Done." }] },
    turnReview: (sessionId) => ({ ok: true, review: { sessionId, turnId: "latest-turn", files: Array.from({ length: 9 }, (_, i) => ({
      path: `src/source-${i}.ts`, added: 1, removed: 1, operation: "modify", countsKnown: true, bytes: 4, lineCount: 1,
      referenceable: true, decidable: true, hunks: [{ id: `hunk-${i}`, oldText: "old\n", newText: "new\n", oldStartLine: 1, newStartLine: 1, startLine: 1, endLine: 1, kept: false }],
    })) } }),
  });
}
// The summary renders only after a chain of mocked IPC answers, each followed by an App commit: the restored history names the
// session, that session's turn review is fetched, and its snapshot is derived. The first test of the file also pays the App's
// cold first render, which a loaded CI worker stretched past the 1s findBy default (CI 2026-11-06, test 1873ms). Wait for the
// review request itself first, then for its result, each bounded by the repository's 5s ceiling for app-level async waits.
const SUMMARY_SETTLE = { timeout: 5_000 } as const;

async function settledSummary(api: Awaited<ReturnType<typeof summaryApp>>["api"]): Promise<HTMLElement> {
  await waitFor(() => expect(api.chatGetTurnReview).toHaveBeenCalledWith("settled-review-session"), SUMMARY_SETTLE);
  return screen.findByTestId("latest-turn-summary", undefined, SUMMARY_SETTLE);
}

it("places only the compact five-file summary above the composer and its status row", async () => {
  const { container, api } = await summaryApp();
  const summary = await settledSummary(api);
  const queue = container.querySelector('[data-testid="composer-queue-dock"]')!;
  const frame = container.querySelector('[data-testid="composer-frame"]')!;
  const status = screen.getByTestId("iab-status-row");
  expect(queue.contains(summary)).toBe(true);
  expect(frame).toContainElement(status);
  expect(frame.nextElementSibling).toBe(screen.getByTestId("iab-sandbox-row"));
  expect(summary.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(summary.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(summary).getAllByTestId("latest-turn-summary-file")).toHaveLength(5);
  expect(within(summary).queryByRole("alert")).toBeNull();
  expect(summary.querySelector("[data-diff-kind]")).toBeNull();
  expect(screen.queryByTestId("turn-change-review")).toBeNull();
});
it("opens command management directly from the action row and announces running commands", async () => {
  const user = userEvent.setup();
  const { api } = await summaryApp();
  await settledSummary(api);
  // The running count has its own place in the action row, which is always there: its coming moves neither the box nor its cells.
  const footer = within(screen.getByTestId("iab-shell-tasks-slot"));
  expect(screen.getByTestId("input-action-bar")).toContainElement(screen.getByTestId("iab-shell-tasks-slot"));
  const commands = footer.getByRole("button", { name: t("shellTasks.title") });
  expect(screen.queryByTestId("composer-shortcuts-button")).toBeNull();
  commands.focus();
  await user.keyboard("{Enter}");
  const panel = within(await screen.findByRole("dialog", { name: t("shellTasks.title") }));
  expect(commands).toHaveAttribute("aria-expanded", "true");
  expect(await panel.findByText(t("shellTasks.noneRunning"))).toBeVisible();

  api.chatListShellTasks.mockResolvedValue([{
    shellId: "command", command: "wait-for-work", startedAt: "", status: "running",
    backgrounded: true, canBackground: false, canStop: true, output: "ready", outputTruncated: false,
  }]);
  const count = t("shellTasks.runningCount", { count: 1 });
  expect(await panel.findByText(count, {}, SUMMARY_SETTLE)).toBeVisible();
  expect(commands).toHaveAccessibleDescription(count);
  expect(commands).toHaveTextContent("1");
  await user.click(panel.getByRole("button", { name: t("shellTasks.stop") }));
  expect(api.chatControlShellTask).toHaveBeenCalledWith("settled-review-session", "stop", "command");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(commands).toHaveFocus());
  expect(commands).toHaveAttribute("aria-expanded", "false");
});

it("omits shortcut help and does not list commands before a session exists", async () => {
  const { api } = await renderApp({ hasApiKey: true, history: { sessionId: "", messages: [] } });
  const actions = within(await screen.findByTestId("input-action-bar", undefined, SUMMARY_SETTLE));
  expect(actions.queryByTestId("composer-shortcuts-button")).not.toBeInTheDocument();
  expect(screen.queryByTestId("composer-shell-tasks-button")).not.toBeInTheDocument();
  expect(api.chatListShellTasks).not.toHaveBeenCalled();
});

it("places the interrupted-turn banner in the composer's notices column", async () => {
  await renderApp({
    hasApiKey: true,
    history: {
      sessionId: "interrupted-turn-session",
      messages: [
        { index: 0, role: "user", content: "Summarize the findings." },
        { index: 1, role: "assistant", content: "Partial summary", interrupted: true, interruptedBy: "host-exit" },
      ],
    },
  });
  const banner = await screen.findByTestId("interrupted-turn-banner", undefined, SUMMARY_SETTLE);
  const noticesColumn = screen.getByTestId("composer-queue-dock");
  expect(banner).toHaveAttribute("data-offer", "resume");
  expect(noticesColumn).toHaveClass("chat-composer-column", "max-w-(--reading-column-max)");
  expect(noticesColumn).toContainElement(banner);
  const frame = screen.getByTestId("composer-frame");
  expect(noticesColumn.closest('[data-composer-surface="main"]')).toContainElement(frame);
  expect(banner.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING)
    .toBeTruthy();
});

it("Show more reveals the first latest file in the existing Files tab with the Changed filter", async () => {
  const { api } = await summaryApp();
  await settledSummary(api);
  fireEvent.click(screen.getByRole("button", { name: t("fileEditDiff.summaryShowMore") }));
  await screen.findByTestId("chat-side-panel-file-browser");
  await waitFor(() => expect(screen.getByRole("radio", { name: /^변경|^Changed/ })).toHaveAttribute("aria-checked", "true"));
  await waitFor(() => expect(screen.getByRole("treeitem", { name: /source-0.ts/ })).toHaveAttribute("aria-selected", "true"));
  expect(screen.getByTestId("turn-change-detail")).toBeVisible();
  expect(screen.getByTestId("latest-turn-summary")).not.toContainElement(screen.getByTestId("turn-change-detail"));
});
it("summary row reveal selects that file and its detail hunk references the active composer", async () => {
  const { container, api } = await summaryApp();
  await settledSummary(api);
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  const advanceFrame = async () => {
    const scheduled = [...frames.values()];
    frames.clear();
    await act(async () => { for (const callback of scheduled) callback(performance.now()); });
  };
  try {
    const rows = screen.getAllByTestId("latest-turn-summary-file");
    fireEvent.click(rows[2]!);
    // The reveal refreshes the review, and a hunk becomes referenceable only from that fresh answer.
    const detail = await screen.findByTestId("turn-change-detail", undefined, SUMMARY_SETTLE);
    // The column takes its width in one step and the panel slides in place, so it is reachable from the frame it opens.
    expect(screen.getByTestId("chat-side-panel-motion")).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByTestId("chat-side-panel-motion")).not.toHaveAttribute("inert");
    await advanceFrame();
    await waitFor(() => expect(screen.getByRole("treeitem", { name: /source-2.ts/ })).toHaveAttribute("aria-selected", "true"));
    const hunk = () => within(detail).getByRole("button", { name: /Reference hunk|변경 부분 1 참조/ });
    await waitFor(() => expect(hunk()).toBeEnabled(), SUMMARY_SETTLE);
    fireEvent.click(hunk());
    const composer = container.querySelector('[data-testid="composer-textarea"][data-composer-surface="main"]') as HTMLTextAreaElement;
    expect(composer.value).toContain("[File #1]");
    expect(screen.getByText("@src/source-2.ts:1-1")).toBeVisible();
  } finally {
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
  }
});

it("reveals Files visibly over a narrow chat tile instead of hiding the requested panel", async () => {
  const { vi } = await import("vitest");
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentBoxSize: [{ inlineSize: 600, blockSize: 700 }], contentRect: { width: 600, height: 700 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver); }
    unobserve() {}
    disconnect() {}
  });
  try {
    const { api } = await summaryApp();
    await settledSummary(api);
    fireEvent.click(screen.getByRole("button", { name: t("fileEditDiff.summaryShowMore") }));
    await waitFor(() => {
      const panel = screen.getByTestId("chat-side-panel-motion");
      expect(panel).toHaveAttribute("data-panel-mode", "overlay");
      expect(panel).toHaveAttribute("aria-hidden", "false");
    });
  } finally { vi.unstubAllGlobals(); }
});
