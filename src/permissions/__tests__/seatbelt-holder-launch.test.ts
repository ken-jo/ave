import { foldersAbove } from "../closed-file-folders.js";
import { ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { spawnGatedManagedProcess } from "../../main/managed-child-processes.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";

vi.mock("../os-sandbox.js", () => ({
  seatbeltHolderFloorRows: () => [{ path: "/users/example/.ssh", literal: false, access: "denied", reason: "secrets" }],
  getDefaultSensitiveWriteDenyEntries: () => [],
  runWithSandboxWritePreflight: (_signal: unknown, run: () => unknown) => run(),
}));

const writePolicy = vi.hoisted(() => ({ narrowed: [] as { root: string; reason: string }[] }));
vi.mock("../sandbox-write-policy.js", async (actual) => ({
  ...await actual<typeof import("../sandbox-write-policy.js")>(),
  buildSeatbeltSandboxWritePolicy: (roots: readonly string[]) => ({ allowWrite: [...roots], narrowedWriteRoots: writePolicy.narrowed, literalRows: [], patternRows: [], routingPins: [] }),
}));

import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { buildSeatbeltShellRequest } from "../mxc-macos.js";
import { posixPolicyLookups, rankPosixContainerRows, type PosixPolicyLookups } from "../mxc-posix.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, type PolicyFloorRow } from "../policy-model.js";
import { buildSeatbeltShellProfile, splitSeatbeltPolicyRows } from "../seatbelt-profile.js";
import {
  captureSeatbeltHolderFloors, composeSeatbeltHolderLaunch, HOLDER_READY_SHIM, HOLDER_SHELL, measureSeatbeltHolderLaunchers,
  seatbeltHolderLaunchDigest, startSeatbeltHolderNow, type SeatbeltHolderFloors, type SeatbeltHolderLaunchInput,
} from "../seatbelt-holder-launch.js";

const gate = vi.hoisted(() => ({ spawn: vi.fn(), confirmExit: vi.fn(), census: vi.fn() }));
vi.mock("../holder-exit-baseline.js", () => ({ captureHolderExitBaseline: gate.census }));
vi.mock("../../main/managed-child-processes.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../main/managed-child-processes.js")>(),
  spawnGatedManagedProcess: gate.spawn,
  observeManagedProcessGroup: () => ({ confirmExit: gate.confirmExit }),
}));
vi.mock("../holder-label-sweep.js", async importOriginal => ({
  ...await importOriginal<typeof import("../holder-label-sweep.js")>(),
  assertHolderSweepHelperUnchanged: () => {},
}));

const TREE: Record<string, readonly string[]> = { "/": ["users", "workspace", "tmp"], "/users": ["example"], "/users/example": [".ssh", ".ave", "notes"] };
const lookups: PosixPolicyLookups = {
  home: "/users/example", foldsCase: true, canonical: path => path, exists: () => true, children: path => TREE[path] ?? [],
  readable: () => true, directoryIdentity: () => undefined,
};
const AVE_HOME = "/users/example/.ave";
const FLOORS: readonly PolicyFloorRow[] = [
  policyFloorRow("/users/example/.ssh", "denied", "secrets", true),
  policyFloorRow(AVE_HOME, "denied", "read-boundary", true),
  policyFloorRow("/workspace/.git/hooks", "ro", "protected-name", true),
];
const host = (floors = FLOORS): SeatbeltHolderFloors => ({ fileDenies: { rules: [], own: [], locked: foldersAbove([], []) }, floors, allowWrite: ["/workspace"], lookups });
let counter = 0;
const labels = () => {
  counter += 1;
  return { holder: `dev.ave.holder.itest.btest.h${counter}`, boot: "dev.ave.holder.itest.btest.all", instance: "dev.ave.holder.itest.any" };
};
const input = (over: Partial<SeatbeltHolderLaunchInput> = {}): SeatbeltHolderLaunchInput => ({
  command: "/usr/local/bin/server", args: ["--stdio", "a b"], cwd: "/workspace", env: { PATH: "/usr/bin:/bin", LANG: "C" },
  readRoots: [`${AVE_HOME}/plugins/p1`], writeRoots: ["/workspace"], network: { proxyUrl: "http://127.0.0.1:4100" }, labels: labels(), ...over,
});
const LABEL_LINES = /\(deny mach-lookup \(global-name-prefix "dev\.ave\.holder\."\)\)\n\(allow mach-lookup [^\n]+\)\n$/u;

