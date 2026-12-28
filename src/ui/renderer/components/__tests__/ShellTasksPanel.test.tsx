// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { ComposerShellTasksHelp } from "../InputActionBar.js";
import type { AveApi } from "../../types.js";
import { t } from "../../../../i18n/index.js";
import { getLocale, setLocale } from "../../../../i18n/runtime.js";
import { userEvent } from "@testing-library/user-event";
import { deferred } from "../../../../../test/renderer/helpers.js";
import type { ShellTask } from "../../../../shared/shell-tasks.js";

const runningCommand: ShellTask = {
  shellId: "shell", command: "wait-for-work", startedAt: "", status: "running",
  backgrounded: true, canBackground: false, canStop: true, output: "", outputTruncated: false,
};

async function renderCommands(
  chatListShellTasks: AveApi["chatListShellTasks"],
  chatControlShellTask = vi.fn<AveApi["chatControlShellTask"]>(async () => ({ ok: true, shellId: "shell" })),
  shellTasks?: AveApi["shellTasks"],
) {
  render(
    <TooltipProvider>
      <ComposerShellTasksHelp api={{ chatListShellTasks, chatControlShellTask, shellTasks }} sessionId="session" composerRef={{ current: null }} />
    </TooltipProvider>,
  );
  const label = { name: t("shellTasks.title") };
  return shellTasks ? screen.findByRole("button", label) : screen.getByRole("button", label);
}

function setCommandsLocale(locale: string) {
  const previousLocale = getLocale();
  onTestFinished(() => { setLocale(previousLocale); });
  setLocale(locale);
}

