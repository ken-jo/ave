/** What this window shares or is about to share. The share itself lives in the main process; the number is read from there each time. */
import { useSyncExternalStore } from "react";
import { refusedFromAfar } from "../utils/main-window-role.js";
import type { ArtifactShareApi, ArtifactShareContent, ArtifactShareMinutes, ArtifactShareMode, ArtifactShareSnapshot, ArtifactShareStartResult } from "../../../shared/artifact-share.js";

/** The artifact as the person saw it at the click. */
interface ShareDraft {
  readonly mode: ArtifactShareMode;
  readonly title: string;
  readonly content: ArtifactShareContent;
}

interface ShareView {
  readonly dialogOpen: boolean;
  readonly draft: ShareDraft | null;
  readonly snapshot: ArtifactShareSnapshot;
  /** The dialog stepped aside for the terminal that installs ngrok. */
  readonly installing: boolean;
}

const INITIAL: ShareView = { dialogOpen: false, draft: null, snapshot: { state: "idle" }, installing: false };
let view = INITIAL;
let startUnderWay = false;
const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

function update(change: Partial<ShareView>): void {
  view = { ...view, ...change };
  for (const listener of listeners) listener();
}

/** Undefined in a window without the app bridge: nothing of the feature is shown there. */
export function artifactShareApi(): ArtifactShareApi | undefined {
  return typeof window === "undefined" ? undefined : window.aveApi?.artifactShare;
}

async function readSnapshot(): Promise<void> {
  const snapshot = await artifactShareApi()?.snapshot().catch(() => undefined);
  if (snapshot && "state" in snapshot) update({ snapshot });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopWatching) {
    stopWatching = artifactShareApi()?.onChanged(() => void readSnapshot()) ?? null;
    if (stopWatching) void readSnapshot();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopWatching?.();
    stopWatching = null;
    view = INITIAL;
  };
}

export function useArtifactShare(): ShareView {
  return useSyncExternalStore(subscribe, () => view);
}

export function openShareDialog(draft?: ShareDraft): void {
  // A link opens at the computer that made the artifact, and only a click there opens it.
  if (refusedFromAfar()) return;
  if (draft && view.snapshot.state === "ended") prepareShareAgain();
  update({ dialogOpen: true, installing: false, ...(draft ? { draft } : {}) });
}

/** Starts what waits in the dialog. */
export async function startShare(api: ArtifactShareApi, draft: ShareDraft, minutes: ArtifactShareMinutes): Promise<ArtifactShareStartResult> {
  startUnderWay = true;
  try {
    return await api.start({ ...draft, minutes });
  } catch {
    return { ok: false, error: "start-failed" };
  } finally {
    startUnderWay = false;
  }
}

/** Closing while a start is under way cancels it, so nothing gets shared unseen. */
export function closeShareDialog(): void {
  if (startUnderWay) void artifactShareApi()?.stop();
  update({ dialogOpen: false });
}

export function stepAsideForInstall(): void {
  update({ dialogOpen: false, installing: true });
}

/** Drops what is only waiting here: an unfinished setup, or the notice of an ended share. */
export function dismissShareNotice(): void {
  update({ installing: false, ...(view.snapshot.state === "ended" ? { snapshot: { state: "idle" } } : {}) });
}

/** Leaves the ended share for a new start of the same artifact. */
export function prepareShareAgain(): void {
  update({ snapshot: { state: "idle" } });
}
