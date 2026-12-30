import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { readFileSync } from "node:fs";
import { readWindowsBootDacls } from "../shared/windows-path-facts.js";
import { readWindowsLaunchAccount } from "./windows-launch-account.js";
import { INTERPRETERS, PACKAGE_RUNNERS, programName, SHELLS, WRAPPERS } from "./rules/shell-prefix-values.js";
import { captureWindowsLaunchBase, captureWindowsLaunchFile, captureWindowsLaunchPath } from "./windows-launch-identity.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { isCredentialKey, maskSensitiveData, scrubDiagnosticSecrets } from "../shared/dlp.js";
import { MxcProcessContractError } from "./mxc-extension-errors.js";
import { fingerprintWindowsExtensionEnvironment, sealWindowsExtensionDefinition, type ExactLaunchDefinition } from "./windows-extension-trust.js";
import type { TrustedHostCause, WindowsExtensionDefinition, WindowsExtensionInvocation, WindowsExtensionRequest } from "./windows-extension-launch.js";

function displayArguments(args: readonly string[], display: (value: string) => string): string[] {
  let redactNext = false;
  return args.map(argument => {
    if (redactNext) {
      redactNext = false;
      return "[redacted]";
    }
    const option = /^((?:--?|\/)[\w.-]+)([=:])?/u.exec(argument);
    if (!option || (!option[2] && option[0] !== argument)) return display(argument);
    const key = option[1];
    if (!key) return display(argument);
    if (!isCredentialKey(key) && !/authorization|passphrase/iu.test(key)) return display(argument);
    redactNext = option[2] === undefined;
    return redactNext ? display(key) : `${key}=[redacted]`;
  });
}

function freezeDefinition<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDefinition(child);
    Object.freeze(value);
  }
  return value;
}

function currentWindowsOwner(facts: { currentUserSid: string; elevated: boolean } | undefined, ineligible: () => MxcProcessContractError): string {
  if (!facts?.currentUserSid || facts.elevated) throw ineligible();
  return facts.currentUserSid;
}

const WINDOWS_MCP_CODE_RUNNERS = new Set([
  ...SHELLS, ...INTERPRETERS, ...WRAPPERS, ...PACKAGE_RUNNERS,
  "py", "pyw", "uv", "java", "javaw", "dotnet", "cscript", "wscript", "mshta", "rundll32", "regsvr32",
].map(name => name.toLowerCase()));

// Skip only startup flags that take no operand and preserve direct script execution.
const NODE_MCP_STARTUP_FLAGS = new Set(["--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--enable-source-maps"]);
const PYTHON_MCP_STARTUP_FLAGS = new Set(["-B", "-E", "-I", "-O", "-OO", "-P", "-q", "-s", "-S", "-u", "-v"]);
const RUBY_MCP_STARTUP_FLAGS = new Set(["-w", "-W0", "-W1", "-W2", "--disable-gems"]);

class McpEntryScriptUnidentifiedError extends MxcProcessContractError {
  readonly code = "mcp-entry-script-unidentified";

  constructor() {
    super("Cannot identify the MCP entry script");
    this.name = "McpEntryScriptUnidentifiedError";
  }
}

/** A direct image has no script operands to seal. A code runner requires a resolved script. */
function reviewedWindowsMcpScripts(command: string, args: readonly string[], cwd: string, assertPathsAllowed?: (paths: readonly string[]) => void): ExactLaunchDefinition["scripts"] {
  const executable = win32.basename(command).toLowerCase();
  const image = programName(executable);
  let script: string | undefined;
  if (/^(?:node|nodejs|python(?:3(?:\.\d+)?)?|ruby)$/u.test(image)) {
    const flags = image.startsWith("python") ? PYTHON_MCP_STARTUP_FLAGS
      : image === "ruby" ? RUBY_MCP_STARTUP_FLAGS : NODE_MCP_STARTUP_FLAGS;
    const index = args.findIndex(arg => !flags.has(arg));
    if (index >= 0) script = args[index] === "--" ? args[index + 1] : args[index];
  } else if (image === "bun") {
    const operand = args[0];
    if (operand && (operand.startsWith("./") || /^[A-Za-z]:[\\/]/u.test(operand))) script = operand;
  } else if (image === "powershell" || image === "pwsh") {
    const index = args.findIndex(arg => !/^-(?:noprofile|nologo|noninteractive)$/iu.test(arg));
    const option = index < 0 ? undefined : /^-file(?::(.+))?$/iu.exec(args[index] ?? "");
    if (option) script = option[1] ?? args[index + 1];
  } else if (executable.endsWith(".exe") && !WINDOWS_MCP_CODE_RUNNERS.has(image) && !/^pythonw?(?:\d+(?:\.\d+)*)?$/u.test(image)) {
    return [];
  }
  if (!script || script.startsWith("-")) throw new McpEntryScriptUnidentifiedError();
  const path = win32.resolve(cwd, script);
  assertPathsAllowed?.([path]);
  return [captureWindowsLaunchFile(path, () => new McpEntryScriptUnidentifiedError())];
}

