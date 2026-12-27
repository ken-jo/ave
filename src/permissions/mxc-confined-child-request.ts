import { win32 as winPath } from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { FORWARD_ENV_KEYS, isSandboxWrapperEnvKey } from "../tools/safe-env.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLine } from "../shared/windows-command-line.js";
import { assertMxcExtensionRequest, requireMxcHolderRequest } from "./mxc-extension-request.js";
import { mxcHolderCommand } from "./mxc-holder-command.js";
import { assertMxcFilesystemPolicy } from "./mxc-filesystem-policy.js";
import { isWindowsPathAtOrUnder, type MxcFilesystemGrants } from "./mxc-windows.js";

/** These roots have already passed shared admission. Environment paths never add grants. */
export interface MxcConfinedChildRequestInput {
  readonly command: string;
  readonly bootstrap: string;
  readonly imageIdentity: string;
  readonly ownerApprovedMcp?: boolean;
  readonly profileHome?: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly home: string;
  readonly temp: string;
  readonly grants: MxcFilesystemGrants;
  readonly bunComponent?: { readonly root: string; readonly files: readonly string[] };
  readonly dataOnlyDirectory?: string;
  readonly baseEnv: Readonly<NodeJS.ProcessEnv>;
  /** Host-owned variables this holder kind already receives on its non-container path (an MCP server's configured
   * environment and API key, a hook's `AVE_HOOK_*` and plugin roots). They override forwarded values, as they do there;
   * wrapper proxy/trust keys stay the wrapper's and the profile/temp/cwd keys below stay the container's. */
  readonly holderEnv?: Readonly<Record<string, string>>;
  readonly proxyUrl: string;
}

/** Build only the SDK public contract; no shell, account mutation or compatibility retry. */
export function buildMxcConfinedChildRequest(input: MxcConfinedChildRequestInput): ContainerRequest {
  const request = buildMxcRequest(input, input);
  requireMxcHolderRequest(request);
  return request;
}

type MxcHolderImage = Pick<MxcConfinedChildRequestInput, "bootstrap" | "imageIdentity" | "ownerApprovedMcp">;
type MxcChildRequestInput = Omit<MxcConfinedChildRequestInput, "bootstrap" | "imageIdentity">;

/** Direct control for native verification of the underlying primitive. */
export function buildMxcDiagnosticChildRequest(input: MxcChildRequestInput): ContainerRequest {
  return buildMxcRequest(input);
}

function buildMxcRequest(input: MxcChildRequestInput, holderImage?: MxcHolderImage): ContainerRequest {
  if (!/^[a-z]:\\.*\.exe$/i.test(input.command) || /[\0\r\n]/.test(input.command)) {
    throw new Error("Container executable must be an admitted absolute executable path");
  }
  const reads = [...input.grants.readonly, ...input.grants.readwrite];
  const writable = (path: string): boolean => input.grants.readwrite.some((root) => isWindowsPathAtOrUnder(path, root))
    && !input.grants.denied.some((root) => isWindowsPathAtOrUnder(path, root));
  if (!reads.some((root) => isWindowsPathAtOrUnder(input.command, root)) || !writable(input.home) || !writable(input.temp)) {
    throw new Error("Container runtime, home and temp must already be admitted");
  }
  if (input.args.some((arg) => /[\0\r\n]/.test(arg))) throw new Error("Container arguments contain a forbidden control character");
  const originalLine = windowsCommandLine(input.command, input.args);
  const command = holderImage === undefined ? originalLine :
    mxcHolderCommand(holderImage.bootstrap, holderImage.imageIdentity, originalLine,
      holderImage.ownerApprovedMcp ? "owner-mcp" : input.profileHome ? "mcp-profile" : undefined);
  if (command.length + 1 > WINDOWS_COMMAND_LINE_LIMIT) throw new Error("Container command line exceeds the process limit");
  const safeKeys = new Set<string>(FORWARD_ENV_KEYS.map((key) => key.toUpperCase()));
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.baseEnv)) {
    const key = name.toUpperCase();
    if (value === undefined || isSandboxWrapperEnvKey(name) || !safeKeys.has(key)) continue;
    if (Object.hasOwn(environment, key)) throw new Error("Container environment contains duplicate keys");
    environment[key] = value;
  }
  if (input.baseEnv.ELECTRON_RUN_AS_NODE === "1") environment.ELECTRON_RUN_AS_NODE = "1";
  const holderKeys = new Set<string>();
  for (const [name, value] of Object.entries(input.holderEnv ?? {})) {
    const key = name.toUpperCase();
    if (holderKeys.has(key)) throw new Error("Container holder environment contains duplicate keys");
    holderKeys.add(key);
    if (typeof value !== "string") throw new Error("Container holder environment values must be strings");
    if (isSandboxWrapperEnvKey(name)) continue;
    environment[key] = value;
  }
  // Apply the sealed profile and temp last. The bootstrap restores the staging
  // values from HOME and TMPDIR before starting the workload.
  Object.assign(environment, {
    HOME: input.home, USERPROFILE: input.home, APPDATA: input.home, LOCALAPPDATA: input.home,
    HOMEDRIVE: winPath.parse(input.home).root.slice(0, 2), HOMEPATH: input.home.slice(2),
    TEMP: input.temp, TMP: input.temp, TMPDIR: input.temp, PWD: input.cwd,
  });
  if (input.ownerApprovedMcp || input.profileHome) Object.assign(environment, {
    HTTP_PROXY: input.proxyUrl, HTTPS_PROXY: input.proxyUrl, ALL_PROXY: input.proxyUrl,
  });
  assertMxcFilesystemPolicy(input.grants, [input.cwd, winPath.dirname(input.command)], input.dataOnlyDirectory);
  // Bun opens directories for enumeration before loading a module. MXC's enumerate row
  // takes precedence over the directory read, so restore reads for sealed members only.
  const component = input.bunComponent;
  if (component && (!input.grants.readonly.includes(component.root) || !component.files.length
    || component.files.some(file => !file.startsWith(`${component.root}\\`) || winPath.normalize(file) !== file
      || file.slice(2).includes(":")))) throw new Error("Invalid Bun component read scope");
  const request: ContainerRequest = {
    command,
    containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: component ? [component.root] : [] } } },
    workingDirectory: input.cwd,
    environment,
    inheritDefaultEnvironment: false,
    filesystem: {
      readwritePaths: [...input.grants.readwrite], readonlyPaths: [...input.grants.readonly, ...(component?.files ?? [])],
      deniedPaths: [...input.grants.denied], clearPolicyOnExit: true,
    },
    network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" },
      runtimeConfig: { networkProxy: input.proxyUrl } },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
  };
  assertMxcExtensionRequest(request);
  return request;
}
