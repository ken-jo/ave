import { isAgentPluginMcpServerProjection } from "../marketplace/catalog/validate.js";
import { BundledPathRefusalError } from "../plugins/plugin-bundled-command.js";
import { requireMcpSubject, type AgentPluginMcpDiagnostic } from "../shared/agent-plugin-mcp-diagnostic.js";
import { isPortablePluginName } from "../shared/portable-plugin-name.js";
import type { LocalExecutionAuthority } from "../marketplace/content/service.js";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { AgentPluginComponents } from "../marketplace/catalog/types.js";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";
import { pluginDataRoot, refusePluginDataSymlinks, resolveBundledArgv } from "../plugins/resolve-bundled-argv.js";
import { portableLauncherLiteralIndexes } from "./portable-launcher.js";
import { agentPluginHttpLaunchFingerprint } from "./agent-plugin-http.js";
import { prepareBundledMcpProjection, type PreparedPluginMcpProjection } from "./plugin-mcp-projection.js";

export interface AgentPluginMcpActivation {
  packageName: string;
  localExecution?: LocalExecutionAuthority;
  version: string;
  generationRoot: string;
  dataDir: string;
  activationId: string;
  generationId: string;
  diagnosticSubjects: ReadonlyMap<string, string>;
  approvalDigests: Readonly<Record<string, string | null>>;
}

const CONTROL = /[\u0000-\u001f\u007f]/u;

function containedReference(value: string, root: string, label: string): string {
  const suffix = value.startsWith("./") ? value.slice(2)
    : value.startsWith("${PLUGIN_ROOT}/") ? value.slice("${PLUGIN_ROOT}/".length)
      : value.startsWith("${PLUGIN_DATA}/") ? value.slice("${PLUGIN_DATA}/".length) : "";
  if (suffix && (isAbsolute(suffix) || /^[A-Za-z]:/u.test(suffix) || suffix.includes("\\") || CONTROL.test(suffix)
    || suffix.split("/").some((part) => !part || part === "." || part === ".."))) {
    throw new BundledPathRefusalError(`${label} leaves its declared root`);
  }
  const realRoot = realpathSync(root);
  const candidate = suffix ? resolve(realRoot, suffix) : realRoot;
  if (!isResolvedPathWithin(realRoot, candidate)) throw new BundledPathRefusalError(`${label} leaves its declared root`);
  let existing = candidate;
  while (!existsSync(existing)) {
    const parent = resolve(existing, "..");
    if (parent === existing) throw new BundledPathRefusalError(`${label} leaves its declared root`);
    existing = parent;
  }
  if (!isResolvedPathWithin(realRoot, realpathSync(existing))) throw new BundledPathRefusalError(`${label} follows a symlink outside its root`);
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
  else throw new BundledPathRefusalError(`${label} is not a declared package or data path`);
  if (directory && (!existsSync(resolved) || !statSync(resolved).isDirectory())) throw new BundledPathRefusalError(`${label} is not a directory`);
  return resolved;
}

type PreparationFailure = Extract<AgentPluginMcpDiagnostic, { stage: "preparation" }>;

function isPathRefusal(error: unknown): boolean {
  return error instanceof BundledPathRefusalError
    || (error instanceof Error && ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""));
}

export function resolveRuntimeMcp(
  staticServers: AgentPluginComponents["mcpServers"],
  activation: AgentPluginMcpActivation,
): { projections: readonly PreparedPluginMcpProjection[]; diagnostics: readonly PreparationFailure[] } {
  if (!isPortablePluginName(activation.packageName) || !activation.version || !activation.generationId || !activation.activationId
    || !isAbsolute(activation.generationRoot) || !isAbsolute(activation.dataDir)) {
    throw new Error("Invalid Agent Plugin MCP activation identity");
  }
  const entries = Object.entries(staticServers).map(([localId, server]) => {
    if (!Object.hasOwn(activation.approvalDigests, localId)) throw new Error("Agent Plugin MCP server has no approval digest");
    const digest = activation.approvalDigests[localId];
    if ((digest !== null && (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)))
      || !isAgentPluginMcpServerProjection(server) || !localId || CONTROL.test(localId)) {
      throw new Error("Invalid Agent Plugin MCP projection or approval digest");
    }
    return { localId, server, approvalDigest: digest, diagnosticSubject: requireMcpSubject(activation.diagnosticSubjects, localId) };
  });
  if (Object.keys(activation.approvalDigests).length !== entries.length) throw new Error("Unexpected Agent Plugin MCP approval digest");

  // Both roots belong to the whole activation. A refusal here cannot be isolated to an entry.
  const dataRoot = entries.some(({ server }) => server.transport === "stdio")
    ? pluginDataRoot(activation.dataDir, "Agent Plugin MCP activation")
    : undefined;
  const packageRoot = dataRoot === undefined ? undefined : realpathSync(activation.generationRoot);
  if (packageRoot && !statSync(packageRoot).isDirectory()) throw new Error("Agent Plugin MCP generation is not a directory");
  const projections: PreparedPluginMcpProjection[] = [];
  const diagnostics: PreparationFailure[] = [];
  for (const { localId, server, approvalDigest, diagnosticSubject } of entries) {
    const owner = {
      pluginId: `${activation.localExecution ? "local-agent-plugin" : "agent-plugin"}/${activation.packageName}`,
      ...(activation.localExecution ? { localExecution: activation.localExecution } : {}),
      pluginVersion: activation.version,
      activationId: activation.activationId,
      generationId: activation.generationId,
      localId,
      diagnosticSubject,
      fingerprint: server.digest,
    };
    if (server.transport === "http") {
      const { digest: _digest, ...http } = server;
      projections.push(prepareBundledMcpProjection({ ...owner, fingerprint: agentPluginHttpLaunchFingerprint(server.digest) }, http, approvalDigest));
      continue;
    }
    if (!packageRoot || !dataRoot) throw new Error("Agent Plugin MCP filesystem roots were not prepared");
    const generationRoot = activation.localExecution?.componentDir("mcp", localId) ?? packageRoot;
    const generationReal = realpathSync(generationRoot);
    const roots = { ...activation, generationRoot };
    const label = "Agent Plugin MCP";
    let reason: PreparationFailure["reason"] = "working-directory";
    const { digest: _digest, ...staticConfig } = server;
    let config: typeof staticConfig;
    let fingerprint: string;
    try {
      const cwd = resolveValue(server.cwd, roots, `${label} cwd`, true);
      reason = "launch-path";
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
        [key, resolveValue(value, roots, `${label} env`, false)]));
      const [command, ...args] = resolved.argv;
      if (!command) throw new Error("Prepared MCP launch has no command");
      if (server.command.startsWith("./") && process.platform !== "win32") {
        reason = "package-executable";
        accessSync(command, constants.X_OK);
      }
      config = {
        ...staticConfig,
        command,
        args,
        cwd,
        env: { ...env, PLUGIN_ROOT: generationReal, PLUGIN_DATA: dataRoot },
      };
      fingerprint = resolved.fingerprint;
    } catch (error) {
      if (!isPathRefusal(error)) throw error;
      diagnostics.push({ packageName: activation.packageName, subject: diagnosticSubject,
        stage: "preparation", reason, severity: "warning" });
      continue;
    }
    projections.push(prepareBundledMcpProjection({ ...owner, fingerprint }, config, approvalDigest, {
      pluginDataDir: dataRoot,
      bundledPayloadRoot: generationReal,
    }));
  }
  return { projections: Object.freeze(projections), diagnostics: Object.freeze(diagnostics) };
}
