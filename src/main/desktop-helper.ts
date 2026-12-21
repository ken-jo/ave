import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { lockWindowsExecutable } from "../../scripts/lib/windows-locked-executable.mjs";
import { windowsPeImageDigest } from "../../scripts/lib/windows-path-kind-image-digest.mjs";
import type { BootHost } from "../boot/host-runtime.js";
import { createLogger } from "../lib/logger.js";
import { assertMxcInstallAcl, findMachineInstallRoot } from "../permissions/mxc-install-acl.js";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY } from "../shared/ave-home.js";
import { attachWindowsHelper } from "../shared/windows-native-host.js";
import { showNativeError } from "./desktop-approval-presentation.js";
import { launchHelperDaemon, superviseHelperDaemon } from "./helper-daemon.js";
import { openFeatureNamespace, replaceNamespaceFile } from "./storage/feature-namespace.js";

declare const __AVE_HELPER_DAEMON_SHA256__: string | null;

async function stageHelper(source: string, digest: string) {
  assertAveHomeRuntimeBoundary();
  const runtime = openFeatureNamespace(AVE_HOME_RUNTIME_DIRECTORY, undefined, { role: "authority" });
  const held = lockWindowsExecutable(source);
  try {
    if (windowsPeImageDigest(held.bytes) !== digest) throw new Error("Helper daemon staging digest mismatch");
    await replaceNamespaceFile(runtime, "ave-core.exe", held.bytes);
    return join(runtime.dir, "ave-core.exe");
  } finally {
    held.close();
  }
}

export async function startDesktopHelper(host: BootHost): Promise<void> {
  const digest = __AVE_HELPER_DAEMON_SHA256__;
  if (!digest) throw new Error("Helper daemon build pin unavailable");
  const source = join(host.resourcePath, "ave-core", process.arch, "ave-core.exe");
  const verifyLocation = () => {
    if (!host.isPackaged) return assertAveHomeRuntimeBoundary();
    const root = findMachineInstallRoot(createRequire(import.meta.url)("koffi"), process.execPath);
    if (!root || relative(join(root, "resources"), host.resourcePath)) throw new Error("Helper daemon install root unavailable");
    assertMxcInstallAcl(process.execPath, host.resourcePath);
    assertMxcInstallAcl(source, join(host.resourcePath, "ave-core", process.arch));
  };
  const launch = async () => {
    const image = host.isPackaged ? source : await stageHelper(source, digest);
    const session = await launchHelperDaemon(image, digest, verifyLocation);
    attachWindowsHelper(session);
    return session;
  };
  const log = createLogger("helper-daemon");
  const report = (error: unknown) => {
    log.error({ err: error }, "Helper daemon unavailable");
    void showNativeError("Ave", "The Windows helper daemon is unavailable. Restart Ave and check the application log.")
      .catch(failure => log.error({ err: failure }, "Helper daemon diagnostic failed"));
  };
  const started = superviseHelperDaemon(launch, report);
  const close = host.close.bind(host);
  host.close = async () => {
    try {
      const stop = await started;
      await stop();
    } catch (error) {
      log.error({ err: error }, "Helper daemon shutdown failed");
    } finally {
      await close();
    }
  };
  try {
    await started;
  } catch (error) {
    report(error);
    throw error;
  }
}
