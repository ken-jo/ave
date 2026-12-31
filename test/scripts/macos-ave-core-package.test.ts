import { createHash } from "node:crypto";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMacosAveCoreLauncher, packageMacosAveCore, packagedMacosAveCore,
} from "../../scripts/lib/macos-ave-core-package.mjs";
import { machoImageDigest } from "../../scripts/lib/macho-image-digest.mjs";
import { machoFixture } from "./fixtures/macho-fixture.js";

const io = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", () => io);

const bytes = machoFixture();
const imageSha256 = machoImageDigest(bytes);
let root: string;
let appBundle: string;
let executable: string;
const adhoc = "Signature=adhoc\nTeamIdentifier=not set\n";
const team = "CodeDirectory v=20500 size=1 flags=0x10000(runtime)\nTeamIdentifier=ABCD123456\n";

function signing(app = adhoc, core = adhoc, fail?: string) {
  io.spawnSync.mockImplementation((file: string, args: string[]) => {
    expect(file).toBe("/usr/bin/codesign");
    const target = args.at(-1);
    return { status: args[0] === "--verify" && target === fail ? 1 : 0,
      stdout: "", stderr: args[0] === "-d" ? (target === appBundle ? app : core) : "" };
  });
}

function trial() {
  return createMacosAveCoreLauncher({ appBundle, imageSha256, allowAdHoc: true });
}

it("only resolves the supported architecture and an absolute bundle", () => {
  expect(() => packagedMacosAveCore("Ave.app", "arm64")).toThrow("absolute");
  expect(() => packagedMacosAveCore(join(tmpdir(), "Ave.app"), "x64")).toThrow("architecture");
  expect(() => packagedMacosAveCore(tmpdir(), "arm64")).toThrow("bundle");
});

// The bundle rejects writable directories, links and non-executable images using POSIX mode bits.
describe.skipIf(process.platform === "win32")("macOS core trial", () => {
  beforeEach(() => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" }, arch: { value: "arm64" } }));
    root = mkdtempSync(join(realpathSync(tmpdir()), "ave-core-package-test-"));
    appBundle = join(root, "Ave.app");
    executable = packagedMacosAveCore(appBundle);
    mkdirSync(dirname(executable), { recursive: true, mode: 0o755 });
    writeFileSync(executable, bytes, { mode: 0o755 });
    signing();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("pins a fresh locked offline release and refuses overwriting an existing executable", () => {
    rmSync(dirname(dirname(executable)), { recursive: true });
    io.spawnSync.mockImplementation((file: string, args: string[], options: { cwd: string }) => {
      expect(file).toMatch(/\/bin\/cargo$/u);
      const target = "aarch64-apple-darwin";
      expect(args.slice(0, 6)).toEqual(["build", "--locked", "--offline", "--release", "--target", target]);
      expect(args.slice(-2)).toEqual(["--bin", "ave-core"]);
      const folder = join(options.cwd, target, "release");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "ave-core"), bytes);
      return { status: 0 };
    });
    expect(packageMacosAveCore({ appBundle })).toEqual({
      executable, imageSha256, binarySha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(readFileSync(executable)).toEqual(bytes);
    expect(() => packageMacosAveCore({ appBundle })).toThrow(/EEXIST/u);
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it("refuses a failed build and a substituted architecture", () => {
    io.spawnSync.mockReturnValue({ status: 1 });
    expect(() => packageMacosAveCore({ appBundle })).toThrow("build failed");
    const wrong = Buffer.from(bytes);
    wrong.writeUInt32LE(0x01000007, 4);
    writeFileSync(executable, wrong);
    expect(() => trial().launch(executable, ["--stdio"], {})).toThrow("arm64");
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it("requires explicit ad hoc opt-in, matching signatures, and valid app and core seals", () => {
    expect(() => createMacosAveCoreLauncher({ appBundle, imageSha256 }).verify()).toThrow("Ad hoc");
    expect(trial().verify()).toEqual({ signing: "ad-hoc" });
    signing(adhoc, team);
    expect(() => trial().verify()).toThrow("Ad hoc");
    for (const target of [appBundle, executable]) {
      signing(adhoc, adhoc, target);
      expect(() => trial().launch(executable, ["--stdio"], {})).toThrow();
    }
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it("checks the app team, hardened runtime and certificate requirements on a signed build", () => {
    const launcher = createMacosAveCoreLauncher({ appBundle, imageSha256 });
    signing(team, team.replace("ABCD", "EFGH"));
    expect(() => launcher.verify()).toThrow("team");
    signing(team, team.replace("runtime", "none"));
    expect(() => launcher.verify()).toThrow("hardened");
    signing(team, team);
    expect(launcher.verify()).toEqual({ signing: "developer-id", team: "ABCD123456" });
    const required = io.spawnSync.mock.calls.map(([, args]) => args as string[]).filter(args => args.includes("-R"));
    expect(required.map(args => args.at(-1))).toEqual([appBundle, executable]);
    for (const args of required) expect(args[3]).toMatch(/anchor apple generic.*1\.2\.840\.113635\.100\.6\.1\.13.*ABCD123456/u);
  });

  it("rejects a different path, an invalid invocation and a changed image on the next epoch", () => {
    const launcher = trial();
    expect(() => launcher.launch(join(root, "ave-core"), ["--stdio"], {})).toThrow("launch");
    expect(() => launcher.launch(executable, ["--serve"], {})).toThrow("launch");
    writeFileSync(executable, machoFixture({ signature: Buffer.alloc(200) }));
    launcher.launch(executable, ["--stdio"], { shell: true, env: { OTHER: "ignored" } });
    expect(io.spawn).toHaveBeenCalledWith(executable, ["--stdio"], expect.objectContaining({ shell: false, env: {} }));
    writeFileSync(executable, machoFixture({ code: Buffer.from("different") }));
    expect(() => launcher.launch(executable, ["--stdio"], {})).toThrow("before-pack");
    expect(io.spawn).toHaveBeenCalledTimes(1);
  });

  it("refuses link substitution, unsafe modes and a redirected parent", () => {
    const launcher = trial();
    for (const mode of [0o644, 0o775, 0o757]) {
      chmodSync(executable, mode);
      expect(() => launcher.verify()).toThrow("Unsafe");
    }
    chmodSync(executable, 0o755);
    const copy = join(root, "copy");
    linkSync(executable, copy);
    expect(() => launcher.verify()).toThrow("Unsafe");
    rmSync(executable);
    symlinkSync(copy, executable);
    expect(() => launcher.verify()).toThrow("Unsafe");
    const parent = dirname(executable);
    renameSync(parent, join(root, "moved"));
    symlinkSync(join(root, "moved"), parent);
    expect(() => launcher.verify()).toThrow("directory");
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it("refuses replacement during signature checks even when bytes match", () => {
    io.spawnSync.mockImplementationOnce(() => {
      renameSync(executable, join(root, "old"));
      writeFileSync(executable, bytes, { mode: 0o755 });
      return { status: 0 };
    });
    expect(() => trial().launch(executable, ["--stdio"], {})).toThrow("changed during verification");
    expect(io.spawn).not.toHaveBeenCalled();
  });
});
