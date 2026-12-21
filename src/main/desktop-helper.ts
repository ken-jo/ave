import { join, relative } from "node:path";
import { lockWindowsExecutable } from "../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../scripts/lib/windows-path-kind-image-digest.mjs";
import type { BootHost } from "../boot/host-runtime.js";
import { createLogger } from "../lib/logger.js";
import { assertMxcInstallAcl, findCurrentMachineInstallRoot } from "../permissions/mxc-install-acl.js";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY } from "../shared/ave-home.js";
import { showNativeError } from "./desktop-approval-presentation.js";
import { launchHelperDaemon, superviseHelperDaemon } from "./helper-daemon.js";
import { macDaemonPolicy } from "./posix-helper-process.js";
import { openFeatureNamespace, replaceAuthorityNamespaceFile } from "./storage/feature-namespace.js";

declare const __AVE_HELPER_DAEMON_SHA256__: string | null;

async function stageHelper(source: string, digest: string) {
  assertAveHomeRuntimeBoundary();
  const runtime = openFeatureNamespace(AVE_HOME_RUNTIME_DIRECTORY, undefined, { role: "authority" });
  const held = lockWindowsExecutable(source);
  try {
    if (windowsPeImageDigest(held.bytes) !== digest) throw new Error("Helper daemon staging digest mismatch");
    await replaceAuthorityNamespaceFile(runtime, "ave-core.exe", held.bytes);
    return join(runtime.dir, "ave-core.exe");
  } finally {
    held.close();
  }
}

export async function startDesktopHelper(host: BootHost): Promise<void> {
  const log = createLogger("helper-daemon");
  if (process.platform === "darwin" && !macDaemonPolicy(host.isPackaged)) {
    log.warn("Helper daemon opt-in ignored without a pinned release signer. Using one-shot helpers.");
    return;
  }
  const digest = __AVE_HELPER_DAEMON_SHA256__;
  if (!digest) throw new Error("Helper daemon build pin unavailable");
  const source = join(host.resourcePath, "ave-core", process.arch, process.platform === "win32" ? "ave-core.exe" : "ave-core");
  const verifyLocation = () => {
    if (!host.isPackaged) return assertAveHomeRuntimeBoundary();
    const root = findCurrentMachineInstallRoot();
    if (!root || relative(join(root, "resources"), host.resourcePath)) throw new Error("Helper daemon install root unavailable");
    assertMxcInstallAcl(process.execPath, host.resourcePath);
    assertMxcInstallAcl(source, join(host.resourcePath, "ave-core", process.arch));
  };
  const launch = async () => {
    if (process.platform !== "win32") return launchHelperDaemon(source, digest, { packaged: host.isPackaged });
    const image = host.isPackaged ? source : await stageHelper(source, digest);
    return launchHelperDaemon(image, digest, { verifyLocation });
  };
  const report = (error: unknown) => {
    log.error({ err: error }, "Helper daemon unavailable");
    void showNativeError("Ave", "The helper daemon is unavailable. Restart Ave and check the application log.")
      .catch(failure => log.error({ err: failure }, "Helper daemon diagnostic failed"));
  };
  const started = superviseHelperDaemon(launch, report);
  const close = host.close.bind(host);
  const closeWithHelper = async () => {
    try {
      const stop = await started;
      await stop();
    } catch (error) {
      log.error({ err: error }, "Helper daemon shutdown failed");
    } finally {
      await close();
    }
  };
  host.close = closeWithHelper;
  try {
    await started;
  } catch (error) {
    if (host.close === closeWithHelper) host.close = close;
    throw error;
  }
}
