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

function renderHelp(
  chatListShellTasks: AveApi["chatListShellTasks"],
  chatControlShellTask = vi.fn<AveApi["chatControlShellTask"]>(async () => ({ ok: true, shellId: "shell" })),
  shellTasks?: AveApi["shellTasks"],
) {
  render(
    <TooltipProvider>
      <ComposerShellTasksHelp api={{ chatListShellTasks, chatControlShellTask, shellTasks }} sessionId="session" composerRef={{ current: null }} />
    </TooltipProvider>,
  );
  return screen.getByTestId("composer-shortcuts-button");
}

function setHelpLocale(locale: string) {
  const previousLocale = getLocale();
  onTestFinished(() => { setLocale(previousLocale); });
  setLocale(locale);
}

describe("command tasks", () => {
  it("requests a task's output only when its details expand", async () => {
    setHelpLocale("en");
    const list = vi.fn<AveApi["chatListShellTasks"]>(async (_sessionId, outputFor) => [
      { ...runningCommand, hasOutput: true, output: outputFor === runningCommand.shellId ? "expanded preview" : "" },
    ]);
    const trigger = renderHelp(list);
    fireEvent.click(trigger);
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    fireEvent.click(await help.findByRole("button", { name: "Commands" }));
    const summary = await help.findByText(t("shellTasks.output"));
    expect(list).not.toHaveBeenCalledWith("session", runningCommand.shellId);
    fireEvent.click(summary);
    expect(await help.findByText("expanded preview")).toBeVisible();
    expect(list).toHaveBeenCalledWith("session", runningCommand.shellId);
    fireEvent.click(summary);
    await waitFor(() => expect(help.queryByText("expanded preview")).not.toBeInTheDocument());
  });

  it("groups the desktop-wide list and scopes Stop all to the selected conversation view", async () => {
    setHelpLocale("en");
    const list = vi.fn(async () => [{ ...runningCommand, sessionId: "other-session", conversationTitle: "Other conversation" }]);
    const stop = vi.fn(async () => ({ ok: true }));
    const trigger = renderHelp(vi.fn(async () => [runningCommand]), undefined, { list, stop });
    expect(await screen.findByRole("button", { name: t("shellTasks.runningCount", { count: 1 }) })).toBeVisible();
    fireEvent.click(trigger);
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    fireEvent.click(help.getByRole("button", { name: "Commands" }));
    fireEvent.click(help.getByRole("button", { name: "Stop all" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ sessionId: "session" }));
    fireEvent.click(help.getByRole("button", { name: "All conversations" }));
    expect(await help.findByRole("heading", { name: "Other conversation" })).toBeVisible();
    fireEvent.click(help.getByRole("button", { name: "Stop command" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ sessionId: "other-session", shellId: "shell" }));
    fireEvent.click(help.getByRole("button", { name: "Stop all" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith("all"));
  });

  it("waits for the first list before showing an empty command state", async () => {
    setHelpLocale("en");
    const first = deferred<ShellTask[]>();
    const trigger = renderHelp(vi.fn(() => first.promise));
    fireEvent.click(trigger);
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    const disclosure = help.getByRole("button", { name: "Commands" });
    fireEvent.click(disclosure);

    expect.soft(disclosure).toHaveAccessibleDescription("Loading commands…");
    expect.soft(help.queryByText("None running")).not.toBeInTheDocument();
    expect.soft(help.queryByText("No managed commands in this conversation.")).not.toBeInTheDocument();
    await act(async () => { first.resolve([]); });
    expect(disclosure).toHaveAccessibleDescription("None running");
    expect(help.getByText("No managed commands in this conversation.")).toBeVisible();
  });

  it("reports list failure without an empty state or a command-action alert", async () => {
    setHelpLocale("en");
    const trigger = renderHelp(vi.fn(async () => { throw new Error("list failed"); }));
    fireEvent.click(trigger);
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    const disclosure = help.getByRole("button", { name: "Commands" });
    fireEvent.click(disclosure);

    await waitFor(() => expect(help.queryByText("Could not load commands.")).toBeVisible());
    expect(disclosure).toHaveAccessibleDescription("Could not load commands.");
    expect(help.queryByText("None running")).not.toBeInTheDocument();
    expect(help.queryByText("No managed commands in this conversation.")).not.toBeInTheDocument();
    expect(help.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the focused command control through a failed poll and recovery", async () => {
    setHelpLocale("en");
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const list = vi.fn<AveApi["chatListShellTasks"]>()
      .mockResolvedValueOnce([runningCommand])
      .mockRejectedValueOnce(new Error("list failed"))
      .mockResolvedValue([{ ...runningCommand, command: "recovered-command" }]);
    const trigger = renderHelp(list);
    await act(async () => { fireEvent.click(trigger); });
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    const disclosure = help.getByRole("button", { name: "Commands" });
    fireEvent.click(disclosure);
    const stop = help.getByRole("button", { name: "Stop command" });
    act(() => { stop.focus(); });
    expect(stop).toHaveFocus();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(list).toHaveBeenCalledTimes(2);
    expect.soft(help.queryByText("Could not load commands.")).not.toBeInTheDocument();
    expect.soft(help.queryByText("wait-for-work")).toBeVisible();
    expect.soft(stop).toHaveFocus();
    expect(disclosure).toHaveAccessibleDescription("Running: 1 Showing the last loaded list.");

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(help.getByText("recovered-command")).toBeVisible();
    expect(help.getByRole("button", { name: "Stop command" })).toBe(stop);
    expect(stop).toHaveFocus();
    expect(disclosure).toHaveAccessibleDescription("Running: 1");
  });

  it("keeps the running state visible when a command action fails", async () => {
    setHelpLocale("en");
    const control = vi.fn<AveApi["chatControlShellTask"]>(async () => ({ ok: false, error: "shell-not-found" }));
    fireEvent.click(renderHelp(vi.fn(async () => [runningCommand]), control));
    const help = within(screen.getByTestId("composer-shortcuts-popover"));
    const disclosure = help.getByRole("button", { name: "Commands" });
    fireEvent.click(disclosure);
    fireEvent.click(await help.findByRole("button", { name: "Stop command" }));
    expect(await help.findByRole("alert")).toHaveTextContent(t("shellTasks.unavailable"));
    expect(control).toHaveBeenCalledExactlyOnceWith("session", "stop", "shell");
    expect(disclosure).toHaveAccessibleDescription("Running: 1");
  });

  it.each([
    ["en", "Shortcuts and Commands", "Commands"],
    ["ko", "단축키 및 실행 명령", "실행 명령"],
  ])("opens the combined help and commands by keyboard in %s", async (locale, helpLabel, commandsLabel) => {
    setHelpLocale(locale);
    const user = userEvent.setup();
    const trigger = renderHelp(vi.fn(async () => [runningCommand]));
    expect.soft(trigger).toHaveAccessibleName(helpLabel);
    trigger.focus();
    await user.keyboard("{Enter}");
    const help = within(await screen.findByTestId("composer-shortcuts-popover"));
    const disclosure = help.getByRole("button", { name: commandsLabel });
    expect(disclosure).toHaveFocus();
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await user.keyboard(" ");
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(await help.findByText("wait-for-work")).toBeVisible();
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
    fireEvent.click(await screen.findByRole("button", { name: t("shellTasks.title") }));
    expect(await screen.findByText("sleep 8")).toBeVisible();
    fireEvent.click(screen.getByText(t("shellTasks.output")));
    expect(await screen.findByText("ready")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: t("shellTasks.stop") }));
    await waitFor(() => expect(api.chatControlShellTask).toHaveBeenCalledWith("session", "stop", "shell"));
    own.remove(); other.remove();
  });
});