function packagedBootstrapDefinition(archivePath: string, entry: string, refusal: () => MxcProcessContractError): NonNullable<ExactLaunchDefinition["packagedBootstrap"]> {
  const member = win32.relative(archivePath, entry);
  if (win32.basename(archivePath).toLowerCase() !== "app.asar" || !member || win32.isAbsolute(member)
    || member === ".." || member.startsWith("..\\")) throw refusal();
  const archive = captureWindowsLaunchPath(archivePath, "file");
  if (win32.normalize(archivePath).toUpperCase() !== archive.path.toUpperCase()) throw refusal();
  const digest = createHash("sha256").update(readFileSync(win32.join(archive.path, member))).digest("hex");
  if (canonicalStringify(captureWindowsLaunchPath(archivePath, "file")) !== canonicalStringify(archive)) throw refusal();
  return { archive, member, digest };
}

export async function prepareWindowsDefinition(
  input: WindowsExtensionRequest, key: Buffer, cause: TrustedHostCause,
  ineligible: () => MxcProcessContractError, refusal: () => MxcProcessContractError,
  launch: WindowsExtensionDefinition, assertPathsAllowed: (paths: readonly string[]) => void,
  signal: AbortSignal, assertLaunchAllowed: () => void,
) {
  const projectDefinition = (value: WindowsExtensionDefinition, initialOwner?: string): ExactLaunchDefinition => {
    value.assertPackageCurrent?.();
    const { image, cwd, project } = captureWindowsLaunchBase(value.command, value.cwd, value.project);
    if (initialOwner !== undefined && canonicalStringify(cwd) !== canonicalStringify(observedCwd)) throw refusal();
    const scriptPaths = value.scripts ?? [];
    const archive = value.bootstrapArchive;
    const entry = scriptPaths[0];
    if (archive && (input.kind !== "plugin-child" || !entry || entry !== value.args[0])) throw refusal();
    return {
      kind: input.kind, componentId: input.componentId, source: value.source, generation: value.generation,
      owner: initialOwner ?? currentWindowsOwner(readWindowsLaunchAccount(cwd), ineligible), command: value.commandDefinition ?? value.command,
      packageHash: value.packageHash ?? null,
      project,
      image, scripts: input.kind === "mcp-stdio"
        ? reviewedWindowsMcpScripts(image.path, value.args, cwd.path, initialOwner === undefined ? undefined : assertPathsAllowed)
        : (archive ? scriptPaths.slice(1) : scriptPaths).map(path => captureWindowsLaunchFile(path)),
      argv: [...value.args],
      ...(archive && entry ? { packagedBootstrap: packagedBootstrapDefinition(archive, entry, refusal) } : {}),
      cwd, route: "ordinary-windows", cause: structuredClone(cause),
      environmentFingerprint: fingerprintWindowsExtensionEnvironment(input.hookInvocation?.environmentConfiguration ?? value.environment, key),
    };
  };
  // The card may be prepared asynchronously. Creation always remeasures the owner and
  // complete definition inline, including the actual invocation from the adapter.
  const observedCwd = captureWindowsLaunchPath(launch.cwd, "dir");
  const [account] = await readWindowsBootDacls([observedCwd.path], { signal });
  signal.throwIfAborted();
  input.assertCurrent();
  assertLaunchAllowed();
  const launchEnvironment = Object.freeze({ ...launch.environment });
  const definition = freezeDefinition(projectDefinition(launch, currentWindowsOwner(account?.exists ? account : undefined, ineligible)));
  function matchesLaunch(seal: string, current: WindowsExtensionDefinition, prepared?: WindowsExtensionInvocation): boolean {
    const matches = (value: WindowsExtensionDefinition) => sealWindowsExtensionDefinition(projectDefinition(value), key) === seal;
    return matches(current) && (!prepared || (matches({ ...current, ...prepared })
      && canonicalStringify(prepared.environment) === canonicalStringify(launchEnvironment)));
  }
  return { definition, launchEnvironment, matchesLaunch };
}

export function trustedStartCard(input: WindowsExtensionRequest, startKey: string, definition: ExactLaunchDefinition, identity: string) {
  const display = (value: string) => maskSensitiveData(value).masked.slice(0, 500);
  const cause = definition.cause;
  return { key: startKey, identity, kind: input.kind, label: display(input.componentId), cause: "no-backend",
    trustedWindows: { source: display(definition.source), cwd: display(definition.cwd.path),
      command: cause.code === "image-path-unverified" ? maskSensitiveData(definition.image.path).masked : display(definition.image.path),
      argv: displayArguments(definition.argv, value => maskSensitiveData(scrubDiagnosticSecrets(value)).masked), reason: cause.code } } as const;
}
