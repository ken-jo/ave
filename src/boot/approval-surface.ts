import { contentsForSurface, surfaceForContents } from "../main/approval-surfaces.js";
import type { MainWindow } from "../main/main-window-host.js";
import { findWorkBoardProjectRecipient, workBoardProjectAllows } from "../ipc/work-board-project-scope.js";
import { approvalSurfaceRegistry, observeApprovalOwnerRelease, workBoardApprovalProjectOf, type ApprovalSurfaceRegistry, type SurfaceRef } from "../permissions/approval-surface-registry.js";
import type { ApprovalSurfaceResolver } from "../permissions/approval-gate.js";

/** Read explicit host registrations; run kinds and chat holders never imply consent authority. */
export function approvalSurfaceResolver(
  registry?: Readonly<Pick<ApprovalSurfaceRegistry, "resolve" | "observeOwnerReleased" | "unobserveOwnerReleased">>,
  windows?: () => Array<MainWindow | null | undefined>,
): ApprovalSurfaceResolver {
  return Object.assign(
    (sessionId: string | undefined) => (registry ?? approvalSurfaceRegistry).resolve(sessionId),
    {
      ...(registry === undefined && { projectOf: workBoardApprovalProjectOf }),
      findProjectRecipient: (root: string | undefined) => surfaceForContents(findWorkBoardProjectRecipient(windows?.() ?? [], root)),
      projectAllows: (recipient: SurfaceRef, root: string | undefined) => {
        const contents = contentsForSurface(recipient);
        return workBoardProjectAllows(contents, root)
          && windows?.().some(window => window && !window.isDestroyed() && window.webContents === contents) === true;
      },
      observeOwnerReleased: (listener: (owner: SurfaceRef) => void) => observeApprovalOwnerRelease(listener, registry),
    },
  );
}
