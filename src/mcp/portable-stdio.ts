import { sha256Hex } from "../lib/hex-digest-equal.js";
import { assertConfiguredLauncherEnvironment } from "../permissions/launcher-environment.js";
import { BundledPathRefusalError, isBundledPathLikeToken } from "../plugins/plugin-bundled-command.js";
import { isSandboxWrapperEnvKey } from "../tools/safe-env.js";
import { portableLauncherLiteralIndexes } from "./portable-launcher.js";
import { isSafeMcpEnvironmentName } from "./safe-names.js";
import { platformFor } from "../shared/platform.js";

// biome-ignore lint/suspicious/noControlCharactersInRegex: native launch inputs cannot contain these characters.
const CONTROL = /[\u0000-\u001f\u007f]/u;
const ROOT_TOKEN = `\${PLUGIN_ROOT}`;
const DATA_TOKEN = `\${PLUGIN_DATA}`;
const BACKEND_ENV_NAMES = new Set([
  "TMP", "TEMP", "TMPDIR", "PWD", "OLDPWD", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PROGRAMDATA",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "MXC_FFI_DIR", "MXC_BIN_DIR",
]);

interface StdioDeclaration {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

export function expandPluginStdioValue(value: string, packageRoot: string, dataRoot: string): string {
  return value.replace(/\$\{PLUGIN_(?:ROOT|DATA)\}/gu, token => token === ROOT_TOKEN ? packageRoot : dataRoot);
}

export function portableStdioCwd(cwd = ROOT_TOKEN): { root: "package" | "data"; suffix: string; expands: boolean } {
  const root = cwd === DATA_TOKEN || cwd.startsWith(`${DATA_TOKEN}/`) ? "data" : "package";
  const token = root === "data" ? DATA_TOKEN : ROOT_TOKEN;
  const rooted = `${token}/`;
  const prefix = cwd === token ? token : cwd.startsWith(rooted) ? rooted : "./";
  if (!cwd.startsWith(prefix)) throw new BundledPathRefusalError("MCP cwd must be relative to a plugin root");
  const suffix = cwd.slice(prefix.length);
  if (CONTROL.test(suffix) || suffix.includes("\\") || suffix.startsWith("/")) {
    throw new BundledPathRefusalError("MCP cwd has an invalid path");
  }
  const expands = hasRootPlaceholder(suffix);
  if (!expands) normalizeWithinRoot("", suffix);
  return { root, suffix, expands };
}

function hasRootPlaceholder(value: string): boolean {
  return value.includes(ROOT_TOKEN) || value.includes(DATA_TOKEN);
}

function normalizeWithinRoot(base: string, suffix: string): string {
  const segments = base ? base.split("/") : [];
  for (const segment of suffix.split("/")) {
    if (segment === "..") {
      if (segments.pop() === undefined) throw new BundledPathRefusalError("MCP launch path leaves its root");
    } else if (segment !== "" && segment !== ".") {
      segments.push(segment);
    }
  }
  return segments.join("/");
}

/** Only the executable and the interpreter's code operand are package paths. */
export function portableStdioOperand(server: StdioDeclaration):
  { index: 0; path: string } | { index: 1; path: string; relativeToCwd: boolean; suffix: string } | undefined {
  if (server.command.startsWith("./")) {
    const path = server.command.slice(2);
    if (!path || path !== normalizeWithinRoot("", path) || path.includes("\\") || path.includes("${") || CONTROL.test(path)) {
      throw new BundledPathRefusalError("MCP executable is not a canonical package path");
    }
    return { index: 0, path };
  }
  if (server.command !== "node" && server.command !== "bun") return undefined;
  const operand = server.args?.[0];
  if (!operand) throw new BundledPathRefusalError("MCP interpreter requires a package file");
  const rooted = operand.startsWith(`${ROOT_TOKEN}/`);
  const cwd = portableStdioCwd(server.cwd);
  if ((!rooted && (!operand.startsWith("./") || cwd.root !== "package" || cwd.expands))
    || CONTROL.test(operand) || operand.includes("\\")) throw new BundledPathRefusalError("MCP interpreter requires a package file");
  const suffix = operand.slice(rooted ? ROOT_TOKEN.length + 1 : 2);
  if (hasRootPlaceholder(suffix) || suffix.startsWith("/")) throw new BundledPathRefusalError("MCP interpreter requires a package file");
  const path = normalizeWithinRoot(rooted ? "" : normalizeWithinRoot("", cwd.suffix), suffix);
  if (!path) throw new BundledPathRefusalError("MCP interpreter requires a package file");
  return { index: 1, path, relativeToCwd: !rooted, suffix };
}

export function validatePortableStdioEnvironment(
  env: Readonly<Record<string, string>>, apiKeyEnv?: string, platform = process.platform,
): void {
  const names = new Set<string>();
  const fold = platformFor(platform).envKey;
  for (const [key, value] of Object.entries(env)) {
    if (!isPortableStdioEnvironmentName(key) || value.includes("\0") || names.has(fold(key))
      || (apiKeyEnv !== undefined && fold(key) === fold(apiKeyEnv))) {
      throw new BundledPathRefusalError("MCP environment contains a reserved or duplicate assignment");
    }
    names.add(fold(key));
  }
  if (apiKeyEnv !== undefined && !isPortableStdioEnvironmentName(apiKeyEnv)) {
    throw new BundledPathRefusalError("MCP credential environment name is reserved");
  }
  try {
    assertConfiguredLauncherEnvironment(env);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "launcher-environment-refused") throw error;
    throw new BundledPathRefusalError("MCP launch environment is not admissible");
  }
}

