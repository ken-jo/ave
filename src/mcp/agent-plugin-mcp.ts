import { isAgentPluginMcpServerProjection } from "../marketplace/catalog/validate.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { PayloadFile } from "../plugins/contribution-approval-digest.js";
import { anchorBundledCommand, BundledPathRefusalError } from "../plugins/plugin-bundled-command.js";
import { requireMcpSubject, type AgentPluginMcpDiagnostic } from "../shared/agent-plugin-mcp-diagnostic.js";
import { isPortablePluginName } from "../shared/portable-plugin-name.js";
import type { LocalExecutionAuthority } from "../marketplace/content/service.js";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { AgentPluginComponents } from "../marketplace/catalog/types.js";
import { pluginDataRoot } from "../plugins/resolve-bundled-argv.js";
import { expandPluginStdioValue, portableStdioCwd, portableStdioLaunchFingerprint, portableStdioOperand, usesLegacyStdioEvidence, validatePortableStdioEnvironment } from "./portable-stdio.js";
import { portableDirectoryIdentity, preparePortableStdioCwd, walkPortableStdioPath } from "./portable-stdio-paths.js";
import { inspectUnlinkedLocalPaths, withInspectedLocalRoute } from "../shared/local-path-io.js";
import { agentPluginHttpLaunchFingerprint } from "./agent-plugin-http.js";
import { prepareBundledMcpProjection, type PreparedPluginMcpProjection } from "./plugin-mcp-projection.js";
import { hostPlatform } from "../shared/platform.js";

export interface AgentPluginMcpActivation {
  packageName: string;
  localExecution?: LocalExecutionAuthority;
  version: string;
  generationRoot: string;
  dataDir: string;
  activationId: string;
  generationId: string;
  publisher?: string;
  diagnosticSubjects: ReadonlyMap<string, string>;
  approvalDigests: Readonly<Record<string, string | null>>;
  files: readonly Pick<PayloadFile, "path" | "data">[];
}

const CONTROL = /[\u0000-\u001f\u007f]/u;

type PreparationFailure = Extract<AgentPluginMcpDiagnostic, { stage: "preparation" }>;

function isPathRefusal(error: unknown): boolean {
  return error instanceof BundledPathRefusalError
    || (error instanceof Error && ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "ENETWORKSHAREPATH"].includes((error as NodeJS.ErrnoException).code ?? ""));
}

