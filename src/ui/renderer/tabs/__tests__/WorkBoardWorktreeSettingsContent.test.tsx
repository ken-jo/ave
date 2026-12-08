import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { WorkBoardWorktreeSettingsContent, worktreeSeedListsOf, type WorktreeSeedLists } from "../WorkBoardWorktreeSettingsContent.js";
import { makeMockAveApi, MOCK_DEFAULT_SETTINGS } from "../../../../../test/renderer/mock-ave-api.js";
import { t } from "../../../../i18n/runtime.js";

const EMPTY: WorktreeSeedLists = { worktreeIncludeFiles: [], worktreeSymlinkFolders: [] };

/** The mock store starts on the same lists the section is handed, as the tab's settings read would. */
function install(stored: WorktreeSeedLists = EMPTY) {
  const { api } = makeMockAveApi({ settings: { ...MOCK_DEFAULT_SETTINGS, features: { ...MOCK_DEFAULT_SETTINGS.features, ...stored } } });
  window.aveApi = api as never;
  return { update: vi.spyOn(api, "updateSettings"), stored };
}

function edit(view: ReturnType<typeof render>, id: string, text: string) {
  fireEvent.change(view.getByTestId(id), { target: { value: text } });
  fireEvent.click(view.getByTestId(`${id}-save`));
}