describe("command tasks", () => {
  it("requests a task's output only when its details expand", async () => {
    setCommandsLocale("en");
    const list = vi.fn<AveApi["chatListShellTasks"]>(async (_sessionId, outputFor) => [
      { ...runningCommand, hasOutput: true, output: outputFor === runningCommand.shellId ? "expanded preview" : "" },
    ]);
    const trigger = await renderCommands(list);
    fireEvent.click(trigger);
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));
    const summary = await panel.findByText(t("shellTasks.output"));
    expect(list).not.toHaveBeenCalledWith("session", runningCommand.shellId);
    fireEvent.click(summary);
    expect(await panel.findByText("expanded preview")).toBeVisible();
    expect(list).toHaveBeenCalledWith("session", runningCommand.shellId);
    fireEvent.click(summary);
    await waitFor(() => expect(panel.queryByText("expanded preview")).not.toBeInTheDocument());
  });

  it("groups the desktop-wide list and scopes Stop all to the selected conversation view", async () => {
    setCommandsLocale("en");
    const list = vi.fn(async () => [{ ...runningCommand, sessionId: "other-session", conversationTitle: "Other conversation" }]);
    const stop = vi.fn(async () => ({ ok: true }));
    const trigger = await renderCommands(vi.fn(async () => [runningCommand]), undefined, { list, stop });
    await waitFor(() => expect(trigger).toHaveAccessibleDescription(t("shellTasks.runningCount", { count: 1 })));
    fireEvent.click(trigger);
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));
    fireEvent.click(panel.getByRole("button", { name: "Stop all" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ sessionId: "session" }));
    fireEvent.click(panel.getByRole("button", { name: "All conversations" }));
    expect(await panel.findByRole("heading", { name: "Other conversation" })).toBeVisible();
    fireEvent.click(panel.getByRole("button", { name: "Stop command" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ sessionId: "other-session", shellId: "shell" }));
    fireEvent.click(panel.getByRole("button", { name: "Stop all" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith("all"));
  });

  it("waits for the first list before showing an empty command state", async () => {
    setCommandsLocale("en");
    const first = deferred<ShellTask[]>();
    const trigger = await renderCommands(vi.fn(() => first.promise));
    fireEvent.click(trigger);
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));

    expect.soft(trigger).toHaveAccessibleDescription("Loading commands…");
    expect.soft(panel.queryByText("None running")).not.toBeInTheDocument();
    expect.soft(panel.queryByText("No managed commands in this conversation.")).not.toBeInTheDocument();
    await act(async () => { first.resolve([]); });
    expect(trigger).toHaveAccessibleDescription("None running");
    expect(panel.getByText("No managed commands in this conversation.")).toBeVisible();
  });

  it("reports list failure without an empty state or a command-action alert", async () => {
    setCommandsLocale("en");
    const trigger = await renderCommands(vi.fn(async () => { throw new Error("list failed"); }));
    fireEvent.click(trigger);
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));

    await waitFor(() => expect(panel.queryByText("Could not load commands.")).toBeVisible());
    expect(trigger).toHaveAccessibleDescription("Could not load commands.");
    expect(panel.queryByText("None running")).not.toBeInTheDocument();
    expect(panel.queryByText("No managed commands in this conversation.")).not.toBeInTheDocument();
    expect(panel.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the focused command control through a failed poll and recovery", async () => {
    setCommandsLocale("en");
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const list = vi.fn<AveApi["chatListShellTasks"]>()
      .mockResolvedValueOnce([runningCommand])
      .mockRejectedValueOnce(new Error("list failed"))
      .mockResolvedValue([{ ...runningCommand, command: "recovered-command" }]);
    const trigger = await renderCommands(list);
    await act(async () => { fireEvent.click(trigger); });
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));
    const stop = panel.getByRole("button", { name: "Stop command" });
    act(() => { stop.focus(); });
    expect(stop).toHaveFocus();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(list).toHaveBeenCalledTimes(2);
    expect.soft(panel.queryByText("Could not load commands.")).not.toBeInTheDocument();
    expect.soft(panel.queryByText("wait-for-work")).toBeVisible();
    expect.soft(stop).toHaveFocus();
    expect(trigger).toHaveAccessibleDescription("Running: 1 Showing the last loaded list.");

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(panel.getByText("recovered-command")).toBeVisible();
    expect(panel.getByRole("button", { name: "Stop command" })).toBe(stop);
    expect(stop).toHaveFocus();
    expect(trigger).toHaveAccessibleDescription("Running: 1");
  });

  it("keeps the running state visible when a command action fails", async () => {
    setCommandsLocale("en");
    const control = vi.fn<AveApi["chatControlShellTask"]>(async () => ({ ok: false, error: "shell-not-found" }));
    const trigger = await renderCommands(vi.fn(async () => [runningCommand]), control);
    fireEvent.click(trigger);
    const panel = within(screen.getByTestId("composer-shell-tasks-popover"));
    fireEvent.click(await panel.findByRole("button", { name: "Stop command" }));
    expect(await panel.findByRole("alert")).toHaveTextContent(t("shellTasks.unavailable"));
    expect(control).toHaveBeenCalledExactlyOnceWith("session", "stop", "shell");
    expect(trigger).toHaveAccessibleDescription("Running: 1");
  });

  it.each([
    ["en", "Commands"],
    ["ko", "실행 명령"],
  ])("opens commands directly by keyboard and returns focus in %s", async (locale, commandsLabel) => {
    setCommandsLocale(locale);
    const user = userEvent.setup();
    const trigger = await renderCommands(vi.fn(async () => [runningCommand]));
    expect(trigger).toHaveAccessibleName(commandsLabel);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    trigger.focus();
    await user.keyboard("{Enter}");
    const popover = await screen.findByTestId("composer-shell-tasks-popover");
    expect(popover).toHaveAccessibleName(commandsLabel);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(await within(popover).findByText("wait-for-work")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("scopes Ctrl+B to its own composer and refreshes the command list", async () => {
    const own = document.createElement("textarea");
    const other = document.createElement("textarea");
    document.body.append(own, other);
    const api = {
      chatListShellTasks: vi.fn(async () => [{ shellId: "shell", command: "sleep 8", startedAt: "", status: "running", backgrounded: true, canBackground: false, canStop: true, output: "ready" }]),
      chatControlShellTask: vi.fn(async () => ({ ok: true, shellId: "shell" })),
    } as unknown as AveApi;
    const composerRef = { current: { textarea: () => own, focus: () => {}, insertAtCursor: () => {},
      insertFileReference: () => ({ inserted: false }), insertFileMention: () => ({ inserted: false }),
      dropZone: { onDragEnter: () => {}, onDragOver: () => {}, onDragLeave: () => {}, onDrop: () => {} } } };
    render(<TooltipProvider><ComposerShellTasksHelp api={api} sessionId="session" composerRef={composerRef} /></TooltipProvider>);
    fireEvent.keyDown(other, { key: "b", ctrlKey: true });
    expect(api.chatControlShellTask).not.toHaveBeenCalled();
    fireEvent.keyDown(own, { key: "b", ctrlKey: true });
    await waitFor(() => expect(api.chatControlShellTask).toHaveBeenCalledWith("session", "background", undefined));
    expect(await screen.findByText("sleep 8")).toBeVisible();
    fireEvent.click(screen.getByText(t("shellTasks.output")));
    expect(await screen.findByText("ready")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: t("shellTasks.stop") }));
    await waitFor(() => expect(api.chatControlShellTask).toHaveBeenCalledWith("session", "stop", "shell"));
    own.remove(); other.remove();
  });
});
