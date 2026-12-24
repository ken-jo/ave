// @vitest-environment jsdom
/** Drive refused-add toasts and post-add project activation through App; component-only tests cannot exercise either owner. */
import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../App.js";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../test/renderer/mock-ave-api.js";

const DEFAULT_ROOT = "C:\\Users\\example\\.ave\\workspace";
const ADDED_ROOT = "C:\\work\\beta";
const ROOTS_AFTER_ADD = [
  { path: DEFAULT_ROOT, isDefault: true },
  { path: ADDED_ROOT, isDefault: false },
];

function mountApp(pickRootResult: unknown, listRootsResult?: unknown) {
  const { api } = makeMockAveApi({ currentSession: "s1" });
  const { ns } = makeMockAveNamespace();
  const workspace = (ns as unknown as {
    workspace: { listRoots: ReturnType<typeof vi.fn>; pickRoot: ReturnType<typeof vi.fn> };
  }).workspace;

  let added = false;
  workspace.listRoots.mockImplementation(async () => listRootsResult ?? {
    ok: true,
    defaultRoot: DEFAULT_ROOT,
    roots: added ? ROOTS_AFTER_ADD : [{ path: DEFAULT_ROOT, isDefault: true }],
  });
  workspace.pickRoot.mockImplementation(async () => {
    added = true;
    return pickRootResult;
  });

  // Stand in for what main really does with an authorized project: `chat:new`
  // writes the resolved identity into the new session's metadata, and the next
  // `chat:get-history` read returns it. Without that echo the App-level session
  // reconciliation has nothing to reconcile against.
  let sessionId = 1;
  let sessionProject: { projectRoot?: string; projectName?: string } = {};
  api.chatNew.mockImplementation(async (project?: { projectRoot?: string; projectName?: string }) => {
    sessionId += 1;
    sessionProject = project ?? {};
    return { ok: true };
  });
  api.chatGetHistory.mockImplementation(async () => ({
    sessionId: `s${sessionId}`,
    messages: [],
    ...sessionProject,
  }) as never);

  vi.stubGlobal("aveApi", api);
  vi.stubGlobal("ave", ns);
  (window as unknown as { aveApi: unknown }).aveApi = api;
  (window as unknown as { ave: unknown }).ave = ns;
  return { api, ...render(<App />) };
}

function openSelector(getByTestId: (id: string) => HTMLElement) {
  const trigger = getByTestId("composer-project-selector-trigger");
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

async function clickAddProject(getByTestId: (id: string) => HTMLElement) {
  await waitFor(() => expect(getByTestId("composer-project-selector-trigger")).toBeTruthy());
  openSelector(getByTestId);
  await waitFor(() => expect(getByTestId("composer-project-selector-menu")).toBeTruthy());
  fireEvent.click(getByTestId("composer-project-selector-add"));
}

describe("App add-project flow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports a refused pick instead of closing as if the user had cancelled", async () => {
    const { getByTestId, findAllByTestId } = mountApp({ ok: false, error: "persist-failed" });
    await clickAddProject(getByTestId);

    fireEvent.click(screen.getByTestId("notification-bell"));
    const toasts = await findAllByTestId("notification-history-row");
    expect(toasts.map((node) => node.textContent).join(" ").trim().length).toBeGreaterThan(0);
  });

  it("gives restart and permissions guidance when a project add is refused for home permissions", async () => {
    const { getByTestId, findAllByTestId } = mountApp({ ok: false, error: "ave-home-permissions-unverified" });
    await clickAddProject(getByTestId);

    fireEvent.click(screen.getByTestId("notification-bell"));
    const toasts = await findAllByTestId("notification-history-row");
    expect(toasts.map((node) => node.textContent).join(" ")).toContain("Ave 홈 폴더의 접근 권한을 확인하지 못했습니다. Ave를 다시 시작해 권한을 복구하세요. 문제가 계속되면 설정 → 권한을 확인한 뒤 프로젝트를 다시 추가하세요.");
  });

  /** A settings file main could not fully read reaches the user here or nowhere: the project list is the only surface that
   * would otherwise render the gap as an ordinary absence of projects. */
  it("says the settings file could not be read instead of drawing an empty project list", async () => {
    const { findAllByTestId } = mountApp(
      { ok: true },
      { ok: false, error: "settings-unreadable" },
    );

    fireEvent.click(screen.getByTestId("notification-bell"));
    const toasts = await findAllByTestId("notification-history-row");
    expect(toasts.map((node) => node.textContent).join(" ")).toContain("설정 파일을 읽을 수 없어");
  });

  it("reports unreadable cleanup entries alongside a project list that still stands", async () => {
    const { findAllByTestId, getByTestId } = mountApp(
      { ok: true },
      {
        ok: true,
        defaultRoot: DEFAULT_ROOT,
        roots: ROOTS_AFTER_ADD,
        settingsFault: "pending-removals-malformed",
      },
    );

    fireEvent.click(screen.getByTestId("notification-bell"));
    const toasts = await findAllByTestId("notification-history-row");
    expect(toasts.map((node) => node.textContent).join(" ")).toContain("삭제 대기 항목");
    // The roots were readable, so they are still offered — the warning is about the part of the file that was not.
    await waitFor(() => expect(getByTestId("composer-project-selector-trigger")).toBeTruthy());
    openSelector(getByTestId);
    await waitFor(() =>
      expect(getByTestId("composer-project-selector-menu").textContent).toContain("beta"),
    );
  });

  it("starts the new chat in the folder just added, not the default project", async () => {
    const { api, getByTestId } = mountApp({
      ok: true,
      added: ADDED_ROOT,
      roots: ROOTS_AFTER_ADD,
    });
    await clickAddProject(getByTestId);

    // The callback still holds the old project list while refresh is in flight; the explicit new folder must survive
    // reconciliation.
    await waitFor(() =>
      expect(api.chatNew).toHaveBeenCalledWith({ projectRoot: ADDED_ROOT, projectName: "beta" }, { keepsPickedModel: true }),
    );
    await waitFor(() => {
      const trigger = getByTestId("composer-project-selector-trigger");
      expect(trigger.getAttribute("data-selected")).toBe("true");
      expect(trigger.textContent).toContain("beta");
    });
  });
});