describe.runIf(process.platform === "darwin")("macOS holder launch gate cleanup", () => {
  const refusal = new Error("holder route revoked at the launch gate");
  const start = (launch = composeSeatbeltHolderLaunch(input({ network: "offline" }), host())) => {
    return startSeatbeltHolderNow(launch, {
      label: "offline",
      helper: { path: "/fixture/holder-sweep", identity: { sha256: "fixture", dev: 0n, ino: 0n, size: 0n, mtimeNs: 0n, ctimeNs: 0n } },
      launchers: measureSeatbeltHolderLaunchers(),
      admittedDigest: launch.digest,
      assertStillValid: () => { throw refusal; },
    });
  };

  beforeEach(() => {
    gate.spawn.mockImplementation(async (_command, _args, _spawnOptions, options: Parameters<typeof spawnGatedManagedProcess>[3]) => {
      options.onSpawn(new ChildProcess());
      options.assertStillValid();
    });
  });
  afterEach(() => {
    gate.census.mockReset();
    gate.spawn.mockReset();
    gate.confirmExit.mockReset();
  });

  it("takes a fresh exit census for each label before entering the spawn gate", async () => {
    gate.confirmExit.mockResolvedValue({});
    await expect(start()).rejects.toBe(refusal);
    await expect(start()).rejects.toBe(refusal);
    expect(gate.census).toHaveBeenCalledTimes(2);
    expect(gate.census.mock.calls[0]?.[0]).not.toBe(gate.census.mock.calls[1]?.[0]);
    for (const index of [0, 1]) {
      const label = gate.census.mock.calls[index]?.[0];
      expect(gate.spawn.mock.calls[index]?.[1][1]).toContain(label);
      expect(gate.census.mock.invocationCallOrder[index]).toBeLessThan(gate.spawn.mock.invocationCallOrder[index] as number);
    }
  });

  it("never recaptures the census for a reused label, even when the first census was empty", async () => {
    gate.confirmExit.mockResolvedValue({});
    const launch = composeSeatbeltHolderLaunch(input({ network: "offline" }), host());
    await expect(start(launch)).rejects.toBe(refusal);
    await expect(start(launch)).rejects.toBe(refusal);
    await expect(start({ ...launch, labels: { ...launch.labels } })).rejects.toBe(refusal);
    expect(gate.census).toHaveBeenCalledExactlyOnceWith(launch.labels.holder);
  });

  it("reports unverified cleanup when a post-spawn refusal has no stop receipt", async () => {
    gate.confirmExit.mockResolvedValue(undefined);
    const result = start();
    await expect(result).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(result).rejects.toHaveProperty("cause", refusal);
    expect(gate.confirmExit).toHaveBeenCalledExactlyOnceWith("holder launch gate refused");
  });

  it("reports unverified cleanup and preserves both errors when the stop observation rejects", async () => {
    const stopError = new Error("stop observation failed");
    gate.confirmExit.mockRejectedValue(stopError);
    const result = start();
    await expect(result).rejects.toBeInstanceOf(MxcProcessCleanupError);
    await expect(result).rejects.toHaveProperty("cause.errors", [refusal, stopError]);
  });

  it("preserves a post-spawn refusal when the stop is confirmed", async () => {
    gate.confirmExit.mockResolvedValue({ kind: "confirmed" });
    await expect(start()).rejects.toBe(refusal);
    expect(gate.confirmExit).toHaveBeenCalledExactlyOnceWith("holder launch gate refused");
  });

  it("preserves a pre-spawn refusal without observing a stop", async () => {
    gate.spawn.mockRejectedValue(refusal);
    await expect(start()).rejects.toBe(refusal);
    expect(gate.confirmExit).not.toHaveBeenCalled();
  });
});

