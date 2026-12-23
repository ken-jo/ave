import { realpathSync, statSync } from "node:fs";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import {
  getExtensionBackendPlan, getMcpHolderReadiness, getWindowsSandboxSubstrate, isExtensionConfinementForcedAtBoot,
  isPluginWorkerConfinementRequestedAtBoot,
} from "../permissions/sandbox-capability.js";
import { getAveHomePrivacyFailure } from "../shared/ave-home.js";
import { isAveHomeTrustPendingAtBoot } from "../shared/ave-home-trust.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { resolveHostLaunch, resolveStdioSpawnCommand, type StdioLaunch } from "./stdio-command.js";
import type { McpLaunchRoute, McpStdioServerConfig } from "./types.js";
import { userServerFingerprint } from "./user-server-trust.js";

interface StdioBoundary {
  global: boolean;
  forced: boolean;
  owner: boolean;
  holder: "ready" | "checking" | "absent" | "rejected";
  interlocked: boolean;
}

/** Inheritance delegates the actual start to the existing optional consent and native admission gates. */
export function decideStdioRoute(override: boolean | undefined, boundary: StdioBoundary): McpLaunchRoute {
  const { global, forced, owner, holder, interlocked } = boundary;
  if (override === false) return !forced && !interlocked && owner ? "unconfined" : "denied";
  if (override === undefined && !global && !forced) return "unconfined";
  if (holder === "checking") return "checking";
  if (holder === "ready") return "contained";
  if (override === true) return "restart";
  return forced || holder === "rejected" ? "denied" : "approval";
}

function hostInterlock(): string | undefined {
  const ancestor = getWindowsSandboxSubstrate()?.admittedAncestorBackend;
  if (ancestor === "mxc") return "mcp-confined-ancestor: Parent requires isolation";
  if (ancestor === "unknown") return "mcp-ancestor-unknown: Cannot verify parent isolation";
  if (isAveHomeTrustPendingAtBoot() || getAveHomePrivacyFailure() !== undefined) return "mcp-home-interlock: Home privacy is unverified";
  if (isExtensionConfinementForcedAtBoot()) return "mcp-isolation-forced: Extension isolation is forced locally";
  return undefined;
}

export function assertHostRouteAllowed(): void {
  const reason = hostInterlock();
  if (reason) throw new Error(reason);
}

export function stdioRoute(override: boolean | undefined, owner: boolean): McpLaunchRoute {
  return decideStdioRoute(override, {
    global: isPluginWorkerConfinementRequestedAtBoot(),
    forced: isExtensionConfinementForcedAtBoot(),
    interlocked: override === false && hostInterlock() !== undefined,
    holder: getExtensionBackendPlan()?.readiness === "rejected" ? "rejected" : getMcpHolderReadiness(),
    owner,
  });
}

/** The same resolved executable and launch definition must still be selected when the reviewed host process starts. */
export function reviewedHostImage(config: McpStdioServerConfig, launch?: StdioLaunch): { path: string; identity: string } {
  const { command, script } = launch
    ?? resolveHostLaunch(resolveStdioSpawnCommand(config.command, config.args), { PATH: process.env.PATH, ...config.env });
  const path = realpathSync.native(command);
  const files = script === undefined ? [path] : [path, realpathSync.native(script)];
  const identity = sha256Hex(JSON.stringify([userServerFingerprint({ ...config, sandboxEnabled: false }), ...files.flatMap(file => {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    return [file, String(dev), String(ino), String(size), String(mtimeNs), String(ctimeNs)];
  })]));
  return { path, identity };
}

export function requireLocalOwner(owner?: () => boolean): void {
  if (turnExtensionPolicyContext.getStore() !== undefined || !owner?.()) throw new Error("mcp-owner-required: A local desktop owner is required");
}
