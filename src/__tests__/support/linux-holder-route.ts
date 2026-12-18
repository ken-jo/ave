// Linux with its holder route on: what boot's holder canary would publish, set up for a suite that drives real holders
// (the pinned launcher, the filter helper and the system bwrap). Where any of them is missing this throws: a suite that
// requires sandbox cases fails rather than skips.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { vi } from "vitest";
import { isContainerHolderRouteEnabled } from "../../shared/container-platform.js";
import { startEgressRelayService, stopEgressRelayService, type EgressRelayAsk } from "../../permissions/egress-relay/relay.js";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import { drainMxcHolderLifetimes } from "../../permissions/mxc-holder-lifetime.js";
import { linuxHolderBwrap, requireMxcLinuxShellPrograms } from "../../permissions/mxc-linux.js";
import { establishLinuxCaptureFolder } from "../../permissions/mxc-linux-holder-launch.js";
import seccompPins from "../../permissions/mxc-linux-seccomp-pins.json" with { type: "json" };
import { currentMxcRuntimeHost, establishMxcRuntimeRoot, requireMxcContainerStartRoot, _forgetMxcRuntimeRootForTest, _liveMxcRunRootsForTest } from "../../permissions/mxc-runtime-root.js";
import { setLinuxHolderSupport, setPluginWorkerConfinementRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { raceWithTimeout } from "../../shared/abortable-deadline.js";
import { containerHolderStartMs, containerHolderStopMs, TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { releaseHolderTestWorkspace } from "./holder-test-workspace.js";

/** True where plugin children, workers, MCP servers and hooks run as Linux holders rather than in the wrap. */
export const LINUX_HOLDER_ROUTE = process.platform === "linux" && isContainerHolderRouteEnabled("linux");

export interface ProvenLinuxHolderRouteFixture {
  /** Wait for holder shutdown before undoing the relay, proof, canary result and runtime root. */
  release(): Promise<void>;
}

/**
 * Publishes a proven holder route, the canary's `available`, and (unless `extensions: false`) a boot that requested
 * extension isolation. The container runtime root gets a base of its own outside the Ave home. `ask` answers the
 * holders' relay; it denies by default.
 */
export async function provenLinuxHolderRouteFixture(
  options: { readonly ask?: EgressRelayAsk; readonly extensions?: boolean } = {},
): Promise<ProvenLinuxHolderRouteFixture> {
  if (!LINUX_HOLDER_ROUTE) throw new Error("provenLinuxHolderRouteFixture needs Linux with the holder route on");
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-holder-route-")));
  vi.stubEnv("AVE_TEST_SANDBOX_BASE", base);
  const cache = currentMxcRuntimeHost().cacheHome;
  let released: Promise<void> | undefined;
  let relayStarted = false;
  let runtimeRoot: string | undefined;
  const release = () => released ??= (async () => {
    try {
      if (runtimeRoot !== undefined) {
        const root = runtimeRoot;
        const waitMs = TOOL_TIMEOUT_POLICY.mxcLinuxShellProbeMs + containerHolderStartMs("linux") + containerHolderStopMs("linux");
        // Online holders register before creating staging. Offline holders keep their run roots until release,
        // including when the browser runner returns an error before its background release finishes.
        await raceWithTimeout(drainMxcHolderLifetimes(), waitMs,
          () => new Error(`Timed out draining Linux holder lifetimes under ${base}`));
        await vi.waitFor(() => {
          const pending = _liveMxcRunRootsForTest(root);
          if (pending.length > 0) throw new Error(`Linux holder cleanup is unverified under ${base}: ${pending.join(", ")}`);
        }, { timeout: waitMs });
      }
    } finally {
      setProvenLinuxHolderRoute(undefined);
      setLinuxHolderSupport(undefined);
      if (options.extensions !== false) setPluginWorkerConfinementRequestedAtBoot(false);
      if (relayStarted) await stopEgressRelayService();
    }
    _forgetMxcRuntimeRootForTest(cache);
    rmSync(base, { recursive: true, force: true });
    releaseHolderTestWorkspace();
  })();
  // A refused fixture is undone before it fails, or the next case's own start finds this one's relay still running.
  try {
    establishMxcRuntimeRoot();
    const programs = await requireMxcLinuxShellPrograms({ resourcePath: resolve("resources"), isPackaged: false });
    const root = requireMxcContainerStartRoot();
    const pin = seccompPins[process.arch === "arm64" ? "arm64" : "x64"];
    startEgressRelayService({ ask: options.ask ?? (async () => false) });
    relayStarted = true;
    setProvenLinuxHolderRoute({
      programs, helperSha256: pin, captureFolder: establishLinuxCaptureFolder(root, programs.helper, pin),
      bwrap: linuxHolderBwrap("/usr/bin/bwrap"),
    });
    runtimeRoot = root;
    setLinuxHolderSupport({ state: "available" });
    if (options.extensions !== false) setPluginWorkerConfinementRequestedAtBoot(true);
  } catch (error) {
    await release();
    throw error;
  }
  return { release };
}
