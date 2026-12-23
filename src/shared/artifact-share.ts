import type { RenderHtmlThemeTokens } from "./render-html-preview.js";

export type ArtifactShareMode = "private" | "public";

/** null: until the user stops it. */
export const ARTIFACT_SHARE_MINUTES = [15, 60, 240, null] as const;
export type ArtifactShareMinutes = (typeof ARTIFACT_SHARE_MINUTES)[number];
export const DEFAULT_ARTIFACT_SHARE_MINUTES: ArtifactShareMinutes = 60;

/** What the person saw at the click. It is copied then, so a later change of the file or the chat is never shared. */
export type ArtifactShareContent =
  | { kind: "html"; html: string; allowScripts: boolean; themeTokens?: RenderHtmlThemeTokens }
  | { kind: "markdown"; html: string }
  | { kind: "image"; dataUrl: string };

interface ArtifactShareStartInput {
  mode: ArtifactShareMode;
  minutes: ArtifactShareMinutes;
  title: string;
  content: ArtifactShareContent;
}

/** The features that open the one tunnel this app may hold. */
export type TunnelFeature = "artifact-share" | "worker-link";

export type ArtifactShareEndReason = "stopped" | "expired" | "too-many-tries" | "tunnel-died";
type ArtifactShareFailure =
  | "not-installed" | "not-signed-in" | "limit-reached" | "start-failed"
  | "input-invalid" | "already-sharing" | "unauthorized-frame" | "user-keyboard-required";

export type ArtifactShareSnapshot =
  | { state: "idle" }
  | { state: "starting"; mode: ArtifactShareMode; title: string }
  | { state: "running"; mode: ArtifactShareMode; title: string; url: string; number?: string; endsAt: number | null }
  /** ngrok did not end: nothing is shown any more, but the address still exists. */
  | { state: "stop-failed"; mode: ArtifactShareMode; title: string }
  | { state: "ended"; mode: ArtifactShareMode; title: string; reason: ArtifactShareEndReason };

export type ArtifactShareStartResult =
  | { ok: true }
  | { ok: false; error: ArtifactShareFailure }
  | { ok: false; error: "in-use"; usedBy: TunnelFeature };

export interface ArtifactShareApi {
  snapshot(): Promise<ArtifactShareSnapshot>;
  start(input: ArtifactShareStartInput): Promise<ArtifactShareStartResult>;
  stop(): Promise<void>;
  /** Ends the tunnel another feature of this app holds. */
  stopOther(): Promise<void>;
  onChanged(handler: () => void): () => void;
  ngrokInstalled(): Promise<boolean>;
}
