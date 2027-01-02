import { bindExtensionFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";
import { spawn, execFile, execFileSync } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createUnixServer } from "node:net";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { createLinuxHolderFixtureReader } from "../../__tests__/support/linux-holder-fixture-reader.js";
import { collectStream as collect } from "../../__tests__/support/collect-stream.js";
import { tsxChildEnv } from "../../__tests__/support/tsx-child-env.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import seccompPins from "../mxc-linux-seccomp-pins.json" with { type: "json" };
import { buildBubblewrapHolderRequest, linuxHolderBwrap, requireMxcLinuxShellPrograms } from "../mxc-linux.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { posixPolicyLookups, rankPosixContainerRows } from "../mxc-posix.js";
import { captureLinuxHolderRows } from "../holder-admission-linux.js";
import { holdMxcLinuxPlaceholders, installMxcLinuxWatchedPlaceholderOccupant } from "../mxc-linux-placeholders.js";
import {
  checkBwrapCall, establishLinuxCaptureFolder, LINUX_HOLDER_ROOT_FOLDERS, linuxHolderLaunchDigest, linuxHolderReplay, startLinuxHolder, type StartLinuxHolderOptions,
  translateLinuxHolderRequest, type LinuxHolderCall,
} from "../mxc-linux-holder-launch.js";
import { __resetManagedChildProcessesForTest } from "../../main/managed-child-processes.js";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { startForeignSocketHolder } from "../../__tests__/support/foreign-socket-holder.js";
import { spawnMxcConfinedChild, type MxcConfinedChildSpawn, type MxcConfinedChildSpec } from "../confined-child.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { egressInvocationOwner } from "../egress-invocations.js";
import { isHostGitWorkspaceAvailable, spawnHostGitIfWorkspaceFree } from "../../shared/host-git.js";
import { setWatchedPlaceholderOccupant, sweepWatchedRows } from "../windows-watched-rows.js";
import { provenLinuxHolderRoute, setProvenLinuxHolderRoute } from "../linux-holder-route.js";
import { __resetSandboxRequestedAtBootForTest, setPluginWorkerConfinementRequestedAtBoot } from "../sandbox-capability.js";
import {
  createLinuxPrivateSockets, currentMxcRuntimeHost, establishMxcRuntimeRoot, requireMxcContainerStartRoot, _forgetMxcRuntimeRootForTest,
} from "../mxc-runtime-root.js";
import { forgetIssuedContainerHome, recordIssuedContainerHome } from "../sandbox-home-registry.js";
import { spawnMxcBundledHolder, type MxcBundledHolder } from "../../sandbox/wrap-bundled-command.js";
import { aveHome } from "../../shared/ave-home.js";
import { initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { redactHomePathsInText } from "../../audit/dlp-filter.js";

const NATIVE = process.env.AVE_RUN_MXC_LINUX_BOUNDARY === "1";
const BWRAP = "/usr/bin/bwrap";
const HOLDER_LEADING_FLAGS = [
  "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--unshare-net",
];
// Both measured layouts emit each root row, even for a missing path.
const HOLDER_ROOT_PATHS = LINUX_HOLDER_ROOT_FOLDERS;
const HOLDER_SYSTEM_ROWS: readonly (readonly [string, string, string, optional?: true])[] = [
  ["--ro-bind-try", "/usr/bin", "/usr/bin"],
  ["--ro-bind-try", "/usr/sbin", "/usr/sbin"],
  ["--ro-bind-try", "/usr/lib", "/usr/lib"],
  ["--ro-bind-try", "/usr/lib32", "/usr/lib32", true],
  ["--ro-bind-try", "/usr/lib64", "/usr/lib64", true],
  ["--ro-bind-try", "/usr/libx32", "/usr/libx32", true],
  ["--ro-bind-try", "/usr/libexec", "/usr/libexec"],
  ["--ro-bind-try", "/usr/share", "/usr/share"],
  ["--ro-bind-try", "/etc", "/etc"],
  ["--symlink", "/run", "/var/run"],
];
const HOST_RESOLVER_PATH = "/etc/resolv.conf";
const SYSTEMD_RESOLVER_PATH = "/run/systemd/resolve/stub-resolv.conf";

interface HolderPathState {
  type?: string;
  link?: string;
  resolved?: string;
  resolutionError?: string;
  statError?: string;
}

function holderRootRow(path: string, state: HolderPathState | undefined, diagnostic: string): readonly [string, string, string] {
  const target = `usr${path}`;
  if (state?.type === "symlink" && (state.link === target || state.link === `/${target}`)) {
    return ["--symlink", target, path];
  }
  if (state?.type === "directory" || (state?.type === undefined && state?.statError === "ENOENT")) {
    return ["--ro-bind-try", path, path];
  }
  throw new Error(`Unsupported holder root layout for ${path}\n${diagnostic}`);
}

function holderResolverLayout({ resolved, resolutionError, statError }: HolderPathState): "systemd" | "absent" | "unsupported" {
  const error = resolutionError ?? statError;
  if (error !== undefined) return error === "ENOENT" ? "absent" : "unsupported";
  if (resolved === SYSTEMD_RESOLVER_PATH) return "systemd";
  if (resolved?.startsWith("/etc/")) return "absent";
  return "unsupported";
}

function holderFilesystem(work: string) {
  return { readwritePaths: [work], readonlyPaths: ["/usr", "/etc", "/bin", "/lib"], deniedPaths: [posix.join(work, ".ave")] };
}

function holderDiagnosticPath(work: string, requestRoot?: string): (path: string) => string {
  const temp = tmpdir();
  const roots = [
    [work, "<WORK>"],
    [requestRoot, "<REQUEST>"],
    [temp, "<TMP>"],
    [holderPathState(temp).resolved, "<TMP>"],
    ["/tmp", "<TMP>"],
    ["/private/tmp", "<TMP>"],
  ] as const;
  return (path) => {
    const normalized = posix.isAbsolute(path) ? posix.normalize(path) : path;
    for (const [root, label] of roots) {
      if (root && (normalized === root || normalized.startsWith(`${root}/`))) {
        return redactHomePathsInText(`${label}${normalized.slice(root.length)}`);
      }
    }
    return redactHomePathsInText(normalized);
  };
}

function redactHolderSnapshot(snapshot: Record<string, HolderPathState>, normalizePath: (path: string) => string) {
  return Object.fromEntries(Object.entries(snapshot).map(([path, { link, resolved, ...state }]) => {
    const target = link === undefined ? undefined : posix.resolve(posix.dirname(path), link);
    const normalizedTarget = target === undefined ? undefined : normalizePath(target);
    return [normalizePath(path), {
      ...state,
      link: normalizedTarget === target && link !== undefined ? normalizePath(link) : normalizedTarget,
      resolved: resolved === undefined ? undefined : normalizePath(resolved),
    }];
  }));
}

function expectPinnedHolderCall(call: LinuxHolderCall, work: string, context: {
  resolverState: HolderPathState;
  requestRoot?: string;
  hostState: { before: Record<string, HolderPathState>; after?: Record<string, HolderPathState> };
}): void {
  const { resolverState, requestRoot, hostState } = context;
  const normalizePath = holderDiagnosticPath(work, requestRoot);
  const { options } = call;
  const resolverCaptured = call.resolver !== undefined;
  const diagnostic = JSON.stringify({
    options: options.map(normalizePath),
    resolverCaptured,
    resolverState: redactHolderSnapshot({ [HOST_RESOLVER_PATH]: resolverState }, normalizePath)[HOST_RESOLVER_PATH],
    hostState: {
      before: redactHolderSnapshot(hostState.before, normalizePath),
      after: hostState.after && redactHolderSnapshot(hostState.after, normalizePath),
    },
  }, null, 2);
  const resolverLayout = holderResolverLayout(resolverState);
  if (resolverLayout === "unsupported") {
    throw new Error(`Unsupported holder resolver layout\n${diagnostic}`);
  }
  expect(isDeepStrictEqual(options.slice(0, HOLDER_LEADING_FLAGS.length), HOLDER_LEADING_FLAGS), diagnostic).toBe(true);

  let prefixIndex = HOLDER_LEADING_FLAGS.length;
  const suffixStart = options.indexOf("--dev", HOLDER_LEADING_FLAGS.length);
  const rootRows = HOLDER_ROOT_PATHS.map(path => holderRootRow(path, hostState.before[path], diagnostic));
  for (const [option, source, destination, optional] of [...rootRows, ...HOLDER_SYSTEM_ROWS]) {
    if (options[prefixIndex] === option && options[prefixIndex + 1] === source && options[prefixIndex + 2] === destination) {
      prefixIndex += 3;
    } else if (!optional) {
      throw new Error(`Holder argv prefix expected ${option} ${source} ${destination} at index ${prefixIndex}\n${diagnostic}`);
    }
  }
  expect(prefixIndex, `Holder argv prefix must end before --dev\n${diagnostic}`).toBe(suffixStart);

  const hasResolverBlock = resolverLayout === "systemd";
  expect(resolverCaptured, `Holder resolver descriptor presence\n${diagnostic}`).toBe(hasResolverBlock);
  const resolverOptions = hasResolverBlock ? [
    "--tmpfs", "/run/systemd/resolve", "--dir", "/run", "--dir", "/run/systemd", "--dir", "/run/systemd/resolve",
    "--file", "6", SYSTEMD_RESOLVER_PATH, "--remount-ro", "/run/systemd/resolve",
  ] : [];

  const filesystem = holderFilesystem(work);
  const readonlyPaths = filesystem.readonlyPaths.map(path => path === "/bin" || path === "/lib" ? `/usr${path}` : path);
  const denyOptions = filesystem.deniedPaths.flatMap(path => ["--tmpfs", path, "--remount-ro", path]);
  // The denied path is masked and remounted read-only after its writable parent is bound.
  const suffix = [
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", ...resolverOptions,
    ...readonlyPaths.flatMap(path => ["--ro-bind", path, path]),
    "--bind", work, work, ...denyOptions,
    "--chdir", work, "--clearenv", "--seccomp", "5",
  ];
  if (!isDeepStrictEqual(options.slice(suffixStart), suffix)) {
    throw new Error(`Holder argv suffix expected ${JSON.stringify(suffix.map(normalizePath))}\n${diagnostic}`);
  }
  expect(isDeepStrictEqual(call.command, ["sh", "-c", "/bin/echo holder"]), `Holder command\n${diagnostic}`).toBe(true);
  expect(call.seccomp.length).toBeGreaterThan(0);
}

function holderPathState(path: string): HolderPathState {
  try {
    const entry = lstatSync(path);
    const type = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
    let link: string | undefined;
    try {
      link = entry.isSymbolicLink() ? readlinkSync(path) : undefined;
      return { type, link, resolved: realpathSync.native(path) };
    } catch (error) {
      return { type, link, resolutionError: (error as NodeJS.ErrnoException).code ?? "unknown" };
    }
  } catch (error) {
    return { statError: (error as NodeJS.ErrnoException).code ?? "unknown" };
  }
}

const SYSTEMD_RESOLVER_STATE = { resolved: SYSTEMD_RESOLVER_PATH };
const MISSING_RESOLVER_STATE = { statError: "ENOENT" };

// The captures share the leading flags and all rows from /usr/bin onward.
const X64_ROOT_OPTIONS = [
  "--symlink", "usr/bin", "/bin",
  "--symlink", "usr/sbin", "/sbin",
  "--symlink", "usr/lib", "/lib",
  "--symlink", "usr/lib32", "/lib32",
  "--symlink", "usr/lib64", "/lib64",
  "--ro-bind-try", "/libx32", "/libx32",
];
const ARM64_ROOT_OPTIONS = [
  "--symlink", "usr/bin", "/bin",
  "--symlink", "usr/sbin", "/sbin",
  "--symlink", "usr/lib", "/lib",
  "--ro-bind-try", "/lib32", "/lib32",
  "--ro-bind-try", "/lib64", "/lib64",
  "--ro-bind-try", "/libx32", "/libx32",
];
const X64_ROOT_STATE = {
  "/bin": { type: "symlink", link: "usr/bin" },
  "/sbin": { type: "symlink", link: "usr/sbin" },
  "/lib": { type: "symlink", link: "usr/lib" },
  "/lib32": { type: "symlink", link: "usr/lib32" },
  "/lib64": { type: "symlink", link: "usr/lib64" },
  "/libx32": { statError: "ENOENT" },
};
const ARM64_ROOT_STATE = {
  ...X64_ROOT_STATE,
  "/lib32": { statError: "ENOENT" },
  "/lib64": { statError: "ENOENT" },
};

function holderFixtureContext(resolverState: HolderPathState, before: Record<string, HolderPathState> = X64_ROOT_STATE) {
  return { resolverState, hostState: { before } };
}

function pinnedHolderFixture(hasResolver: boolean, rootOptions = X64_ROOT_OPTIONS) {
  const commandLine = "/bin/echo holder";
  const filesystem = holderFilesystem("/work");
  const resolverOptions = hasResolver
    ? [
      "--tmpfs", "/run/systemd/resolve", "--dir", "/run", "--dir", "/run/systemd", "--dir", "/run/systemd/resolve",
      "--file", "11", "/run/systemd/resolve/stub-resolv.conf", "--remount-ro", "/run/systemd/resolve",
    ]
    : [];
  const descriptors = new Map([[10, Buffer.from("filter-bytes")]]);
  if (hasResolver) descriptors.set(11, Buffer.from("nameserver 127.0.0.53\n"));
  return checkBwrapCall({
    words: [
      "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--unshare-net",
      ...rootOptions,
      "--ro-bind-try", "/usr/bin", "/usr/bin",
      "--ro-bind-try", "/usr/sbin", "/usr/sbin",
      "--ro-bind-try", "/usr/lib", "/usr/lib",
      ...(hasResolver ? ["--ro-bind-try", "/usr/lib32", "/usr/lib32", "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--ro-bind-try", "/usr/libx32", "/usr/libx32"] : []),
      "--ro-bind-try", "/usr/libexec", "/usr/libexec",
      "--ro-bind-try", "/usr/share", "/usr/share",
      "--ro-bind-try", "/etc", "/etc",
      "--symlink", "/run", "/var/run",
      "--dev", "/dev", "--proc", "/proc",
      "--tmpfs", "/tmp", ...resolverOptions,
      "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
      "--bind", "/work", "/work", "--tmpfs", "/work/.ave", "--remount-ro", "/work/.ave",
      "--chdir", "/work", "--clearenv", "--seccomp", "10", "--", "sh", "-c", commandLine,
    ],
    descriptors,
  }, {
    process: { commandLine },
    filesystem: { ...filesystem, readonlyPaths: [...filesystem.readonlyPaths, "/usr/bin", "/usr/lib"] },
  });
}

it.each([
  ["x64", X64_ROOT_OPTIONS, X64_ROOT_STATE],
  ["arm64", ARM64_ROOT_OPTIONS, ARM64_ROOT_STATE],
] as const)("accepts the measured %s holder options for the matching root snapshot", (_arch, rootOptions, before) => {
  expectPinnedHolderCall(pinnedHolderFixture(true, rootOptions), "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE, before));
});

it.each([
  ["a bind for a symlink", ARM64_ROOT_OPTIONS, X64_ROOT_STATE, "--symlink usr/lib32 /lib32"],
  ["a symlink for a bind", X64_ROOT_OPTIONS, ARM64_ROOT_STATE, "--ro-bind-try /lib32 /lib32"],
] as const)("rejects holder root options with %s", (_name, rootOptions, before, expected) => {
  expect(() => expectPinnedHolderCall(pinnedHolderFixture(true, rootOptions), "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE, before)))
    .toThrow(`Holder argv prefix expected ${expected} at index 16`);
});

it("accepts a holder root bind when the host path is a directory", () => {
  const before = { ...ARM64_ROOT_STATE, "/lib32": { type: "directory" } };
  expectPinnedHolderCall(pinnedHolderFixture(true, ARM64_ROOT_OPTIONS), "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE, before));
});

it.each([
  { type: "file" },
  { type: "symlink", link: "usr/lib" },
  { type: "symlink", resolutionError: "ENOENT" },
  { statError: "EACCES" },
])("rejects an unsupported holder root state %j with its diagnostic", (state) => {
  const context = holderFixtureContext(SYSTEMD_RESOLVER_STATE, { ...X64_ROOT_STATE, "/lib32": state });
  expect(() => expectPinnedHolderCall(pinnedHolderFixture(true), "/work", context))
    .toThrow(/Unsupported holder root layout for \/lib32\n[\s\S]*"before": \{[\s\S]*"\/lib32": \{/u);
});

it("requires the measured bind row for a missing holder root path", () => {
  const call = pinnedHolderFixture(true, X64_ROOT_OPTIONS.slice(0, -3));
  expect(() => expectPinnedHolderCall(call, "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE)))
    .toThrow("Holder argv prefix expected --ro-bind-try /libx32 /libx32");
});

it.each([false, true])("accepts the pinned holder option sequence with resolver snapshot %s", (hasResolver) => {
  const call = pinnedHolderFixture(hasResolver);
  expect(call.resolver).toEqual(hasResolver ? Buffer.from("nameserver 127.0.0.53\n") : undefined);
  expectPinnedHolderCall(call, "/work", holderFixtureContext(hasResolver ? SYSTEMD_RESOLVER_STATE : MISSING_RESOLVER_STATE));
});

it.each([
  { resolved: HOST_RESOLVER_PATH },
  { resolutionError: "ENOENT" },
])("accepts a holder call without a resolver block for resolver state %j", (resolverState) => {
  expectPinnedHolderCall(pinnedHolderFixture(false), "/work", holderFixtureContext(resolverState));
});

it.each([
  ["EACCES", { resolutionError: "EACCES" }],
  ["an unknown error", { statError: "unknown" }],
] as const)("rejects a holder resolver probe that records %s", (_name, resolverState) => {
  expect(() => expectPinnedHolderCall(pinnedHolderFixture(false), "/work", holderFixtureContext(resolverState)))
    .toThrow(/Unsupported holder resolver layout\n[\s\S]*"(?:resolutionError|statError)": "(?:EACCES|unknown)"/u);
});

it.each([MISSING_RESOLVER_STATE, { resolved: HOST_RESOLVER_PATH }])("rejects a holder resolver block for resolver state %j", (resolverState) => {
  expect(() => expectPinnedHolderCall(pinnedHolderFixture(true), "/work", holderFixtureContext(resolverState)))
    .toThrow(/Holder resolver descriptor presence/);
});

it("rejects a holder call without a resolver block for the systemd layout", () => {
  expect(() => expectPinnedHolderCall(pinnedHolderFixture(false), "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE)))
    .toThrow(/Holder resolver descriptor presence/);
});

it("rejects a holder call missing the deny mask remount", () => {
  const call = pinnedHolderFixture(true);
  const options = [...call.options];
  options.splice(options.lastIndexOf("--remount-ro"), 2);
  expect(() => expectPinnedHolderCall({ ...call, options }, "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE)))
    .toThrow(/Holder argv suffix/);
});

it("rejects reordered holder read-only binds", () => {
  const call = pinnedHolderFixture(true);
  const options = [...call.options];
  const firstBind = options.indexOf("--ro-bind");
  const firstRow = options.splice(firstBind, 3);
  options.splice(firstBind + 3, 0, ...firstRow);
  expect(() => expectPinnedHolderCall({ ...call, options }, "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE)))
    .toThrow(/Holder argv suffix/);
});

it.each(["/run/systemd/resolve/wrong.conf", `/run/..${SYSTEMD_RESOLVER_PATH}`])("rejects a holder resolver file with destination %s", (destination) => {
  const call = pinnedHolderFixture(true);
  const options = [...call.options];
  options[options.indexOf("--file") + 2] = destination;
  expect(() => expectPinnedHolderCall({ ...call, options }, "/work", holderFixtureContext(SYSTEMD_RESOLVER_STATE)))
    .toThrow(/Holder argv suffix/);
});

it.each(["empty prefix", "crossed operands", "duplicate row", "bind before the first symlink"])(
  "rejects a holder prefix with %s",
  (defect) => {
    const call = pinnedHolderFixture(false);
    const options = [...call.options];
    const firstSymlink = options.indexOf("--symlink");
    const firstBind = options.indexOf("--ro-bind-try");
    switch (defect) {
      case "empty prefix":
        options.splice(firstSymlink, options.indexOf("--dev") - firstSymlink);
        break;
      case "crossed operands":
        options[firstSymlink + 2] = "/lib";
        break;
      case "duplicate row":
        options.splice(firstBind, 0, ...options.slice(firstBind, firstBind + 3));
        break;
      case "bind before the first symlink":
        options.splice(firstSymlink, 0, ...options.splice(firstBind, 3));
        break;
    }
    expect(() => expectPinnedHolderCall({ ...call, options }, "/work", holderFixtureContext(MISSING_RESOLVER_STATE)))
      .toThrow(/Holder argv prefix/);
  },
);

it("redacts holder diagnostic argv and host snapshot paths", () => {
  const call = pinnedHolderFixture(true);
  const requestRoot = "/tmp/holder-request";
  const work = `${requestRoot}/work`;
  const homePath = "/home/example/resolver.conf";
  const tmpPath = "/run/../tmp/holder-path";
  const options = [...call.options, homePath, requestRoot, work, tmpPath];
  const snapshot = { [work]: { link: "resolver", resolved: homePath }, [tmpPath]: { resolved: work } };
  let message = "";
  try {
    expectPinnedHolderCall({ ...call, options }, work, {
      resolverState: { resolved: homePath },
      requestRoot,
      hostState: { before: snapshot, after: snapshot },
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    message = error.message;
  }
  expect([homePath, requestRoot, work, tmpPath].some(path => message.includes(path))).toBe(false);
  expect(message).toMatch(/^Unsupported holder resolver layout\n/);
  const diagnostic = JSON.parse(message.slice(message.indexOf("\n") + 1));
  expect(diagnostic.options.slice(-4)).toEqual(["[home]/resolver.conf", "<REQUEST>", "<WORK>", "<TMP>/holder-path"]);
  expect(diagnostic.resolverState).toEqual({ resolved: "[home]/resolver.conf" });
  const redacted = {
    "<WORK>": { link: "<REQUEST>/resolver", resolved: "[home]/resolver.conf" },
    "<TMP>/holder-path": { resolved: "<WORK>" },
  };
  expect(diagnostic.hostState).toEqual({ before: redacted, after: redacted });
});

describe.runIf(NATIVE)("native Linux holder translation", () => {
  const resources = { resourcePath: resolve("resources"), isPackaged: false };
  const pin = seccompPins[process.arch === "arm64" ? "arm64" : "x64"];
  let root: string;
  let work: string;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync("/tmp/ave-linux-holder-"));
    work = join(root, "work");
    mkdirSync(work);
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  // A product-shaped holder request: no proxy URL and no timeout, so the launcher uses its isolated network mode.
  function stage(commandLine: string, env: readonly string[] = [], filesystem = holderFilesystem(work)) {
    const request = {
      version: "0.9.0-alpha", containment: "bubblewrap",
      process: { commandLine, cwd: work, inheritDefaultEnv: false, env: [...env] },
      filesystem,
      network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
    };
    const requestPath = join(root, `request-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(requestPath, JSON.stringify(request), { mode: 0o600 });
    return { request, requestPath, logPath: `${requestPath}.log` };
  }

  async function translate(commandLine: string, env: readonly string[] = [], launcher?: string) {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const captureFolder = establishLinuxCaptureFolder(root, programs.helper, pin);
    const staged = stage(commandLine, env);
    return translateLinuxHolderRequest({ launcher: launcher ?? programs.launcher, env: programs.env, captureFolder, helperSha256: pin,
      bwrap: BWRAP, ...staged });
  }

  it("records the pinned launcher's call through the helper on an inherited socket, with the measured option sequence", async () => {
    const paths = [...HOLDER_ROOT_PATHS, HOST_RESOLVER_PATH, "/run/systemd/resolve", "/run", "/var/run", "/tmp", work, join(work, ".ave")];
    const hostState = () => Object.fromEntries(paths.map(path => [path, holderPathState(path)]));
    const before = hostState();
    const call = await translate("/bin/echo holder");
    expectPinnedHolderCall(call, work, {
      resolverState: before[HOST_RESOLVER_PATH],
      requestRoot: root,
      hostState: { before, after: hostState() },
    });
  });

  it("translates the holder request Ave builds, with its proxy socket as a read-only row", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    // The holder's own allocation: a request opens no other path inside the account's socket directory.
    const sockets = createLinuxPrivateSockets();
    const socketPath = sockets.proxyPath;
    const server = createUnixServer(() => {});
    await new Promise<void>(done => server.listen(socketPath, done));
    try {
      const request = buildBubblewrapHolderRequest({
        grants: { readwrite: [work], readonly: ["/usr", "/etc"], denied: [], chainFolders: [], ungrantedDenies: [] },
        lookups: { ...posixPolicyLookups(root, false) }, argv: ["/usr/bin/true"], cwd: work, env: { TOKEN: "x" },
        proxySocket: sockets, helper: programs.helper,
      });
      const requestPath = join(root, "holder-request.json");
      writeFileSync(requestPath, JSON.stringify(request), { mode: 0o600 });
      const call = await translateLinuxHolderRequest({ launcher: programs.launcher, env: programs.env,
        captureFolder: establishLinuxCaptureFolder(root, programs.helper, pin), helperSha256: pin, bwrap: BWRAP,
        requestPath, logPath: `${requestPath}.log`, request });
      expect(call.options.join(" ")).toContain(`--ro-bind ${socketPath} ${socketPath}`);
      expect(call.command).toEqual(["sh", "-c", request.process.commandLine]);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      rmSync(socketPath, { force: true });
      sockets.remove();
    }
  });

  // Row V-N2 (round 10): a request that grants the host's temporary directory, the folder above the account's socket
  // directory. What the pinned launcher makes of it is measured here and nowhere else: the mask after the bind that
  // reaches the directory, the holder's own socket after the mask, and a holder that sees neither another holder's
  // socket nor its file while a file beside the directory, outside the mask, is read.
  it("V-N2 masks the socket directory after the bind of the temporary directory above it, and shows the holder its own socket alone", async () => {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const temp = realpathSync.native("/tmp");
    const directory = join(temp, `ave-holder-sockets-${process.geteuid?.()}`);
    const foreign = await startForeignSocketHolder(directory);
    const sockets = createLinuxPrivateSockets();
    const server = createUnixServer(() => {});
    await new Promise<void>(done => server.listen(sockets.proxyPath, done));
    const control = join(root, "outside-the-mask");
    writeFileSync(control, "outside-the-mask\n");
    try {
      expect(posix.dirname(posix.dirname(sockets.proxyPath))).toBe(directory);
      expect(readFileSync(foreign.siblingPath, "utf8")).toBe("foreign-sibling");
      const commandLine = [
        "set -e",
        `/bin/cat '${control}'`,
        `if /bin/cat '${foreign.siblingPath}'; then exit 21; fi`,
        `listing=$(/bin/ls -A '${directory}') || exit 24`,
        'printf \'listed:%s\\n\' "$listing"',
        `[ -S '${sockets.proxyPath}' ] || exit 25`,
        `if [ -e '${foreign.socketPath}' ] || [ -e '${posix.dirname(foreign.socketPath)}' ]; then exit 23; fi`,
      ].join("\n");
      const staged = stage(commandLine, [], {
        readwritePaths: [work], readonlyPaths: ["/usr", "/etc", "/bin", "/lib", temp, sockets.proxyPath],
        deniedPaths: [posix.join(work, ".ave"), directory],
      });
      // The translation runs the product's recorded-call check, the ordered mask rule included.
      const call = await translateLinuxHolderRequest({ launcher: programs.launcher, env: programs.env,
        captureFolder: establishLinuxCaptureFolder(root, programs.helper, pin), helperSha256: pin, bwrap: BWRAP, ...staged });
      const at = (...words: string[]) => call.options.findIndex((_, index) => words.every((word, offset) => call.options[index + offset] === word));
      const reach = at("--ro-bind", temp, temp);
      const mask = at("--tmpfs", directory);
      const own = at("--ro-bind", sockets.proxyPath, sockets.proxyPath);
      expect({ reach: reach >= 0, mask: mask > reach, own: own > mask }, call.options.join(" ")).toEqual({ reach: true, mask: true, own: true });
      // No bind at or above the directory follows its mask.
      const later = call.options.slice(mask + 2).filter((word, index, rest) => (rest[index - 2] === "--ro-bind" || rest[index - 2] === "--bind")
        && (directory === word || directory.startsWith(word === "/" ? "/" : `${word}/`)));
      expect(later).toEqual([]);

      const replay = linuxHolderReplay(call);
      const stdio: ("pipe" | "ignore")[] = ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe", "pipe", "pipe"];
      const child = spawn(BWRAP, replay.argv, { stdio });
      for (const [fd, bytes] of replay.descriptors) (child.stdio[fd] as Writable).end(bytes);
      const stdout = collect(child.stdout);
      const stderr = collect(child.stderr);
      const code = await new Promise<number | null>(done => child.once("close", done));
      // The control is read, the listing succeeds and holds the holder's own run folder alone.
      expect({ code, stdout: await stdout }, await stderr).toEqual({
        code: 0, stdout: `outside-the-mask\nlisted:${posix.basename(posix.dirname(sockets.proxyPath))}\n`,
      });
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      rmSync(sockets.proxyPath, { force: true });
      sockets.remove();
      await foreign.stop();
    }
  });

  it("replays the call with the options on a descriptor: the holder gets its environment, no command line holds it", async () => {
    const marker = `marker-${Math.random().toString(16).slice(2)}`;
    const call = await translate('printf "%s" "$AVE_HOLDER_MARKER"; sleep 1', [`AVE_HOLDER_MARKER=${marker}`]);
    expect(call.options).toContain(marker);
    const replay = linuxHolderReplay(call);
    const stdio: ("pipe" | "ignore")[] = ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe", "pipe", "pipe"];
    const child = spawn(BWRAP, replay.argv, { stdio });
    for (const [fd, bytes] of replay.descriptors) (child.stdio[fd] as Writable).end(bytes);
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    await new Promise(done => setTimeout(done, 300));
    const cmdline = readFileSync(`/proc/${child.pid}/cmdline`, "utf8");
    const code = await new Promise<number | null>(done => child.once("close", done));
    expect({ code, stdout: await stdout }, await stderr).toEqual({ code: 0, stdout: marker });
    expect(cmdline).not.toContain(marker);
    expect(cmdline.split("\0").slice(1, 3)).toEqual(["--args", "7"]);
  });

  // N21: a launcher whose call differs from the measured shape. The stand-in runs `bwrap` from its PATH, which is
  // the capture, with the words it is given.
  it.each([
    ["an extra option", ["--cap-add", "ALL"], "outside the allowlist: --cap-add"],
    ["an overlay option", ["--overlay-src", "/usr", "--ro-overlay", "/usr"], "outside the allowlist: --overlay-src"],
    ["a third descriptor kind", ["--userns", "3"], "--userns takes a descriptor the capture cannot replay"],
  ] as const)("refuses a launcher call with %s and runs nothing", async (_name, extra, reason) => {
    const ran = join(work, "ran");
    const command = `/usr/bin/touch ${ran}`;
    const real = await translate(command);
    const words = [...real.options.slice(0, 7), ...extra, ...real.options.slice(7)].map(word => word === "5" ? "3" : word);
    const launcher = join(root, "stand-in-launcher");
    const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
    writeFileSync(launcher, `#!/bin/sh\nbwrap --version > /dev/null || exit 70\nexec 3< /dev/null 6< /dev/null\n`
      + `exec bwrap ${[...words, "--", "sh", "-c", command].map(quoted).join(" ")}\n`, { mode: 0o755 });
    await expect(translate(command, [], launcher)).rejects.toThrow(reason);
    expect(() => readFileSync(ran)).toThrow();
  });
});

// H10: a holder through the real chain: launch gate, system bwrap from the replay, the helper's ready byte.
describe.runIf(NATIVE)("native Linux holder start and stop", () => {
  const resources = { resourcePath: resolve("resources"), isPackaged: false };
  const pin = seccompPins[process.arch === "arm64" ? "arm64" : "x64"];
  let root: string;
  let work: string;
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync("/tmp/ave-linux-holder-run-"));
    work = join(root, "work");
    mkdirSync(work);
  });
  afterEach(() => {
    __resetManagedChildProcessesForTest();
    rmSync(root, { recursive: true, force: true });
  });

  async function prepare(script: string, argv?: readonly string[]) {
    const programs = await requireMxcLinuxShellPrograms(resources);
    const request = buildBubblewrapHolderRequest({
      grants: { readwrite: [work], readonly: ["/usr", "/etc"], denied: [], chainFolders: [], ungrantedDenies: [] },
      lookups: posixPolicyLookups(root, false), argv: argv ?? ["/bin/sh", "-c", script], cwd: work, env: { PATH: "/usr/bin:/bin" },
      proxySocket: "offline", helper: programs.helper,
    });
    const requestPath = join(root, `request-${Math.random().toString(16).slice(2)}.json`);
    const bytes = Buffer.from(JSON.stringify(request));
    writeFileSync(requestPath, bytes, { mode: 0o600 });
    const call = await translateLinuxHolderRequest({ launcher: programs.launcher, env: programs.env,
      captureFolder: establishLinuxCaptureFolder(root, programs.helper, pin), helperSha256: pin, bwrap: BWRAP,
      requestPath, logPath: `${requestPath}.log`, request });
    const digest = () => linuxHolderLaunchDigest({ request: readFileSync(requestPath), call, executable: "/bin/sh" });
    return { call, digest, admitted: digest(), requestPath };
  }

  async function start(script: string, over: Partial<StartLinuxHolderOptions> = {}, argv?: readonly string[]) {
    const prepared = await prepare(script, argv);
    const events: string[] = [];
    const holder = await startLinuxHolder(prepared.call, {
      label: "test:linux-holder", bwrap: linuxHolderBwrap(BWRAP), cwd: work, online: false,
      admittedDigest: prepared.admitted, currentDigest: prepared.digest, assertStillValid: () => { events.push("recheck"); },
      beforeRelease: async () => { events.push("before-release"); }, afterVerifiedStop: async () => { events.push("after-verified-stop"); },
      ...over,
    });
    return { holder, events, prepared };
  }

  function line(stream: Readable): Promise<string> {
    return new Promise(done => {
      let text = "";
      const onData = (chunk: Buffer) => {
        text += chunk.toString("utf8");
        if (text.includes("\n")) { stream.off("data", onData); done(text.slice(0, text.indexOf("\n"))); }
      };
      stream.on("data", onData);
    });
  }

  it("starts at the ready byte, gives the holder its own TERM first, and releases only after a verified stop", async () => {
    const { holder, events } = await start(`trap 'echo term; exit 0' TERM; echo started; while :; do sleep 0.1; done`);
    expect(await line(holder.process.stdout)).toBe("started");
    expect(events).toEqual(["before-release", "recheck"]);
    const output: string[] = [];
    holder.process.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    await expect(holder.dispose()).resolves.toBeDefined();
    expect(output.join("")).toContain("term");
    expect(events).toEqual(["before-release", "recheck", "after-verified-stop"]);
    expect(await holder.process.completion).toMatchObject({ code: expect.any(Number) });
  });

  // Design 10.4 N4: a resident member that cannot be confirmed gone. The process reader the start reads the resident set
  // through reports the inner bwrap alive after the real one ended; the stop must say "cleanup unverified" and must not
  // run the verified-stop step that releases the holder's placeholders, Git hold and marker.
  it("N4: a resident member it cannot confirm gone makes the stop unverified, and nothing a verified stop releases is released", async () => {
    const { reader, armStopReadFault } = createLinuxHolderFixtureReader(path => readFileSync(path, "utf8"));
    const { holder, events } = await start("echo started; exec /bin/cat", { processReader: reader });
    expect(await line(holder.process.stdout)).toBe("started");
    const fault = armStopReadFault();
    const disposal = holder.dispose();
    await expect(disposal).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(disposal).rejects.toThrow("Container holder stopped, cleanup unverified");
    expect(events).not.toContain("after-verified-stop");
    expect(fault.statReads).toBeGreaterThan(1);
    expect(fault.commandLineReads).toBe(0);
    // The real process is gone: only the reader could not confirm it.
    expect(() => readFileSync(`/proc/${fault.pid}/stat`, "utf8")).toThrow(expect.objectContaining({ code: "ENOENT" }));
  }, 30_000);

  // Design 10.4 N14: an offline holder has no network but its loopback and no bridge listener on it.
  it("N14: an offline holder sees only lo and no listener on the bridge port", async () => {
    const { holder } = await start("while IFS=: read -r name rest; do case $name in *Inter*|*face*) ;; *) printf '%s ' $name ;; esac; done < /proc/net/dev; echo; if (exec 3<>/dev/tcp/127.0.0.1/3128) 2>/dev/null; then echo bridge; else echo no-bridge; fi");
    // Read to the stream's end: its last bytes may arrive after the completion settles.
    const out = await collect(holder.process.stdout);
    await holder.process.completion;
    expect(out.trim().split("\n").map(row => row.trim())).toEqual(["lo", "no-bridge"]);
    await holder.dispose();
  });

  it("releases a holder that exits 1.5 s after its TERM, within its grace", async () => {
    const { holder, events } = await start(`trap 'sleep 1.5; echo late; exit 0' TERM; echo started; while :; do sleep 0.1; done`);
    expect(await line(holder.process.stdout)).toBe("started");
    const started = Date.now();
    await expect(holder.dispose()).resolves.toBeDefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - started).toBeLessThan(2_000 + 1_000);
    expect(events.at(-1)).toBe("after-verified-stop");
  });

  it("stops a holder that ignores TERM through bwrap's TERM and its group's KILL, and still verifies", async () => {
    const { holder, events } = await start(`trap '' TERM; echo started; while :; do sleep 0.1; done`);
    expect(await line(holder.process.stdout)).toBe("started");
    await expect(holder.dispose()).resolves.toBeDefined();
    expect(events.at(-1)).toBe("after-verified-stop");
  }, 15_000);

  it("keeps a holder's exit status, and a stdin write after it exited does not replace it", async () => {
    const { holder } = await start("echo started; exit 3");
    expect(await line(holder.process.stdout)).toBe("started");
    expect(await holder.process.completion).toEqual({ code: 3, signal: null });
    holder.process.stdin.write("late\n");
    await new Promise(done => setTimeout(done, 50));
    expect(await holder.process.completion).toEqual({ code: 3, signal: null });
    await holder.dispose();
  });

  it("refuses a start that closes before the ready byte as holder-start-failed, with bwrap's bounded stderr", async () => {
    const prepared = await prepare("echo started");
    // bwrap itself fails before the helper runs: the request's working directory is gone.
    rmSync(work, { recursive: true });
    const refused = startLinuxHolder(prepared.call, {
      label: "test:linux-holder", bwrap: linuxHolderBwrap(BWRAP), cwd: root, online: false,
      admittedDigest: prepared.admitted, currentDigest: prepared.digest, assertStillValid: () => {},
    });
    await expect(refused).rejects.toMatchObject({ reason: "holder-start-failed" });
    await expect(refused).rejects.toThrow(/before the holder started \(exit \d+\): bwrap: /u);
  });

  it("reports a program the helper cannot execute after the ready byte as the holder's own exit", async () => {
    const { holder } = await start("", {}, ["/nonexistent/holder"]);
    expect(await holder.process.completion).toEqual({ code: 127, signal: null });
    await holder.dispose();
  });

  it("stops and refuses a start whose ready byte does not arrive in time", async () => {
    await expect(start("echo started; sleep 30", { startMs: 1 })).rejects.toMatchObject({ reason: "holder-start-failed" });
  });

  it("refuses in the gate when the system bwrap changed since the canary, or the launch changed after admission", async () => {
    await expect(start("echo started", { bwrap: { path: BWRAP, identity: "0:0:0:0:0" } })).rejects.toMatchObject({ reason: "integrity" });
    await expect(start("echo started", { currentDigest: () => "changed" })).rejects.toThrow("changed after admission");
  });
});

describe.runIf(NATIVE)("native Linux holder row-2 admission", () => {
  const resources = { resourcePath: resolve("resources"), isPackaged: false };
  const pin = seccompPins[process.arch === "arm64" ? "arm64" : "x64"];
  const PATH = "/usr/bin:/bin";
  let root: string;
  let data: string;
  let cache: string;
  const started: MxcConfinedChildSpawn[] = [];
  const homes: string[] = [];
  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync("/tmp/ave-linux-row2-"));
    data = join(root, "data");
    mkdirSync(data);
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", root);
    cache = currentMxcRuntimeHost().cacheHome;
    establishMxcRuntimeRoot();
    // Extension isolation requested, as the adapters' selection requires on every platform.
    setPluginWorkerConfinementRequestedAtBoot(true);
    startEgressRelayService({ ask: async () => false });
    const programs = await requireMxcLinuxShellPrograms(resources);
    setProvenLinuxHolderRoute({
      programs, helperSha256: pin, captureFolder: establishLinuxCaptureFolder(requireMxcContainerStartRoot(), programs.helper, pin),
      bwrap: linuxHolderBwrap(BWRAP),
    });
  });
  afterEach(async () => {
    await Promise.allSettled(started.splice(0).map(holder => holder.release()));
    for (const home of homes.splice(0)) forgetIssuedContainerHome(home);
    setProvenLinuxHolderRoute(undefined);
    __resetSandboxRequestedAtBootForTest();
    await stopEgressRelayService();
    _forgetMxcRuntimeRootForTest(cache);
    vi.unstubAllEnvs();
    __resetManagedChildProcessesForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it("runs the sealed native worker read-only and refuses a changed image at the gate", async () => {
    const { checkSealedWorkerLaunch } = await import("../../__tests__/support/sealed-worker-launch.js");
    await checkSealedWorkerLaunch(root);
  });

  /** A holder's own staging tree under the runtime root, issued as the bundled-holder adapter issues it. */
  function staging() {
    const parent = join(requireMxcContainerStartRoot(), "staging");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const folder = join(parent, randomBytes(16).toString("hex"));
    const home = join(folder, "home");
    const temp = join(folder, "temp");
    for (const path of [folder, home, temp]) mkdirSync(path, { mode: 0o700 });
    recordIssuedContainerHome(home, requireMxcContainerStartRoot());
    homes.push(home);
    return { folder, home, temp };
  }

  async function spawnHolder(script: string, over: Partial<MxcConfinedChildSpec> = {}, tree = staging()): Promise<MxcConfinedChildSpawn> {
    const holder = await spawnMxcConfinedChild({
      command: "/bin/sh", args: ["-c", script], cwd: tree.home, home: tree.home, temp: tree.temp, stagingRoot: tree.folder,
      holder: {}, label: "test:linux-row2", baseEnv: { PATH }, allowRead: [], allowWrite: [data, tree.folder],
      filesystemOwnership: { readRoots: [], writeRoots: [data, tree.folder], hostStorageRoots: [] },
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "row2" } as never,
      ...over,
    });
    started.push(holder);
    return holder;
  }

  function line(stream: Readable): Promise<string> {
    return new Promise((done, fail) => {
      let text = "";
      const timer = setTimeout(() => fail(new Error(`no line; got ${JSON.stringify(text)}`)), 15_000);
      stream.on("data", (chunk: Buffer) => {
        text += chunk.toString();
        if (text.includes("\n")) { clearTimeout(timer); done(text.split("\n")[0] as string); }
      });
    });
  }

  const markers = () => join(posix.dirname(requireMxcContainerStartRoot()), "holder-markers");
  const holderFolders = () => readdirSync(requireMxcContainerStartRoot()).filter(name => /^holder-[A-Za-z0-9]{6}$/u.test(name));

  it("starts a holder in the Linux container over its own pipes, writes its marker and releases everything after a verified stop", async () => {
    const holder = await spawnHolder("echo \"$HOME|$(cat /proc/self/status | grep -c '^Seccomp:.*2')\"; exec /bin/cat");
    expect(holder.confinement).toBe("linux-container");
    const [home, filtered] = (await line(holder.process.stdout)).split("|");
    expect(home).toMatch(/\/staging\/[0-9a-f]{32}\/home$/u);
    expect(filtered).toBe("1");
    const echoed = line(holder.process.stdout);
    holder.process.stdin.write("ping\n");
    expect(await echoed).toBe("ping");
    expect(readdirSync(markers())).toHaveLength(1);
    expect(holderFolders()).toHaveLength(1);
    await holder.release();
    started.splice(0);
    expect(readdirSync(markers())).toEqual([]);
    expect(holderFolders()).toEqual([]);
  });

  it("refuses every start while the route is unproven", async () => {
    setProvenLinuxHolderRoute(undefined);
    await expect(spawnHolder("true")).rejects.toThrow("Extension container backend is not ready");
  });

  it("refuses a holder whose executable lies inside a live holder's writable root, and a nested co-holder", async () => {
    const first = await spawnHolder("echo up; exec /bin/cat");
    expect(await line(first.process.stdout)).toBe("up");
    const planted = join(data, "tool");
    writeFileSync(planted, "#!/bin/sh\necho planted\n", { mode: 0o755 });
    await expect(spawnHolder("", { command: planted, args: [] })).rejects.toThrow("Container executable lies inside a holder's writable root");
    const nested = join(data, "nested");
    mkdirSync(nested);
    const tree = staging();
    await expect(spawnHolder("true", {
      allowWrite: [nested, tree.folder], filesystemOwnership: { readRoots: [], writeRoots: [nested, tree.folder], hostStorageRoots: [] },
    }, tree)).rejects.toThrow("Container path lies inside another live holder's writable root");
  });

  it("admits two servers and a hook on one writable root, and none replaces a protected name of the others", async () => {
    // The data folder of a package lies in the Ave home, where every holder keeps its protected names in place.
    const home = join(root, "ave-home");
    const shared = join(home, "package-data");
    mkdirSync(shared, { recursive: true });
    vi.stubEnv("AVE_HOME", home);
    const start = (over: Partial<MxcConfinedChildSpec> = {}) => {
      const tree = staging();
      return spawnHolder('echo up; while read -r command; do eval "$command" >/dev/null 2>&1 && echo done || echo refused; done', {
        allowWrite: [shared, tree.folder], cwd: shared, filesystemOwnership: { readRoots: [], writeRoots: [shared, tree.folder], hostStorageRoots: [] }, ...over,
      }, tree);
    };
    const hook = await start({ egressOwner: { kind: "worker", role: "hook", pluginId: "package" } as never });
    const first = await start();
    const last = await start();
    const all = [hook, first, last];
    for (const holder of all) expect(await line(holder.process.stdout)).toBe("up");
    const run = async (holder: typeof all[number], command: string): Promise<string> => {
      const answer = line(holder.process.stdout);
      holder.process.stdin.write(`${command}\n`);
      return answer;
    };
    const check = async (holder: typeof all[number]): Promise<void> => {
      expect(await run(holder, `echo note > '${shared}/note' && mv '${shared}/note' '${shared}/moved'`)).toBe("done");
      for (const name of [".vscode", ".husky", ".config"]) {
        expect(await run(holder, `ln -sfn /tmp '${shared}/${name}' && test -L '${shared}/${name}'`), name).toBe("refused");
        expect(await run(holder, `mv '${shared}/${name}' '${shared}/away'`), name).toBe("refused");
      }
    };
    for (const holder of all) await check(holder);
    // The hook made the folders at these names; its end leaves them to the servers that still run.
    await hook.release();
    for (const holder of [first, last]) await check(holder);
    await first.release();
    await check(last);
  });

  it("refuses a write grant outside the captured envelope, and a working directory inside the runtime root", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const tree = staging();
    await expect(spawnHolder("true", {
      allowWrite: [outside, tree.folder], filesystemOwnership: { readRoots: [], writeRoots: [data, tree.folder], hostStorageRoots: [] },
    }, tree)).rejects.toThrow("Container write grant is outside this holder's captured write roots");
    await expect(spawnHolder("true", { cwd: requireMxcContainerStartRoot() })).rejects.toThrow("Container working directory is inside the sandbox runtime root");
  });

  it("admits a holder identity once, and refuses a child of a released parent", async () => {
    const identity = {};
    const parent = await spawnHolder("echo up; exec /bin/cat", { holder: identity, egressOwner: { kind: "worker", role: "plugin-child", pluginId: "p" } as never });
    expect(await line(parent.process.stdout)).toBe("up");
    await expect(spawnHolder("true", { holder: identity })).rejects.toThrow("Extension holder incarnation is invalid or already admitted");
    await parent.release();
    const workerData = join(root, "worker");
    mkdirSync(workerData);
    const tree = staging();
    await expect(spawnHolder("true", {
      parent, workerTransport: "output-only-v1", egressOwner: { kind: "worker", role: "worker", pluginId: "p", instanceId: "w" } as never,
      allowWrite: [workerData, tree.folder], filesystemOwnership: { readRoots: [], writeRoots: [workerData, tree.folder], hostStorageRoots: [] },
    }, tree)).rejects.toThrow("Extension parent backend is no longer admitted");
    expect(existsSync(markers()) ? readdirSync(markers()) : []).toEqual([]);
  });

  describe("the holder callers' adapter (H14)", () => {
    const bundled: MxcBundledHolder[] = [];
    afterEach(async () => { await Promise.allSettled(bundled.splice(0).map(holder => holder.release())); });
    const closedByPerson = (...rules: string[]): void => bindExtensionFileDenies(async () =>
      [savedFileDenies(data, rules.map(pattern => ({ pattern, action: "deny" as const })))].filter(denies => denies !== undefined));
    async function bundledHolder(script: string, over: Partial<Parameters<typeof spawnMxcBundledHolder>[0]> = {}): Promise<MxcBundledHolder> {
      const holder = await spawnMxcBundledHolder({
        label: "test:linux-bundled", command: "/bin/sh", args: ["-c", script], baseEnv: { PATH }, holderEnv: {},
        allowRead: [], allowWrite: [data], ownedReadRoots: [],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "h14" } as never, ...over,
      });
      bundled.push(holder);
      return holder;
    }

    it("N1: an MCP-style server starts in the container in its own staging HOME, with fds 0/1/2 only, byte-exact both ways", async () => {
      const holder = await bundledHolder("fds=; for fd in 3 4 5 6 7 8 9; do [ -e /dev/fd/$fd ] && fds=\"$fds$fd\"; done; echo \"$HOME|$TMPDIR|fds=$fds\"; exec /bin/cat");
      expect(holder.confinement).toBe("linux-container");
      const [home, temp, fds] = (await line(holder.process.stdout)).split("|") as [string, string, string];
      expect(home).toMatch(/\/staging\/[0-9a-f]{32}\/home$/u);
      expect(temp).toBe(home.replace(/home$/u, "temp"));
      expect(fds).toBe("fds=");
      const payload = Buffer.alloc(16 * 1024 * 1024, 0x61);
      const echoed = collect(holder.process.stdout);
      holder.process.stdin.end(payload);
      const text = await echoed;
      expect(text.length).toBe(payload.length);
      expect(text === payload.toString()).toBe(true);
    });

    it("a one-shot holder that ended before its start returned still hands over all it wrote, on both streams", async () => {
      // The run ends before its ready byte's resident set can be read; its output must outlive that wait.
      const holder = await bundledHolder("echo one-shot-out; echo one-shot-err >&2");
      const [out, err] = await Promise.all([collect(holder.process.stdout), collect(holder.process.stderr)]);
      expect(await holder.process.completion).toMatchObject({ exitCode: 0 });
      expect(out).toBe("one-shot-out\n");
      expect(err).toBe("one-shot-err\n");
    });

    // Design 10.4 N2: what a holder with one write root cannot reach. Each probe prints ok or no; nothing prints content.
    it("N2: denies the Ave home, the home's secret dotfolder and writes outside its root, and its own root cannot be moved; writing inside works", async () => {
      // The sensitive floor is anchored at the policy home ($HOME): a fixture home with its own key, never the account's.
      const policyHome = join(root, "policy-home");
      const ssh = join(policyHome, ".ssh");
      mkdirSync(ssh, { recursive: true });
      writeFileSync(join(ssh, "id_fixture"), "fixture key");
      vi.stubEnv("HOME", policyHome);
      // The Ave home too is a fixture with content, so its denial is not an empty folder read as one.
      const fixtureHome = join(root, "ave-home");
      mkdirSync(fixtureHome);
      writeFileSync(join(fixtureHome, "settings.json"), "{}");
      vi.stubEnv("AVE_HOME", fixtureHome);
      expect(aveHome()).toBe(fixtureHome);
      // Control: the host sees both. A denied folder is masked: inside it is absent or empty.
      expect(readdirSync(ssh)).toEqual(["id_fixture"]);
      expect(readdirSync(aveHome())).toEqual(["settings.json"]);
      const probe = `r() { if "$@" >/dev/null 2>&1; then printf ok; else printf no; fi; printf '|'; }
        seen() { [ -n "$(ls -A "$1" 2>/dev/null)" ]; }
        r seen "$1"; r seen "$2"; r sh -c 'echo x > "$0/x"' "$3"; r sh -c 'echo own > "$0/own"' "$4"; r mv "$4" "$4-moved"; echo`;
      const holder = await bundledHolder("", { args: ["-c", probe, "sh", aveHome(), ssh, root, data] });
      const out = await collect(holder.process.stdout);
      expect(await holder.process.completion).toMatchObject({ exitCode: 0 });
      // Ave home, dotfolder, outside, own write, rename of its own root
      expect(out.trim().split("|").slice(0, 5)).toEqual(["no", "no", "no", "ok", "no"]);
      expect(readFileSync(join(data, "own"), "utf8")).toBe("own\n");
      expect(existsSync(join(root, "x"))).toBe(false);
    });

    // Design 10.4 N20 through a real holder: a long-lived holder's user-folder root watches its absent protected names
    // (design 7.1). The write succeeds inside; at release it is in quarantine. Control: a one-run holder is masked.
    it("N20: a long-lived holder's protected-name writes succeed inside and are quarantined at release; a one-run holder is denied", async () => {
      mkdirSync(join(data, ".git"));
      const writes = `for t in .vscode/tasks.json .git/hooks/pre-commit; do mkdir -p "$1/$(dirname $t)" 2>/dev/null; if echo x > "$1/$t" 2>/dev/null; then printf ok; else printf no; fi; printf '|'; done; echo`;
      const server = await bundledHolder("", { args: ["-c", `${writes}; exec /bin/cat`, "sh", data] });
      expect(await line(server.process.stdout)).toBe("ok|ok|");
      expect(readdirSync(data).filter(name => name.startsWith(".vscode"))).toEqual([".vscode"]);
      await server.release();
      expect(existsSync(join(data, ".vscode", "tasks.json"))).toBe(false);
      expect(existsSync(join(data, ".git", "hooks", "pre-commit"))).toBe(false);
      const hook = await spawnHolder("", { args: ["-c", writes, "sh", data], cwd: data,
        egressOwner: { kind: "worker", role: "hook", pluginId: "p20" } as never });
      const hookOut = await collect(hook.process.stdout);
      // N16: the protected name is masked; a Git hook written during the run is quarantined after it.
      expect(hookOut.trim()).toBe("no|ok|");
      await hook.release();
      expect(existsSync(join(data, ".git", "hooks", "pre-commit"))).toBe(false);
    });

    // Review #764 P3-2, the N16/N20 halves only a real holder shows: host Git reads of a holder's write root are held
    // from its start until its stop is verified and the sweep ran, and the quarantine's receipt reaches the next
    // command's result. Control: the same root is free again after the release.
    it("N16/N20: host Git on a holder's write root is held while it runs, free after; its quarantine receipt reaches the next result", async () => {
      mkdirSync(join(data, ".git"));
      const git = (): ReturnType<typeof spawnHostGitIfWorkspaceFree> => spawnHostGitIfWorkspaceFree(data, "/usr/bin/git", ["--version"], { cwd: data, stdio: "ignore" });
      expect(isHostGitWorkspaceAvailable(data)).toBe(true);
      const server = await bundledHolder("", { args: ["-c", `mkdir -p "$1/.vscode" && echo x > "$1/.vscode/tasks.json" && echo up; exec /bin/cat`, "sh", data] });
      expect(await line(server.process.stdout)).toBe("up");
      expect(isHostGitWorkspaceAvailable(data)).toBe(false);
      expect(git()).toBe("held");
      await server.release();
      expect(isHostGitWorkspaceAvailable(data)).toBe(true);
      const control = git();
      if (typeof control === "string") throw new Error(`host Git did not start after the release: ${control}`);
      await new Promise(done => control.once("close", done));
      const receipt = await sweepWatchedRows({ commandId: "n20-next" });
      expect(receipt).toEqual(expect.stringContaining("[sandbox-watched-path-created]"));
      expect(receipt).toEqual(expect.stringContaining(".vscode"));
      // Delivered once: the result after it carries nothing.
      expect(await sweepWatchedRows({ commandId: "n20-after" })).toBeUndefined();
      // A one-run holder holds the root for its run the same way.
      const hook = await spawnHolder("echo up; read go", { cwd: data, egressOwner: { kind: "worker", role: "hook", pluginId: "p16" } as never });
      expect(await line(hook.process.stdout)).toBe("up");
      expect(git()).toBe("held");
      hook.process.stdin?.end("go\n");
      await hook.release();
      expect(isHostGitWorkspaceAvailable(data)).toBe(true);
    });

    // Review #764 P3-2, N3's other ends: a holder that ends by itself, on stdin EOF, its own exit or a SIGKILL, takes
    // what it started with it (the namespace's init is gone), with no release.
    it("N3: a holder's stdin EOF, its own exit and its death by SIGKILL each end the escapes it started, before any release", async () => {
      const shapes = (base: number, end: string) => [
        `/usr/bin/setsid /bin/sleep ${base} &`,
        `set -m; /bin/sleep ${base + 1} & set +m`,
        `nohup /bin/sh -c 'while :; do /bin/sleep ${base + 2}; done' >/dev/null 2>&1 &`,
        `/bin/sh -c '/bin/sleep ${base + 3} & exit 0' &`,
        "sleep 0.3; echo up",
        end,
      ].join("\n");
      const survivors = (base: number): string[] => execFileSync("/bin/ps", ["-Ao", "args="]).toString().split("\n")
        .filter(row => [0, 1, 2, 3].some(offset => row.includes(`sleep ${base + offset}`)));
      for (const [base, end, finish] of [
        [3360, "exec /bin/cat", "eof"], [3370, "read go; exit 0", "exit"], [3380, "read go; kill -KILL $$", "kill"],
      ] as const) {
        const holder = await bundledHolder(shapes(base, end));
        expect(await line(holder.process.stdout)).toBe("up");
        expect(survivors(base).length, finish).toBeGreaterThanOrEqual(4);
        holder.process.stdin.end(finish === "eof" ? undefined : "go\n");
        await holder.process.completion;
        await vi.waitFor(() => expect(survivors(base), finish).toEqual([]), { timeout: 5_000, interval: 50 });
      }
    });

    it("N2b: two holders cannot read each other's staging HOME or temp", async () => {
      const first = await bundledHolder("echo \"$HOME|$TMPDIR\"; echo first > \"$HOME/h\"; echo first > \"$TMPDIR/t\"; exec /bin/cat");
      const [home, temp] = (await line(first.process.stdout)).split("|") as [string, string];
      const second = await bundledHolder("", { args: ["-c", "for f in \"$1/h\" \"$2/t\"; do if cat \"$f\" >/dev/null 2>&1; then printf ok; else printf no; fi; done; echo", "sh", home, temp],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "n2b" } as never });
      expect((await collect(second.process.stdout)).trim()).toBe("nono");
      // Control: the files are there.
      expect(readFileSync(join(home, "h"), "utf8")).toBe("first\n");
      expect(readFileSync(join(temp, "t"), "utf8")).toBe("first\n");
    });

    it("N9: arguments with spaces, quotes, $, backticks, a newline and a leading - arrive identical", async () => {
      const words = ["a b", "q'uote", "d\"q", "$HOME", "`id`", "line\nbreak", "-leading", "--seccomp", "*", ""];
      const holder = await bundledHolder("", { args: ["-c", "for a in \"$@\"; do printf '%s\\0' \"$a\"; done", "sh", ...words] });
      const out = await collect(holder.process.stdout);
      expect(out.split("\0").slice(0, -1)).toEqual(words);
    });

    it("N6: a hook's stdin JSON comes out, its non-zero status passes through, and a stop at a deadline leaves nothing running", async () => {
      const hookOwner = { kind: "worker", role: "hook", pluginId: "p6" } as never;
      const hook = await bundledHolder("cat; exit 3", { egressOwner: hookOwner });
      const json = JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { command: "ls -la" } });
      const out = collect(hook.process.stdout);
      hook.process.stdin.end(json);
      expect(await out).toBe(json);
      expect(await hook.process.completion).toMatchObject({ exitCode: 3 });
      await hook.release();
      const late = await bundledHolder("exec /bin/sleep 3319", { egressOwner: hookOwner });
      const running = (): boolean => execFileSync("/bin/ps", ["-Ao", "args="]).toString().includes("sleep 3319");
      await vi.waitFor(() => expect(running()).toBe(true), { timeout: 5_000, interval: 50 });
      await late.release();
      expect(running()).toBe(false);
    });

    // Design 10.4 N10: a one-run holder and a long-lived one on one write root, with the placeholder check boot installs.
    // The second masks the first's placeholder and never removes it; the first's release does.
    it("N10: a long-lived holder starts beside a live one-run holder's placeholder, masks it and leaves it to that run's release", async () => {
      installMxcLinuxWatchedPlaceholderOccupant();
      try {
        const first = await spawnHolder("echo up; exec /bin/cat", { cwd: data, egressOwner: { kind: "worker", role: "hook", pluginId: "p10" } as never });
        expect(await line(first.process.stdout)).toBe("up");
        expect(existsSync(join(data, ".vscode"))).toBe(true);
        const second = await bundledHolder("", { args: ["-c",
          `if echo x > "$1/.vscode/tasks.json" 2>/dev/null; then echo wrote; else echo refused; fi; exec /bin/cat`, "sh", data] });
        expect(await line(second.process.stdout)).toBe("refused");
        expect(existsSync(join(data, ".vscode", "tasks.json"))).toBe(false);
        await second.release();
        expect(existsSync(join(data, ".vscode"))).toBe(true);
        await first.release();
        expect(existsSync(join(data, ".vscode"))).toBe(false);
      } finally {
        setWatchedPlaceholderOccupant(() => false);
      }
    });

    // Review #764 P3-2, N10 with a shell on the same root. Shells are not co-holders: a holder starts beside a live
    // shell's placeholders. This is the shell's own placeholder hold (the rows a one-run start ranks, as
    // mxc-posix-shell-launch holds them); no shell process runs, since the placeholders are all a shell shares with a
    // holder on its root. The holder masks the shell's placeholder, never removes it, and the shell's release does.
    it("N10: a holder starts beside a live shell's placeholder on its root, masks it and leaves it to the shell's release", async () => {
      const route = provenLinuxHolderRoute();
      if (route === undefined) throw new Error("the holder route was not proven");
      // As boot does (sandbox-init): a watched name held by a live Ave placeholder is vacant for the holder's watch.
      installMxcLinuxWatchedPlaceholderOccupant();
      const rows = await captureLinuxHolderRows({ fileDenies: { rules: [], own: [] }, readRoots: [], writeRoots: [data], floorPierces: [], longLived: false, route, runtimeRoot: requireMxcContainerStartRoot() });
      const shell = await holdMxcLinuxPlaceholders(rows.lookups, (lookups) => rankPosixContainerRows(rows.model, "bubblewrap", lookups));
      try {
        expect(existsSync(join(data, ".vscode"))).toBe(true);
        const holder = await bundledHolder("", { args: ["-c",
          `if echo x > "$1/.vscode/tasks.json" 2>/dev/null; then echo wrote; else echo refused; fi; exec /bin/cat`, "sh", data] });
        expect(await line(holder.process.stdout)).toBe("refused");
        expect(existsSync(join(data, ".vscode", "tasks.json"))).toBe(false);
        await holder.release();
        // The holder's release leaves the shell's placeholder.
        expect(existsSync(join(data, ".vscode"))).toBe(true);
      } finally {
        await shell.release();
        setWatchedPlaceholderOccupant(() => false);
      }
      expect(existsSync(join(data, ".vscode"))).toBe(false);
    });

    // Design 10.4 N17 online, through the bridge: the holder's own TERM reaches the holder, not the bridge above it.
    it("N17: an online holder that traps TERM runs its trap at release; control: TERM to its outer bwrap alone does not reach it", async () => {
      const script = `trap 'echo term > "$1/n17-$2"; exit 0' TERM; echo up; while :; do sleep 0.1; done`;
      const holder = await bundledHolder("", { args: ["-c", script, "sh", data, "release"] });
      expect(await line(holder.process.stdout)).toBe("up");
      await holder.release();
      expect(readFileSync(join(data, "n17-release"), "utf8")).toBe("term\n");
      const control = await bundledHolder("", { args: ["-c", script, "sh", data, "bwrap"],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "n17c" } as never });
      expect(await line(control.process.stdout)).toBe("up");
      // The outer bwrap: the holder's ancestor whose parent is this process.
      const parentOf = (pid: number): number => Number(readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /su, "").split(" ")[1]);
      let outer = control.process.id;
      while (parentOf(outer) !== process.pid) outer = parentOf(outer);
      process.kill(outer, "SIGTERM");
      await control.process.completion;
      expect(existsSync(join(data, "n17-bwrap"))).toBe(false);
    });

    // Design 10.4 N5: a stand-in host proves the route, starts a holder that does not read stdin, and is killed with
    // SIGKILL. bwrap's parent-death signal ends the holder. Control: a detached process the host started survives.
    it("N5: a host killed with SIGKILL leaves no holder running; its detached non-holder child survives (control)", async () => {
      const { spawnSacrificialHost } = await import("../../__tests__/support/sacrificial-host.js");
      const report = join(root, "n5.json");
      const hostBase = join(root, "n5-base");
      const hostHome = join(hostBase, "ave");
      const write = join(root, "n5-write");
      mkdirSync(hostHome, { recursive: true, mode: 0o700 });
      mkdirSync(write);
      const source = `
        const [wrap, route, linux, launch, capability, runtime, relay, resources, report, write] = process.argv.slice(1);
        const { spawn } = await import("node:child_process");
        const { writeFileSync } = await import("node:fs");
        const { establishMxcRuntimeRoot, requireMxcContainerStartRoot } = await import(runtime);
        const { requireMxcLinuxShellPrograms, linuxHolderBwrap } = await import(linux);
        const { establishLinuxCaptureFolder } = await import(launch);
        const pins = (await import("${resolve("src/permissions/mxc-linux-seccomp-pins.json")}", { with: { type: "json" } })).default;
        establishMxcRuntimeRoot();
        (await import(relay)).startEgressRelayService({ ask: async () => false });
        const programs = await requireMxcLinuxShellPrograms({ resourcePath: resources, isPackaged: false });
        const pin = pins[process.arch === "arm64" ? "arm64" : "x64"];
        (await import(route)).setProvenLinuxHolderRoute({ programs, helperSha256: pin,
          captureFolder: establishLinuxCaptureFolder(requireMxcContainerStartRoot(), programs.helper, pin), bwrap: linuxHolderBwrap("/usr/bin/bwrap") });
        (await import(capability)).setPluginWorkerConfinementRequestedAtBoot(true);
        const started = await (await import(wrap)).spawnMxcBundledHolder({ label: "test:n5", command: "/bin/sh", args: ["-c", "exec /bin/sleep 3331"],
          baseEnv: { PATH: "/usr/bin:/bin" }, holderEnv: {}, allowRead: [], allowWrite: [write], ownedReadRoots: [],
          egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "n5" } });
        const control = spawn("/bin/sleep", ["3332"], { detached: true, stdio: "ignore" });
        control.unref();
        writeFileSync(report, JSON.stringify([started.process.id, control.pid]));
        setInterval(() => {}, 1000);
      `;
      const host = spawnSacrificialHost(source, [resolve("src/sandbox/wrap-bundled-command.ts"), resolve("src/permissions/linux-holder-route.ts"),
        resolve("src/permissions/mxc-linux.ts"), resolve("src/permissions/mxc-linux-holder-launch.ts"), resolve("src/permissions/sandbox-capability.ts"),
        resolve("src/permissions/mxc-runtime-root.ts"), resolve("src/permissions/egress-relay/relay.ts"), resolve("resources"), report, write],
        tsxChildEnv({ HOME: hostBase, AVE_HOME: hostHome, AVE_TEST_MXC_RUNTIME_ROOT: "null" }));
      let pids: number[] = [];
      const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
      try {
        await vi.waitFor(() => { pids = JSON.parse(readFileSync(report, "utf8")) as number[]; }, { timeout: 30_000, interval: 100 });
        const [holderPid, controlPid] = pids as [number, number];
        expect(alive(holderPid)).toBe(true);
        host.kill("SIGKILL");
        // The launch gate's watcher (managed-child-processes.ts) carries the holder's whole command line and ends itself
        // just after the holder, so the process list is part of what is awaited.
        await vi.waitFor(() => {
          expect(alive(holderPid)).toBe(false);
          expect(execFileSync("/bin/ps", ["-Ao", "args="]).toString()).not.toContain("sleep 3331");
        }, { timeout: 5_000, interval: 50 });
        expect(alive(controlPid)).toBe(true);
      } finally {
        host.kill("SIGKILL");
        for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
      }
    }, 60_000);

    // R3 / A5, a known limit (architecture.md, Linux): bwrap binds literal paths, so a user write-deny glob cannot rank
    // as a row and every holder start is refused, never asked. Control: the same deny as a literal path starts.
    it("starts with what a saved rule closes closed, by path and by pattern, and not at all when a rule closes its whole folder", async () => {
      for (const name of ["local.env", "open.txt"]) writeFileSync(join(data, name), name);
      const probe = "cat local.env 2>/dev/null || echo unread; printf x >> local.env 2>/dev/null || echo unchanged; cat open.txt";
      const start = async (rule: string) => {
        closedByPerson(rule);
        const holder = await bundledHolder(`{ ${probe}; } 2>/dev/null | tr '\\n' ' '; echo`, { cwd: data });
        const shown = (await line(holder.process.stdout)).replace(/\s+/gu, " ").trim();
        await holder.release();
        return shown;
      };
      try {
        for (const path of [join(data, "local.env"), join(data, "*.env")]) {
          expect(await start(`Edit(${path})`), path).toBe("local.envunchanged open.txt");
          expect(await start(`Read(${path})`), path).toBe("unread unchanged open.txt");
        }
        await expect(start(`Read(${data}/**)`)).rejects.toThrow(`Read(${data}/**)`);
      } finally { closedByPerson(); }
    });

    // Design 10.4 N8 for a worker: a refused host goes through the worker's own bridge to the relay's ask, under the
    // worker's owner, and the worker gets the refusal. (egress-deny-native audits the wrapped worker where a wrap remains.)
    it("N8: a worker holder's unasked host reaches the relay's ask under the worker and is refused", async () => {
      const asked: { host: string; owner: string }[] = [];
      await stopEgressRelayService();
      startEgressRelayService({ ask: async (destination, context) => {
        // The ask's key is the invocation token; the owner it names is the one the start registered.
        asked.push({ host: destination.host, owner: JSON.stringify(egressInvocationOwner(context.attributionKey) ?? null) });
        return false;
      } });
      const tree = staging();
      const parentData = join(root, "n8-plugin");
      mkdirSync(parentData);
      const parent = await spawnHolder("echo parent; exec /bin/cat", {
        label: "plugin-child:p8", egressOwner: { kind: "worker", role: "plugin-child", pluginId: "p8" } as never,
        allowWrite: [parentData, tree.folder], filesystemOwnership: { readRoots: [], writeRoots: [parentData, tree.folder], hostStorageRoots: [] },
      }, tree);
      expect(await line(parent.process.stdout)).toBe("parent");
      const connect = `port=\${HTTPS_PROXY##*:}; exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 9
        printf 'CONNECT refused-n8.example:443 HTTP/1.1\\r\\nHost: refused-n8.example:443\\r\\n\\r\\n' >&3; IFS= read -r line <&3; echo "$line"`;
      const worker = await bundledHolder("", { command: "/bin/bash", args: ["-c", connect],
        label: "worker:p8:w", egressOwner: { kind: "worker", role: "worker", pluginId: "p8", instanceId: "w" } as never,
        workerTransport: "output-only-v1", parent });
      expect((await collect(worker.process.stdout)).trim()).toMatch(/^HTTP\/1\.[01] 403 /u);
      expect(asked.map(entry => entry.host)).toEqual(["refused-n8.example"]);
      expect(JSON.parse(asked[0]?.owner ?? "null")).toMatchObject({ role: "worker", pluginId: "p8", instanceId: "w" });
    });

    // Design 10.4 N8, the allowed half (review #764 P2-4), twin of seatbelt-holder-boundary's N8/N9: after the flip all
    // Linux extension egress is holder -> its bridge -> proxy socket -> relay, so an allowed host must work end to end.
    // SN-N2 rides on it: the holder's own socket file is mounted inside the masked socket directory, so the bridge
    // working proves that mount, while another holder's per-run directory beside it stays out of sight.
    it("N8: a holder reaches an allowed host through its bridge and the relay's ask, and the upstream sees the request", async () => {
      const { createServer: createHttpServer } = await import("node:http");
      // Placed by a separate process: nothing in this process learned of the directory from it.
      const other = await startForeignSocketHolder(join(realpathSync.native("/tmp"), `ave-holder-sockets-${process.geteuid?.()}`));
      const otherRun = posix.dirname(other.socketPath);
      const sibling = other.siblingPath;
      expect(lstatSync(other.socketPath).isSocket()).toBe(true);
      const hits: string[] = [];
      const upstream = createHttpServer((req, res) => { hits.push(req.url ?? ""); res.end("n8-upstream"); });
      const upstreamPort = await new Promise<number>(done => upstream.listen(0, "127.0.0.1", () => done((upstream.address() as { port: number }).port)));
      const asked: { host: string; phase: string; owner: string }[] = [];
      await stopEgressRelayService();
      startEgressRelayService({
        ask: async (destination, context) => {
          asked.push({ host: destination.host, phase: context.phase, owner: JSON.stringify(egressInvocationOwner(context.attributionKey) ?? null) });
          return destination.host === "allowed-n8.example";
        },
        resolve: async () => [{ address: "93.184.215.14" }],
        router: async () => ({ routes: [{ kind: "http", host: "127.0.0.1", port: upstreamPort, resolvesNames: true }] }),
      });
      try {
        const get = `if [ -e '${otherRun}' ] || [ -e '${other.socketPath}' ] || /bin/cat '${sibling}' 2>/dev/null; then echo socket-directory-visible; exit 21; fi
          port=\${HTTP_PROXY##*:}; exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 9
          printf 'GET http://allowed-n8.example:${upstreamPort + 1}/ok HTTP/1.1\\r\\nHost: allowed-n8.example:${upstreamPort + 1}\\r\\nConnection: close\\r\\n\\r\\n' >&3
          /bin/cat <&3`;
        const holder = await bundledHolder("", { command: "/bin/bash", args: ["-c", get],
          egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "n8-allowed" } as never });
        const text = await collect(holder.process.stdout);
        expect(text, text).toMatch(/^HTTP\/1\.[01] 200 /u);
        expect(text, text).toContain("n8-upstream");
        expect(hits).toEqual([`http://allowed-n8.example:${upstreamPort + 1}/ok`]);
        // Asked by name, then for the resolved addresses, both under the holder's owner.
        expect(asked.map(entry => `${entry.host}:${entry.phase}`)).toEqual(["allowed-n8.example:name", "allowed-n8.example:resolved"]);
        for (const entry of asked) expect(JSON.parse(entry.owner)).toMatchObject({ role: "mcp-server", instanceId: "n8-allowed" });
      } finally {
        await other.stop();
        upstream.close();
        await stopEgressRelayService();
        startEgressRelayService({ ask: async () => false });
      }
    });

    // Design 10.4 N3: release ends what a holder started to escape it; a live control holder keeps its own.
    it("N3: release ends a setsid sleeper, a setpgid escape, a nohup loop and a double fork; a live control holder keeps its own", async () => {
      const shapes = (base: number) => [
        `/usr/bin/setsid /bin/sleep ${base} &`,
        `set -m; /bin/sleep ${base + 1} & set +m`,
        `nohup /bin/sh -c 'while :; do /bin/sleep ${base + 2}; done' >/dev/null 2>&1 &`,
        `/bin/sh -c '/bin/sleep ${base + 3} & exit 0' &`,
        "sleep 0.3; echo up",
        "exec /bin/cat",
      ].join("\n");
      const survivors = (base: number): string[] => execFileSync("/bin/ps", ["-Ao", "args="]).toString().split("\n")
        .filter(row => [0, 1, 2, 3].some(offset => row.includes(`sleep ${base + offset}`)));
      const controlRoot = join(root, "n3-control");
      mkdirSync(controlRoot);
      const target = await bundledHolder(shapes(3340));
      const control = await bundledHolder(shapes(3350), { allowWrite: [controlRoot],
        egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "n3c" } as never });
      expect(await line(target.process.stdout)).toBe("up");
      expect(await line(control.process.stdout)).toBe("up");
      expect(survivors(3340).length).toBeGreaterThanOrEqual(4);
      await target.release();
      await vi.waitFor(() => expect(survivors(3340)).toEqual([]), { timeout: 5_000, interval: 50 });
      expect(survivors(3350).length).toBeGreaterThanOrEqual(4);
      await control.release();
      await vi.waitFor(() => expect(survivors(3350)).toEqual([]), { timeout: 5_000, interval: 50 });
    });

    it("refuses a holder's connect to a socket named like an office instance's pipe; the host connects (control)", async () => {
      const python = "/usr/bin/python3";
      if (!existsSync(python)) throw new Error(`this case needs ${python} as the holder's socket client`);
      const pipe = `/tmp/OSL_PIPE_${process.getuid?.() ?? "unknown"}_SingleOfficeIPC_avetest${randomBytes(4).toString("hex")}`;
      const server = createUnixServer(socket => socket.end("office\n"));
      await new Promise<void>(done => server.listen(pipe, done));
      try {
        const client = `import socket, sys
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(sys.argv[1]); print("connected:" + s.recv(16).decode().strip())
except OSError as error:
    print("refused:" + type(error).__name__)`;
        // Asynchronous: the server answers on this process's event loop.
        const control = (await promisify(execFile)(python, ["-c", client, pipe], { encoding: "utf8" })).stdout.trim();
        expect(control).toBe("connected:office");
        const holder = await bundledHolder("", { command: python, args: ["-c", client, pipe] });
        const [out, err] = await Promise.all([collect(holder.process.stdout), collect(holder.process.stderr)]);
        const { exitCode } = await holder.process.completion;
        // The filter refuses the Unix socket itself, before any path is named.
        expect(`${out.trim()}|${exitCode}|${err.slice(-300)}`).toMatch(/^refused:(PermissionError|OSError)\|0\|$/u);
      } finally {
        await new Promise(done => server.close(done));
      }
    });

    it("a holder whose stderr nobody reads still runs to its end: unread diagnostics never stall it", async () => {
      const holder = await bundledHolder("head -c 1048576 /dev/zero >&2; echo done");
      expect(await line(holder.process.stdout)).toBe("done");
      expect(await holder.process.completion).toMatchObject({ exitCode: 0 });
    });

    it("N1: 1,000 JSON-RPC round trips through a holder arrive byte-exact and in order", async () => {
      const holder = await bundledHolder("exec /bin/cat");
      let buffered = "";
      const waiting: ((row: string) => void)[] = [];
      holder.process.stdout.on("data", (chunk: Buffer) => {
        buffered += chunk.toString();
        for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
          const row = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          waiting.shift()?.(row);
        }
      });
      for (let id = 1; id <= 1_000; id++) {
        const request = JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { text: `ü ${id} \u0000 "q"` } });
        const echoed = new Promise<string>(done => waiting.push(done));
        holder.process.stdin.write(`${request}\n`);
        expect(await echoed).toBe(request);
      }
    }, 60_000);

    // Design 10.4 N15: a holder's environment never travels as words. Read from the host: the command lines of every
    // process in its tree (both bwraps, the launcher shell, the bridge, the holder). Control: the same value as an argument.
    it("N15: a secret in a holder's environment is in no command line of its tree; the holder sees it; as an argument it shows", async () => {
      const secret = `n15-${randomBytes(12).toString("hex")}`;
      const tree = (pid: number): number[] => {
        let outer = pid;
        const parentOf = (of: number): number => Number(readFileSync(`/proc/${of}/stat`, "utf8").replace(/^.*\) /su, "").split(" ")[1]);
        while (parentOf(outer) !== process.pid) outer = parentOf(outer);
        const below = (of: number): number[] => readFileSync(`/proc/${of}/task/${of}/children`, "utf8").trim().split(/\s+/u).filter(Boolean)
          .map(Number).flatMap(child => [child, ...below(child)]);
        return [outer, ...below(outer)];
      };
      const words = (pids: number[]): string => pids.map(pid => readFileSync(`/proc/${pid}/cmdline`, "utf8")).join("\n");
      const holder = await bundledHolder("echo \"$N15_SECRET\"; exec /bin/cat", { holderEnv: { N15_SECRET: secret } });
      expect(await line(holder.process.stdout)).toBe(secret);
      const members = tree(holder.process.id);
      expect(members.length).toBeGreaterThanOrEqual(4);
      expect(words(members)).not.toContain(secret);
      await holder.release();
      const control = await bundledHolder("", { args: ["-c", "echo up; exec /bin/cat", "sh", secret] });
      expect(await line(control.process.stdout)).toBe("up");
      expect(words(tree(control.process.id))).toContain(secret);
    });

    // Design 10.4 N7, the tree's :206 limit, pinned: a file deny binds the file present at spawn, so a file the host
    // renames over a read-denied one under a live holder is readable to it afterwards.
    it("N7: a file the host renames over a read-denied file under a live holder is readable to it (the :206 limit)", async () => {
      const denied = join(data, "denied.env");
      writeFileSync(denied, "first");
      try {
        await initializeOsSandbox({ allowedDomains: [], denyRead: [denied] });
        const holder = await bundledHolder("", { args: ["-c",
          "probe() { if c=$(cat \"$1\" 2>/dev/null) && [ -n \"$c\" ]; then echo \"read:$c\"; else echo denied; fi; }; probe \"$1\"; read go; probe \"$1\"", "sh", denied] });
        expect(await line(holder.process.stdout)).toBe("denied");
        writeFileSync(join(data, "replacement"), "second");
        renameSync(join(data, "replacement"), denied);
        const after = line(holder.process.stdout);
        holder.process.stdin.write("go\n");
        expect(await after).toBe("read:second");
      } finally {
        await resetOsSandbox();
        startEgressRelayService({ ask: async () => false });
      }
    });

    // Design 10.4 N7, the write half (review #764 P2-4): the same :206 limit for a write-protected file. A file deny
    // binds the file present at spawn read-only, so a file the host renames over it is writable to the holder after.
    it("N7: a file the host renames over a write-protected file under a live holder is writable to it (the :206 limit)", async () => {
      const guarded = join(data, "guarded.env");
      writeFileSync(guarded, "first");
      try {
        closedByPerson(`Edit(${guarded})`);
        const holder = await bundledHolder("", { args: ["-c",
          "probe() { if printf '%s' \"$2\" >> \"$1\" 2>/dev/null; then echo wrote; else echo refused; fi; }; probe \"$1\" one; read go; probe \"$1\" two", "sh", guarded] });
        expect(await line(holder.process.stdout)).toBe("refused");
        expect(readFileSync(guarded, "utf8")).toBe("first");
        writeFileSync(join(data, "replacement"), "second");
        renameSync(join(data, "replacement"), guarded);
        const after = line(holder.process.stdout);
        holder.process.stdin.write("go\n");
        expect(await after).toBe("wrote");
        expect(readFileSync(guarded, "utf8")).toBe("secondtwo");
      } finally { closedByPerson(); }
    });

    // Review #758 P3-5: the launcher's call carries each environment value as a word, and the helper's capture walks
    // the words by arity, so a value that reads like a descriptor option is an operand, never an option.
    it("starts a holder whose environment values read --seccomp, --file, --args and --", async () => {
      const holder = await bundledHolder("echo \"$A|$B|$C|$D\"", { holderEnv: { A: "--seccomp", B: "--file", C: "--args", D: "--" } });
      expect(await line(holder.process.stdout)).toBe("--seccomp|--file|--args|--");
    });

    it("N18: a worker under a plugin child is released with it when the parent goes first, and a new one under it is refused", async () => {
      const parentData = join(root, "plugin-data");
      const workerData = join(root, "worker-data");
      mkdirSync(parentData);
      mkdirSync(workerData);
      // The plugin child is started by its own adapter straight through row 2, as in the product.
      const tree = staging();
      const parent = await spawnHolder("echo parent; exec /bin/cat", {
        label: "plugin-child:p18", egressOwner: { kind: "worker", role: "plugin-child", pluginId: "p18" } as never,
        allowWrite: [parentData, tree.folder], filesystemOwnership: { readRoots: [], writeRoots: [parentData, tree.folder], hostStorageRoots: [] },
      }, tree);
      expect(await line(parent.process.stdout)).toBe("parent");
      const worker = await bundledHolder("echo worker; exec /bin/sleep 3318", {
        label: "worker:p18:w", egressOwner: { kind: "worker", role: "worker", pluginId: "p18", instanceId: "w" } as never,
        workerTransport: "output-only-v1", parent, allowWrite: [workerData],
      });
      expect(await line(worker.process.stdout)).toBe("worker");
      const running = (): boolean => execFileSync("/bin/ps", ["-Ao", "args="]).toString().includes("sleep 3318");
      expect(running()).toBe(true);
      await parent.release();
      await vi.waitFor(() => expect(running()).toBe(false), { timeout: 5_000, interval: 50 });
      await expect(bundledHolder("true", {
        label: "worker:p18:w2", egressOwner: { kind: "worker", role: "worker", pluginId: "p18", instanceId: "w2" } as never,
        workerTransport: "output-only-v1", parent, allowWrite: [workerData],
      })).rejects.toThrow("Extension parent backend is no longer admitted");
    });
  });

});