function isPortableStdioEnvironmentName(key: string): boolean {
  const upper = key.toUpperCase();
  return isSafeMcpEnvironmentName(key) && !BACKEND_ENV_NAMES.has(upper) && !isSandboxWrapperEnvKey(key)
    && !upper.startsWith("AVE_MXC_");
}

/** Carry legacy receipts only for declarations whose old and new launch inputs agree on all supported routes. */
export function usesLegacyStdioEvidence(server: StdioDeclaration): boolean {
  const args = server.args ?? [];
  const operand = portableStdioOperand(server);
  const cwd = portableStdioCwd(server.cwd);
  const literalIndexes = portableLauncherLiteralIndexes("stdio", server.command, args);
  const legacyPath = (value: string) => value !== "" && value.split("/").every(part => part && part !== "." && part !== "..");
  if (cwd.suffix.includes("${") || (cwd.suffix ? !legacyPath(cwd.suffix) : server.cwd?.endsWith("/") === true)) return false;
  if (operand?.index === 1) {
    const script = args[0];
    if (script === undefined) throw new Error("MCP interpreter operand disappeared");
    const legacyScript = script.startsWith("./") ? script.slice(2) : script.slice(ROOT_TOKEN.length + 1);
    if (!legacyPath(legacyScript) || legacyScript.includes("${") || operand.path !== legacyScript) return false;
  }
  return args.every((value, index) => {
    if (operand?.index === index + 1) return true;
    if (CONTROL.test(value) || value.includes("${")) return value === DATA_TOKEN && !literalIndexes.includes(index + 1);
    return literalIndexes.includes(index + 1)
      ? !value.includes("\\") && !value.startsWith(".") && !value.includes("..")
      : !isBundledPathLikeToken(value);
  })
    && Object.entries(server.env ?? {}).every(([key, value]) =>
      key === key.toUpperCase() && !CONTROL.test(value) && !value.includes("${") && !value.startsWith("./"));
}

export function portableStdioLaunchFingerprint(componentDigest: string, operandPath?: string): string {
  return sha256Hex(["agent-plugin-stdio-launch-v2", componentDigest, operandPath ?? ""].join("\0"));
}

/** For changed behavior, inspect only inputs that select code. The declaration binds every opaque value. */
export function portableStdioApprovalArgv(server: StdioDeclaration, operand = portableStdioOperand(server)): readonly string[] {
  const args = server.args ?? [];
  if (operand?.index === 0) return [`./${operand.path}`];
  if (operand?.index === 1) return [server.command, `./${operand.path}`];
  const indexes = portableLauncherLiteralIndexes("stdio", server.command, args);
  const operandIndex = indexes.at(-1);
  const last = operandIndex === undefined ? undefined : args[operandIndex - 1];
  if (!last) throw new Error("MCP launcher target disappeared");
  if (server.command === "docker") return [server.command, "run", last];
  if (server.command === "uvx") {
    const [first, separateTarget] = args;
    const target = first === "--from" ? separateTarget : first?.replace(/^--from=/u, "");
    if (!target) throw new Error("MCP launcher target disappeared");
    return [server.command, target];
  }
  return [server.command, last];
}
