import { replaceUtf8FileAtomicIf, withBoundAtomicWrite } from "../lib/atomic-file.js";
import { bindAveHomeAuthority } from "../shared/ave-home-authority.js";
import {
  isRemoteControllerBoundToSession,
  refreshRemoteControllerBoundToSession,
  type RemoteControllerAuthority,
} from "../shared/chat-origin.js";

/** Host-owned authority for a pending approval or its approved invocation. */
export interface ApprovalPersistenceGuard {
  refresh(): Promise<boolean>;
  isCurrent(): boolean;
}

export class ApprovalPersistenceError extends Error {
  constructor() {
    super("Approval authority is unavailable");
    this.name = "ApprovalPersistenceError";
  }
}

export function invocationApprovalPersistenceGuard(
  authority: RemoteControllerAuthority | undefined,
  sessionId: string | undefined,
  signal?: AbortSignal,
): ApprovalPersistenceGuard | undefined {
  if (!authority && !signal) return undefined;
  const isCurrent = () => signal?.aborted !== true && isRemoteControllerBoundToSession(authority, sessionId);
  return {
    isCurrent,
    refresh: async () => isCurrent() && (
      authority === undefined || await refreshRemoteControllerBoundToSession(authority, sessionId)
    ),
  };
}

export async function refreshApprovalPersistence(guard: ApprovalPersistenceGuard | undefined): Promise<void> {
  if (guard && (!await guard.refresh() || !guard.isCurrent())) throw new ApprovalPersistenceError();
}

export function assertApprovalPersistenceCurrent(guard: ApprovalPersistenceGuard | undefined): void {
  if (guard && !guard.isCurrent()) throw new ApprovalPersistenceError();
}

/** Call under the write queue after all asynchronous file preparation. */
export async function commitApprovalFile(
  filePath: string,
  body: string,
  authority: ApprovalPersistenceGuard,
  assertWritable?: () => void,
): Promise<void> {
  await refreshApprovalPersistence(authority);
  assertWritable?.();
  const committed = await withBoundAtomicWrite(filePath, bindAveHomeAuthority(filePath), () =>
    replaceUtf8FileAtomicIf(filePath, body, () => {
      assertWritable?.();
      return authority.isCurrent();
    }));
  if (!committed) {
    throw new ApprovalPersistenceError();
  }
}
