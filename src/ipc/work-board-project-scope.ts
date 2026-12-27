import type { WebContents, WebFrameMain } from "electron";
import { resolveAuthorizedWorkspaceProject } from "../main/project-root-authorization.js";
import type { MainWindow } from "../main/main-window-host.js";
import { WORK_BOARD } from "../shared/ipc-channels.js";
import { projectRootEquals, type ProjectIdentity } from "../shared/project-identity.js";
import type { WorkBoardRunEvent, WorkBoardRunFailure } from "../shared/work-board-types.js";
import { fanOutToAllWindows, type FanOutOptions } from "./window-fanout.js";

const observed = new WeakSet<WebContents>();
const scopes = new WeakMap<WebContents, { frame: WebFrameMain; project: ProjectIdentity }>();

export function setWorkBoardProjectScope(contents: WebContents, root: unknown, onInvalidated?: () => void): boolean {
  scopes.delete(contents);
  if (typeof root !== "string" || !root) return false;
  const resolved = resolveAuthorizedWorkspaceProject(root);
  if (!resolved.authorized || !resolved.project) return false;
  if (!observed.has(contents)) {
    observed.add(contents);
    const invalidate = () => {
      if (scopes.delete(contents)) onInvalidated?.();
    };
    contents.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) invalidate();
    });
    contents.on("render-process-gone", invalidate);
  }
  scopes.set(contents, { frame: contents.mainFrame, project: resolved.project });
  return true;
}

/** The project this page's board shows, or undefined once the page that chose it is gone. */
export function workBoardProjectOf(contents: WebContents | undefined): string | undefined {
  if (!contents || contents.isDestroyed()) return undefined;
  const scope = scopes.get(contents);
  return scope && scope.frame === contents.mainFrame ? scope.project.projectRoot : undefined;
}

/** Whether a board that shows `shown` may read what belongs to `root`. */
export function isShownWorkBoardProject(shown: string | undefined, root: string | undefined): boolean {
  if (shown === undefined) return false;
  const resolved = resolveAuthorizedWorkspaceProject(root);
  return resolved.authorized && projectRootEquals(resolved.project?.projectRoot, shown);
}

/** Whether the page's board still shows the project a reply was made for, and still may. */
export function stillShowsWorkBoardProject(contents: WebContents | undefined, shown: string | undefined): boolean {
  return shown !== undefined && workBoardProjectOf(contents) === shown && isShownWorkBoardProject(shown, shown);
}

export function workBoardProjectAllows(contents: WebContents | undefined, root: string | undefined): boolean {
  return isShownWorkBoardProject(workBoardProjectOf(contents), root);
}

export function findWorkBoardProjectRecipient(
  windows: Array<MainWindow | null | undefined>, root: string | undefined,
): WebContents | null {
  return projectWindows(windows, root)[0]?.webContents ?? null;
}

export function deliverWorkBoardProgress(
  windows: Array<MainWindow | null | undefined>, event: WorkBoardRunEvent, projectRoot: string | undefined, options?: FanOutOptions,
): void {
  fanOutToAllWindows(projectWindows(windows, projectRoot), WORK_BOARD.runProgress, event, options);
}

export function deliverWorkBoardFailure(
  windows: Array<MainWindow | null | undefined>, event: WorkBoardRunFailure, projectRoot: string | undefined,
): void {
  fanOutToAllWindows(projectWindows(windows, projectRoot), WORK_BOARD.runFailed, event);
}

function projectWindows(windows: Array<MainWindow | null | undefined>, projectRoot: string | undefined) {
  return windows.filter(window => window && !window.isDestroyed() && workBoardProjectAllows(window.webContents, projectRoot));
}
