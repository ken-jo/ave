import type { LocalExecutionAuthority } from "../marketplace/content/service.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { AgentPluginComponents } from "../marketplace/catalog/types.js";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";
import { pluginDataRoot, refusePluginDataSymlinks, resolveBundledArgv } from "../plugins/resolve-bundled-argv.js";
import { portableLauncherLiteralIndexes } from "./portable-launcher.js";
import { prepareBundledMcpProjection, type PreparedPluginMcpProjection } from "./plugin-mcp-projection.js";

export interface AgentPluginMcpActivation {
  packageName: string;
  localExecution?: LocalExecutionAuthority;
  version: string;
  generationRoot: string;
  dataDir: string;
  activationId: string;
  generationId: string;
  approvalDigests: Readonly<Record<string, string | null>>;
}

const CONTROL = /[\u0000-\u001f\u007f]/u;

function containedReference(value: string, root: string, label: string): string {
  const suffix = value.startsWith("./") ? value.slice(2)
    : value.startsWith("${PLUGIN_ROOT}/") ? value.slice("${PLUGIN_ROOT}/".length)
      : value.startsWith("${PLUGIN_DATA}/") ? value.slice("${PLUGIN_DATA}/".length) : "";
  if (suffix && (isAbsolute(suffix) || /^[A-Za-z]:/u.test(suffix) || suffix.includes("\\") || CONTROL.test(suffix)
    || suffix.split("/").some((part) => !part || part === "." || part === ".."))) {
    throw new Error(`${label} leaves its declared root`);
  }
  const realRoot = realpathSync(root);
  const candidate = suffix ? resolve(realRoot, suffix) : realRoot;
  if (!isResolvedPathWithin(realRoot, candidate)) throw new Error(`${label} leaves its declared root`);
  let existing = candidate;
  while (!existsSync(existing)) {
    const parent = resolve(existing, "..");
    if (parent === existing) throw new Error(`${label} leaves its declared root`);
    existing = parent;
  }
  if (!isResolvedPathWithin(realRoot, realpathSync(existing))) throw new Error(`${label} follows a symlink outside its root`);
  return candidate;
}

function resolveValue(value: string, activation: AgentPluginMcpActivation, label: string, directory: boolean): string {
  let resolved: string;
  if (value === "${PLUGIN_ROOT}") resolved = containedReference(value, activation.generationRoot, label);
  else if (value.startsWith("${PLUGIN_ROOT}/") || value.startsWith("./")) resolved = containedReference(value, activation.generationRoot, label);
  else if (value === "${PLUGIN_DATA}" || value.startsWith("${PLUGIN_DATA}/")) {
    // Env values and cwd follow the argv rule: the root may not be a link, and neither may anything under it, because the
    // plugin can repoint a link after this check.
    const dataRoot = pluginDataRoot(activation.dataDir, label);
    resolved = containedReference(value, dataRoot, label);
    if (value !== "${PLUGIN_DATA}") refusePluginDataSymlinks(dataRoot, value.slice("${PLUGIN_DATA}/".length), label);
  }
  else if (!directory && !value.includes("${") && !CONTROL.test(value)) return value;
  else throw new Error(`${label} is not a declared package or data path`);
  if (directory && (!existsSync(resolved) || !statSync(resolved).isDirectory())) throw new Error(`${label} is not a directory`);
  return resolved;
}

export function resolveRuntimeMcp(
  staticServers: AgentPluginComponents["mcpServers"],
  activation: AgentPluginMcpActivation,
): readonly PreparedPluginMcpProjection[] {
  const projections: PreparedPluginMcpProjection[] = [];
  for (const [localId, server] of Object.entries(staticServers)) {
    if (!Object.hasOwn(activation.approvalDigests, localId)) throw new Error(`agent plugin ${activation.packageName} MCP ${localId} has no approval digest`);
    const approvalDigest = activation.approvalDigests[localId]!;
    const owner = {
      pluginId: `${activation.localExecution ? "local-agent-plugin" : "agent-plugin"}/${activation.packageName}`,
      ...(activation.localExecution ? { localExecution: activation.localExecution } : {}),
      pluginVersion: activation.version,
      activationId: activation.activationId,
      generationId: activation.generationId,
      localId,
      fingerprint: server.digest,
    };
    if (server.transport === "http") {
      const { digest: _digest, ...config } = server;
      projections.push(prepareBundledMcpProjection(owner, config, approvalDigest));
      continue;
    }
    const generationRoot = activation.localExecution?.componentDir("mcp", localId) ?? activation.generationRoot;
    const roots = { ...activation, generationRoot };
    const label = `agent plugin ${activation.packageName} MCP ${localId}`;
    const argv = [server.command, ...(server.args ?? [])];
    const resolved = resolveBundledArgv({
      generationRoot,
      dataDir: activation.dataDir,
      argv,
      baseFingerprint: server.digest,
      label,
      policy: "mcp",
      launcherLiteralIndexes: portableLauncherLiteralIndexes(localId, server.command, server.args ?? []),
    });
    const env = Object.fromEntries(Object.entries(server.env ?? {}).map(([key, value]) =>
      [key, resolveValue(value, roots, `${label}.env.${key}`, false)]));
    const { digest: _digest, ...staticConfig } = server;
    const config = {
      ...staticConfig,
      command: resolved.argv[0],
      args: resolved.argv.slice(1),
      cwd: resolveValue(server.cwd, roots, `${label}.cwd`, true),
      env: { ...env, PLUGIN_ROOT: realpathSync(generationRoot), PLUGIN_DATA: realpathSync(activation.dataDir) },
    };
    projections.push(prepareBundledMcpProjection({ ...owner, fingerprint: resolved.fingerprint }, config, approvalDigest, {
      pluginDataDir: realpathSync(activation.dataDir),
      bundledPayloadRoot: realpathSync(generationRoot),
    }));
  }
  return Object.freeze(projections);
}