export async function resolveRuntimeMcp(
  staticServers: AgentPluginComponents["mcpServers"],
  activation: AgentPluginMcpActivation,
): Promise<{ projections: readonly PreparedPluginMcpProjection[]; diagnostics: readonly PreparationFailure[] }> {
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
  const hasStdio = entries.some(({ server }) => server.transport === "stdio");
  const { dataDir, generationRoot } = activation;
  const dataRoot = hasStdio ? await withInspectedLocalRoute(dataDir, () =>
    pluginDataRoot(dataDir, "Agent Plugin MCP activation")) : undefined;
  const dataIdentity = dataRoot === undefined ? undefined : await portableDirectoryIdentity(dataRoot);
  const packageRoot = hasStdio ? await withInspectedLocalRoute(generationRoot, () => {
    const resolved = realpathSync(generationRoot);
    if (!statSync(resolved).isDirectory()) throw new Error("Agent Plugin MCP generation is not a directory");
    return resolved;
  }) : undefined;
  const files = new Map(activation.files.map(file => [file.path, file.data]));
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
      publisher: activation.publisher,
      diagnosticSubject,
      fingerprint: server.digest,
    };
    if (server.transport === "http") {
      const { digest: _digest, ...http } = server;
      projections.push(prepareBundledMcpProjection({ ...owner, fingerprint: agentPluginHttpLaunchFingerprint(server.digest) }, http, approvalDigest));
      continue;
    }
    if (!packageRoot || !dataRoot || dataIdentity === undefined) throw new Error("Agent Plugin MCP filesystem roots were not prepared");
    const componentDir = activation.localExecution?.componentDir("mcp", localId);
    const generationReal = componentDir === undefined ? packageRoot
      : await withInspectedLocalRoute(componentDir, () => realpathSync(componentDir));
    const label = "Agent Plugin MCP";
    let reason: PreparationFailure["reason"] = "working-directory";
    const { digest: _digest, ...staticConfig } = server;
    let config: typeof staticConfig;
    let fingerprint: string;
    let effectiveApprovalDigest: string | null;
    let assertLaunchCurrent: () => void;
    try {
      const { cwd, assertCurrent } = await preparePortableStdioCwd(server.cwd, generationReal, dataRoot, dataIdentity);
      assertLaunchCurrent = assertCurrent;
      reason = "launch-path";
      const operand = portableStdioOperand(server);
      const legacy = usesLegacyStdioEvidence(server);
      validatePortableStdioEnvironment(server.env ?? {}, server.apiKeyEnv);
      if (server.args?.some(value => CONTROL.test(value))) throw new BundledPathRefusalError("MCP arguments contain control characters");
      if (!legacy && approvalDigest === null) throw new BundledPathRefusalError("MCP launch has no executable approval evidence");
      const argv = [server.command, ...(server.args ?? []).map(value => expandPluginStdioValue(value, generationReal, dataRoot))];
      // Admission, the component walk and the exact-byte check must share one decision.
      const [anchored] = await inspectUnlinkedLocalPaths([generationReal], () => {
        if (operand) {
          if (operand.index === 0) {
            reason = "package-executable";
            if (!operand.path.startsWith("server/")) throw new BundledPathRefusalError("MCP executable is outside the server directory");
          }
          const base = operand.index === 1 && operand.relativeToCwd ? cwd : generationReal;
          const suffix = operand.index === 1 ? operand.suffix : operand.path;
          const actual = walkPortableStdioPath(generationReal, base, suffix, true, false);
          if (actual !== resolve(generationReal, operand.path)) throw new BundledPathRefusalError("MCP code operand differs from the captured package file");
          argv[operand.index] = `./${operand.path}`;
        }
        const baseFingerprint = legacy ? server.digest : portableStdioLaunchFingerprint(server.digest, operand?.path);
        return anchorBundledCommand(generationReal, "plugin.json", argv, baseFingerprint, label, operand ? [operand.index] : [],
          (path, digest) => {
            const captured = files.get(path);
            if (captured === undefined || sha256Hex(captured) !== digest) {
              throw new BundledPathRefusalError("MCP code operand differs from the captured package bytes");
            }
          });
      });
      if (!anchored) throw new BundledPathRefusalError("MCP launch path has no stable local root");
      const [command, ...args] = anchored.command;
      if (!command) throw new Error("Prepared MCP launch has no command");
      if (operand?.index === 0 && process.platform !== "win32") accessSync(command, constants.X_OK);
      const env = Object.fromEntries(Object.entries(server.env ?? {}).map(([key, value]) =>
        [key, expandPluginStdioValue(value, generationReal, dataRoot)]));
      config = {
        ...staticConfig,
        command,
        args,
        cwd,
        env: Object.freeze({ ...env, PLUGIN_ROOT: generationReal, PLUGIN_DATA: dataRoot }),
      };
      Object.freeze(config.args);
      const cwdRoot = portableStdioCwd(server.cwd).root;
      // Tag substitutions at their source. Replacing substrings in the result
      // would also normalize unrelated literal paths and nested token spellings.
      const canonicalValue = (value: string, authored: string | undefined) =>
        authored !== undefined && value === expandPluginStdioValue(authored, generationReal, dataRoot)
          ? ["template", authored] : ["literal", value];
      const canonicalArgv = anchored.command.map((value, index) => index === operand?.index
        ? ["package-path", relative(generationReal, value)]
        : canonicalValue(value, server.args?.[index - 1]));
      const effective = sha256Hex(JSON.stringify([
        "agent-plugin-stdio-effective-v1", owner.pluginId, activation.localExecution?.sourceId ?? null,
        dataIdentity, canonicalArgv,
        [cwdRoot, relative(cwdRoot === "data" ? dataRoot : generationReal, cwd)],
        Object.entries(config.env ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => [
          hostPlatform.envKey(key),
          key === "PLUGIN_ROOT" ? ["root", "package"] : key === "PLUGIN_DATA" ? ["root", "data"]
            : canonicalValue(value, server.env?.[key]),
        ]),
      ]));
      fingerprint = sha256Hex(JSON.stringify([anchored.fingerprint, effective]));
      effectiveApprovalDigest = approvalDigest === null ? null : sha256Hex(JSON.stringify([approvalDigest, effective]));
    } catch (error) {
      if (!isPathRefusal(error)) throw error;
      diagnostics.push({ packageName: activation.packageName, subject: diagnosticSubject,
        stage: "preparation", reason, severity: "warning" });
      continue;
    }
    projections.push(prepareBundledMcpProjection({ ...owner, fingerprint }, config, effectiveApprovalDigest, {
      pluginDataDir: dataRoot,
      bundledPayloadRoot: generationReal,
      declarationApprovalDigest: approvalDigest,
      assertLaunchCurrent,
    }));
  }
  return { projections: Object.freeze(projections), diagnostics: Object.freeze(diagnostics) };
}