describe("macOS holder launch", () => {
  it("is the shell's profile for the same rows plus the broad read, with the label last", () => {
    const launch = composeSeatbeltHolderLaunch(input(), host());
    const model = buildPolicyModel({ floors: FLOORS, userGrants: [], extensionManifests: [], launchGrants: [
      policyGrantRow("/workspace", "rw", "launch-grant", false), policyGrantRow(`${AVE_HOME}/plugins/p1`, "ro", "launch-grant", false),
      policyGrantRow("/", "ro", "launch-grant", true),
    ] });
    const grants = rankPosixContainerRows(splitSeatbeltPolicyRows(model).literalModel, "seatbelt", lookups);
    const shell = buildSeatbeltShellProfile({ model, grants, lookups, unixSocketRoots: [], proxyPort: 4100 });
    expect(launch.profile.startsWith(shell)).toBe(true);
    expect(launch.profile.slice(shell.length)).toMatch(LABEL_LINES);
    expect(launch.profile.slice(shell.length)).toContain(`(global-name "${launch.labels.holder}")`);
    expect(launch.argv).toEqual(["-p", launch.profile, HOLDER_SHELL, "-c", HOLDER_READY_SHIM, "ave-holder", "/usr/local/bin/server", "--stdio", "a b"]);
    expect(launch.proxyPort).toBe(4100);
  });

  it.each(["*", "?", "["])("keeps an admitted holder folder containing %s literal", marker => {
    const cwd = `/workspace/work${marker}`;
    const launch = composeSeatbeltHolderLaunch(input({ cwd, writeRoots: [cwd], readRoots: [] }), { ...host(), allowWrite: [cwd] });
    expect(launch.grants.readwrite).toEqual([cwd]);
    expect(launch.profile).toContain(`(subpath "${cwd}")`);
    expect(launch.profile).toContain(`^/workspace/work\\${marker}/`);
    const floors = [policyFloorRow("/workspace/[a-z].key", "denied", "user-deny", false)];
    expect(() => composeSeatbeltHolderLaunch(input({ cwd }), { ...host(floors), allowWrite: [cwd] }))
      .toThrow(expect.objectContaining({ code: "pattern-undecidable" }));
  });


  it.runIf(process.platform === "darwin" && process.env.AVE_REQUIRE_SANDBOX_CASES === "1")
    .each(["*", "?", "["])("enforces the literal %s grant in both launch profiles", marker => {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "profile-literal-")));
      try {
        const cwd = join(parent, `work${marker}`);
        const neighbor = join(parent, "workx");
        mkdirSync(cwd);
        mkdirSync(neighbor);
        const lookups = posixPolicyLookups(parent, true);
        const allowWrite = [parent, cwd];
        const holder = composeSeatbeltHolderLaunch(input({ cwd, readRoots: [], writeRoots: allowWrite, network: "offline" }),
          { fileDenies: { rules: [], own: [], locked: foldersAbove([], []) }, floors: [], lookups, allowWrite });
        const model = shellPolicyModel({ allowRead: [], allowWrite, denyRead: [], denyWrite: [], protectedFloor: [] }, [], true);
        const { request } = buildSeatbeltShellRequest({ model, lookups, cwd, commandLine: "true", env: {},
          timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000" });
        for (const profile of [holder.profile, request.seatbelt.profileOverride]) {
          const probe = [
            'echo good > "$1" || exit 11',
            'echo distinct > "$2" || exit 12',
            'if (echo blocked > "$3"); then exit 13; fi',
          ].join("\n");
          const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", probe,
            "probe", join(cwd, "ordinary"), join(neighbor, ".agents"), join(cwd, ".agents")],
          { encoding: "utf8", timeout: 15_000 });
          expect(native.status, native.stderr).toBe(0);
        }
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

  it("gives an offline holder no network rule and no proxy variable", () => {
    const launch = composeSeatbeltHolderLaunch(input({ network: "offline" }), host());
    expect(launch.profile).not.toContain("network-outbound (remote ip");
    expect(launch.proxyPort).toBeNull();
    expect(Object.keys(launch.env).filter(key => key.toLowerCase().includes("proxy"))).toEqual([]);
  });

  it("opens a package's own folders under the denied Ave home, the program for reading only, and nothing beside them", () => {
    const [program, data] = [`${AVE_HOME}/mcp/own`, `${AVE_HOME}/mcp-data/own`];
    const { grants, profile } = composeSeatbeltHolderLaunch(input({ readRoots: [program], writeRoots: [`${program}/sandbox`, data] }),
      { ...host(), allowWrite: [`${program}/sandbox`, data] });
    expect(grants.readwrite).toEqual(expect.arrayContaining([`${program}/sandbox`, data]));
    expect(grants.readwrite).toHaveLength(2);
    expect(grants.readonly).toContain(program);
    expect(grants.ungrantedDenies).toContain(AVE_HOME);
    for (const path of ["mcp", "mcp-data"]) expect(profile).not.toContain(`(subpath "${AVE_HOME}/${path}")`);
  });

  it("still denies the floors with no caller rows, and refuses a caller's read base in any spelling", () => {
    const launch = composeSeatbeltHolderLaunch(input({ readRoots: [], writeRoots: [] }), { ...host(), allowWrite: [] , lookups });
    expect(launch.grants.denied).toContain("/users/example/.ssh");
    expect(launch.profile).toMatch(/\(deny file-read\* [^\n]*"\/users\/example\/\.ave"/u);
    expect(launch.profile).not.toMatch(/\(allow file-read\* file-write\* \(subpath/u);
    const writer = composeSeatbeltHolderLaunch(input({ readRoots: [] }), host());
    expect(writer.profile).toMatch(/\(deny file-write\* [^\n]*"\/workspace\/\.git\/hooks"/u);
    for (const root of ["/", "//", "/./", "/tmp/.."]) {
      expect(() => composeSeatbeltHolderLaunch(input({ readRoots: [root] }), host())).toThrow(expect.objectContaining({ code: "read-base-supplied" }));
    }
  });

  it("makes a fresh label per start and refuses a row that would render a label rule", () => {
    const [first, second] = [composeSeatbeltHolderLaunch(input(), host()), composeSeatbeltHolderLaunch(input(), host())];
    expect(first.labels.holder).not.toBe(second.labels.holder);
    expect(first.profile.match(/dev\.ave\.holder\./gu)?.length).toBe(4);
    expect(() => composeSeatbeltHolderLaunch(input({ readRoots: ["/tmp/dev.ave.holder.x"] }), host())).toThrow(expect.objectContaining({ code: "profile-reserved-name" }));
    expect(() => composeSeatbeltHolderLaunch(input({ labels: { ...labels(), holder: "com.apple.x" } }), host())).toThrow("labels are malformed");
  });

  it("carries the lease URL in the six proxy variables and drops caller proxy keys", () => {
    const launch = composeSeatbeltHolderLaunch(input({ env: { PATH: "/bin", https_proxy: "http://evil:1", No_Proxy: "*", FTP_PROXY: "x", SHLVL: "0" } }), host());
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) expect(launch.env[key]).toBe("http://127.0.0.1:4100");
    expect(launch.env).not.toHaveProperty("No_Proxy");
    expect(launch.env).not.toHaveProperty("FTP_PROXY");
    expect(launch.env.SHLVL).toBe("1");
    expect(launch.env.PATH).toBe("/bin");
    expect(() => composeSeatbeltHolderLaunch(input({ network: { proxyUrl: "http://10.0.0.1:80" } }), host())).toThrow(expect.objectContaining({ code: "proxy-invalid" }));
  });

  it("refuses a startup variable or an exported function before anything is spawned", () => {
    const refused: Record<string, string>[] = [{ "BASH_FUNC_read%%": "() { :; }" }, { BASH_ENV: "/tmp/x" }, { ENV: "/tmp/x" }, { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" }];
    for (const env of refused) {
      expect(() => composeSeatbeltHolderLaunch(input({ env }), host())).toThrow(expect.objectContaining({ code: "launcher-environment-refused" }));
    }
  });

  it("names the whole launch record with one digest", () => {
    const launch = composeSeatbeltHolderLaunch(input(), host());
    expect(seatbeltHolderLaunchDigest(launch)).toBe(launch.digest);
    expect(seatbeltHolderLaunchDigest({ ...launch, env: { ...launch.env, LANG: "en" } })).not.toBe(launch.digest);
    expect(seatbeltHolderLaunchDigest({ ...launch, cwd: "/elsewhere" })).not.toBe(launch.digest);
  });

  it("refuses a working directory outside the grants and a relative executable", () => {
    expect(() => composeSeatbeltHolderLaunch(input({ cwd: "/users/example/.ssh" }), host())).toThrow(expect.objectContaining({ code: "cwd-ungranted" }));
    expect(() => composeSeatbeltHolderLaunch(input({ command: "server" }), host())).toThrow(expect.objectContaining({ code: "command-invalid" }));
  });

  it("lets no caller compose a launch with floors it supplied", () => {
    const source = readFileSync(new URL("../seatbelt-holder-launch.ts", import.meta.url), "utf8");
    expect(source.match(/composeSeatbeltHolderLaunch\(/gu)).toHaveLength(2);
    expect(source).toContain("composeSeatbeltHolderLaunch(input, await captureSeatbeltHolderFloors(input, denies, signal))");
  });
  it("refuses a start whose write root the write policy withheld, naming the root, instead of running without it", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sbh-withheld-")));
    try {
      writePolicy.narrowed = [{ root: join(root, "cache"), reason: "filesystem-access" }];
      await expect(captureSeatbeltHolderFloors({ cwd: root, writeRoots: [root, join(root, "cache")] }, { rules: [], own: [] }))
        .rejects.toMatchObject({ code: "write-root-withheld", message: expect.stringContaining(`${join(root, "cache")} (filesystem-access)`) });
      writePolicy.narrowed = [];
      await expect(captureSeatbeltHolderFloors({ cwd: root, writeRoots: [root] }, { rules: [], own: [] })).resolves.toMatchObject({ allowWrite: [root] });
    } finally {
      writePolicy.narrowed = [];
      rmSync(root, { recursive: true, force: true });
    }
  });
});