describe("stage worktree seed pattern settings", () => {
  it("saves the copy list as one Git ignore pattern per line, keeping escapes, negation and spaces", async () => {
    const { update } = install();
    const view = render(<WorkBoardWorktreeSettingsContent stored={EMPTY} loadNotice={null} />);
    edit(view, "work-board-worktree-include-files", ".env\r\n\n!local/keep me.txt\n  \n\\#fixture \n");
    await waitFor(() => expect(update).toHaveBeenCalledWith({ features: { worktreeIncludeFiles: [".env", "!local/keep me.txt", "  ", "\\#fixture "] } }));
    expect(update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((view.getByTestId("work-board-worktree-include-files") as HTMLTextAreaElement).value).toBe(".env\n!local/keep me.txt\n  \n\\#fixture "));
  });

  it("keeps a line holding only a tab or a non-breaking space, which Git reads as a file name, and drops only empty lines", async () => {
    const { update } = install();
    const view = render(<WorkBoardWorktreeSettingsContent stored={EMPTY} loadNotice={null} />);
    edit(view, "work-board-worktree-include-files", "\t\r\n\r\n\u00a0\n\n.env\r");
    await waitFor(() => expect(update).toHaveBeenCalledWith({ features: { worktreeIncludeFiles: ["\t", "\u00a0", ".env"] } }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("saves the link list on its own key", async () => {
    const { update, stored } = install({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: [] });
    const view = render(<WorkBoardWorktreeSettingsContent stored={stored} loadNotice={null} />);
    edit(view, "work-board-worktree-symlink-folders", "node_modules/\npackages/*/node_modules/");
    await waitFor(() => expect(update).toHaveBeenCalledWith({ features: { worktreeSymlinkFolders: ["node_modules/", "packages/*/node_modules/"] } }));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["work-board-worktree-include-files", "worktreeIncludeFiles"],
    ["work-board-worktree-symlink-folders", "worktreeSymlinkFolders"],
  ] as const)("saves an empty array when the %s box is cleared", async (id, key) => {
    const { update, stored } = install({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: ["node_modules/"] });
    const view = render(<WorkBoardWorktreeSettingsContent stored={stored} loadNotice={null} />);
    edit(view, id, "\r\n\n");
    await waitFor(() => expect(update).toHaveBeenCalledWith({ features: { [key]: [] } }));
  });

  it("always shows the caution that listed secret files are copied", () => {
    install();
    const view = render(<WorkBoardWorktreeSettingsContent stored={EMPTY} loadNotice={null} />);
    expect(view.getByTestId("work-board-worktree-include-caution").textContent).toMatch(/\.env/u);
    expect(view.getByTestId("work-board-worktree-include-files-help").textContent).not.toBe("");
    expect(view.getByTestId("work-board-worktree-symlink-folders-help").textContent).not.toBe("");
  });

  it("keeps the draft and reports the failure when persistence fails", async () => {
    const { update } = install();
    update.mockRejectedValueOnce(new Error("disk unavailable"));
    const view = render(<WorkBoardWorktreeSettingsContent stored={EMPTY} loadNotice={null} />);
    edit(view, "work-board-worktree-include-files", ".env");
    await waitFor(() => expect(view.getByRole("alert")).toBeTruthy());
    expect((view.getByTestId("work-board-worktree-include-files-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["a thrown refusal", (update: ReturnType<typeof install>["update"]) => update.mockRejectedValueOnce(new Error("Invalid features.worktreeSymlinkFolders: expected a list of strings"))],
    ["an ok:false result", (update: ReturnType<typeof install>["update"]) => update.mockResolvedValueOnce({ ok: false, error: "invalid-input" } as never)],
  ] as const)("shows the localized save error, not the host's text, when main refuses the patch with %s", async (_label, refuse) => {
    const { update } = install();
    refuse(update);
    const view = render(<WorkBoardWorktreeSettingsContent stored={EMPTY} loadNotice={null} />);
    edit(view, "work-board-worktree-symlink-folders", "node_modules/");
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toBe(t("workBoard.worktreeSeedSaveFailed"));
    expect(alert.textContent).not.toMatch(/Invalid features|invalid-input/u);
    expect((view.getByTestId("work-board-worktree-symlink-folders") as HTMLTextAreaElement).value).toBe("node_modules/");
  });

  it("shows the tab's load notice until its settings read is ready, and an unreadable read as unreadable", () => {
    install();
    const pending = render(<WorkBoardWorktreeSettingsContent stored={null} loadNotice={<p data-testid="notice">loading</p>} />);
    expect(pending.getByTestId("notice")).toBeTruthy();
    expect(pending.queryByTestId("work-board-worktree-include-files")).toBeNull();
    pending.unmount();
    const invalid = render(<WorkBoardWorktreeSettingsContent stored="invalid" loadNotice={null} />);
    expect(invalid.getByTestId("work-board-worktree-seed-invalid").getAttribute("role")).toBe("alert");
    expect(invalid.queryByTestId("work-board-worktree-include-files")).toBeNull();
  });

  it("goes from the load notice straight to the fields when the read lands, never through the unreadable alert", () => {
    install();
    // A span, so React cannot reuse the notice's element for the alert paragraph and the alert would show up as an added node.
    const view = render(<WorkBoardWorktreeSettingsContent stored={null} loadNotice={<span data-testid="notice">loading</span>} />);
    // The effect runs inside the same rerender, so a passing alert is gone before the assertions; read the added nodes instead.
    const added: Node[] = [];
    const collect = (records: MutationRecord[]) => { for (const record of records) added.push(...record.addedNodes); };
    const observer = new MutationObserver(collect);
    observer.observe(view.container, { childList: true, subtree: true });
    view.rerender(<WorkBoardWorktreeSettingsContent stored={{ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: [] }} loadNotice={null} />);
    collect(observer.takeRecords());
    observer.disconnect();
    const alerted = added.some((node) => node instanceof HTMLElement
      && (node.dataset.testid === "work-board-worktree-seed-invalid" || node.querySelector('[data-testid="work-board-worktree-seed-invalid"]') !== null));
    expect(alerted).toBe(false);
    expect(view.getByTestId("work-board-worktree-include-files")).toHaveProperty("value", ".env");
  });

  it("reads both lists only when both are string arrays", () => {
    expect(worktreeSeedListsOf({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: [] })).toEqual({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: [] });
    expect(worktreeSeedListsOf({ worktreeIncludeFiles: [".env"] })).toBe("invalid");
    expect(worktreeSeedListsOf({ worktreeIncludeFiles: [1], worktreeSymlinkFolders: [] })).toBe("invalid");
    expect(worktreeSeedListsOf(undefined)).toBe("invalid");
    // Main reports a malformed saved list as null rather than an empty list.
    expect(worktreeSeedListsOf({ worktreeIncludeFiles: null, worktreeSymlinkFolders: [] })).toBe("invalid");
    expect(worktreeSeedListsOf({ worktreeIncludeFiles: [], worktreeSymlinkFolders: null })).toBe("invalid");
  });
});
