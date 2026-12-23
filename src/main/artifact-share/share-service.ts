import { loadAllLocaleMessages } from "../../i18n/index.js";
import { createLogger } from "../../lib/logger.js";
import type { ArtifactShareEndReason, ArtifactShareSnapshot, ArtifactShareStartResult, TunnelFeature } from "../../shared/artifact-share.js";
import { NgrokTunnelError, type NgrokTunnel } from "../ngrok-tunnel.js";
import type { CheckedShareStart } from "./share-input.js";
import { startShareServer, type ShareServer } from "./share-server.js";

const log = createLogger("artifact-share");

export interface ArtifactShareService {
  snapshot(): ArtifactShareSnapshot;
  start(share: CheckedShareStart): Promise<ArtifactShareStartResult>;
  stop(): Promise<void>;
}

interface ShareTunnels {
  start(request: { port: number; feature: TunnelFeature }): Promise<NgrokTunnel>;
  /** Ends that feature's running or starting tunnel. */
  stop(feature: TunnelFeature): Promise<void>;
}

/** A sleeping computer holds timers back, so the time is read again at least this often. */
const EXPIRY_CHECK_MS = 30_000;

/** Holds the one share of the app. The number leaves this service only in the snapshot, never in a log line or an error. */
export function createArtifactShareService(tunnels: ShareTunnels, onChanged: () => void): ArtifactShareService {
  let state: ArtifactShareSnapshot = { state: "idle" };
  /** Ends the current share; replaced by each start, null when there is none. */
  let endCurrent: ((reason: ArtifactShareEndReason) => Promise<void>) | null = null;
  const show = (next: ArtifactShareSnapshot) => {
    state = next;
    onChanged();
  };

  async function start({ mode, minutes, document }: CheckedShareStart): Promise<ArtifactShareStartResult> {
    if (endCurrent) return { ok: false, error: "already-sharing" };
    const { title } = document;
    let server: ShareServer | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tunnelAsked = false;
    let ended = false;
    const end = async (reason: ArtifactShareEndReason): Promise<void> => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      endCurrent = null;
      log.info({ mode, reason }, "artifact share ended");
      show({ state: "ended", mode, title, reason });
      await Promise.all([server?.close(), tunnelAsked ? tunnels.stop("artifact-share") : undefined]);
    };
    endCurrent = end;
    show({ state: "starting", mode, title });
    try {
      await loadAllLocaleMessages();
      server = await startShareServer({ mode, document, onTooManyWrongNumbers: () => void end("too-many-tries") });
      if (ended) {
        await server.close();
        return { ok: true };
      }
      tunnelAsked = true;
      const tunnel = await tunnels.start({ port: server.port, feature: "artifact-share" });
      void tunnel.stopped.then(() => { tunnelAsked = false; return end("tunnel-died"); });
      if (ended) {
        await tunnel.stop();
        return { ok: true };
      }
      const endsAt = minutes === null ? null : Date.now() + minutes * 60_000;
      const waitForEnd = () => {
        if (endsAt === null) return;
        const left = endsAt - Date.now();
        if (left <= 0) void end("expired");
        else timer = setTimeout(waitForEnd, Math.min(left, EXPIRY_CHECK_MS));
      };
      const url = server.open(tunnel.publicBaseUrl, endsAt);
      waitForEnd();
      show({ state: "running", mode, title, url, ...(server.number === undefined ? {} : { number: server.number }), endsAt });
      log.info({ mode, minutes }, "artifact share started");
      return { ok: true };
    } catch (error) {
      await server?.close();
      if (ended) return { ok: true };
      ended = true;
      endCurrent = null;
      show({ state: "idle" });
      if (!(error instanceof NgrokTunnelError)) return { ok: false, error: "start-failed" };
      return error.code === "in-use" && error.usedBy
        ? { ok: false, error: "in-use", usedBy: error.usedBy }
        : { ok: false, error: error.code === "in-use" ? "start-failed" : error.code };
    }
  }

  return { snapshot: () => state, start, stop: async () => { await endCurrent?.("stopped"); } };
}
