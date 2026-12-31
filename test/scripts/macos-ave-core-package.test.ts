import { createHash } from "node:crypto";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMacosAveCoreLauncher, packageMacosAveCore, packagedMacosAveCore,
} from "../../scripts/lib/macos-ave-core-package.mjs";
import {
  prepareMacosAveCoreBundle, stageMacosAveCoreBundle, verifyMacosAveCoreBundle,
} from "../../scripts/lib/macos-ave-core-bundle.mjs";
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

function mockCargo() {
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
}

function bundleContext() {
  const platform = { nodeName: "darwin" };
  const finish = vi.fn<(task: () => Promise<void>) => void>();
  return {
    appOutDir: root, electronPlatformName: "darwin", arch: 3, targets: [],
    packager: {
      appInfo: { productFilename: "Ave" },
      platform,
      info: { options: { publish: "never", targets: new Map([[platform, new Map([[3, ["dir"]]])]]) } },
      platformSpecificBuildOptions: {},
      addBuildFinalizeTask: finish,
    },
  };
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
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("pins a fresh locked offline release and refuses overwriting an existing executable", () => {
    rmSync(dirname(dirname(executable)), { recursive: true });
    mockCargo();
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
    signing(team.replace("runtime", "none"), team);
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

  describe("internal macOS package", () => {
    beforeEach(() => {
      rmSync(dirname(dirname(executable)), { recursive: true });
      vi.stubEnv("AVE_BUILD_MACOS_CORE", "1");
      for (const name of ["GITHUB_REF_TYPE", "GITHUB_REF", "AVE_RELEASE_REHEARSAL", "CSC_IDENTITY_AUTO_DISCOVERY"]) {
        vi.stubEnv(name, undefined);
      }
    });

    function staged() {
      const context = bundleContext();
      prepareMacosAveCoreBundle(context);
      mockCargo();
      expect(stageMacosAveCoreBundle(context)).toBe(true);
      signing(team, team);
      return { context, finish: context.packager.addBuildFinalizeTask.mock.calls[0][0], pin: join(dirname(executable), "image.sha256") };
    }

    it.each([undefined, "0"])("leaves ordinary unsigned packages unchanged and refuses residue when the flag is %s", flag => {
      const context = bundleContext();
      vi.stubEnv("AVE_BUILD_MACOS_CORE", flag);
      vi.stubEnv("GITHUB_REF_TYPE", "tag");
      vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false");
      prepareMacosAveCoreBundle(context);
      expect(stageMacosAveCoreBundle(context)).toBe(false);
      expect(verifyMacosAveCoreBundle(context)).toBeUndefined();
      expect(context.packager.addBuildFinalizeTask).not.toHaveBeenCalled();
      expect(io.spawnSync).not.toHaveBeenCalled();
      mkdirSync(dirname(executable), { recursive: true });
      expect(() => stageMacosAveCoreBundle(context)).toThrow("Unexpected macOS core");
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("Unexpected macOS core");
    });

    it("rejects tag builds in the real entry hook before preparing native dependencies", async () => {
      const beforePack = createRequire(import.meta.url)("../../scripts/electron-before-pack.cjs");
      vi.stubEnv("GITHUB_REF", "refs/tags/v1.2.3");
      await expect(beforePack(bundleContext())).rejects.toThrow("non-release");
      vi.stubEnv("GITHUB_REF", undefined);
      vi.stubEnv("GITHUB_REF_TYPE", "tag");
      await expect(beforePack(bundleContext())).rejects.toThrow("non-release");
    });

    it("refuses unsupported targets, publishing, rehearsal, unsigned and development profiles", () => {
      const context = bundleContext();
      expect(() => prepareMacosAveCoreBundle({ ...context, arch: 1 })).toThrow("arm64");
      expect(() => prepareMacosAveCoreBundle({ ...context, electronPlatformName: "linux" })).toThrow("arm64");
      context.packager.info.options.publish = "always";
      expect(() => prepareMacosAveCoreBundle(context)).toThrow("publish");
      context.packager.info.options.publish = "never";
      for (const options of [{ identity: null }, { identity: "-" }, { type: "development" }, { hardenedRuntime: false }]) {
        context.packager.platformSpecificBuildOptions = options;
        expect(() => prepareMacosAveCoreBundle(context)).toThrow("Developer ID");
      }
      vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false");
      expect(() => prepareMacosAveCoreBundle(bundleContext())).toThrow("Developer ID");
      vi.stubEnv("AVE_RELEASE_REHEARSAL", "1");
      expect(() => prepareMacosAveCoreBundle(bundleContext())).toThrow("non-release");
      vi.stubEnv("AVE_BUILD_MACOS_CORE", "true");
      expect(() => prepareMacosAveCoreBundle(context)).toThrow("Invalid");
      expect(io.spawnSync).not.toHaveBeenCalled();
    });

    it("accepts the actual arm64 directory target without an installer object", () => {
      const load = createRequire(import.meta.url);
      const { normalizeOptions } = load("electron-builder/out/builder");
      const { MacPackager } = load("app-builder-lib/out/macPackager");
      const { Platform } = load("app-builder-lib");
      const options = normalizeOptions({ mac: [], arm64: true, dir: true, publish: "never" });
      const context = bundleContext();
      context.packager.platform = Platform.MAC;
      context.packager.info.options = options;
      const map = vi.fn();
      MacPackager.prototype.createTargets(options.targets.get(Platform.MAC).get(context.arch), map);
      expect(map).not.toHaveBeenCalled();
      prepareMacosAveCoreBundle(context);
      expect(context.packager.addBuildFinalizeTask).toHaveBeenCalledOnce();
    });

    it("prevents installer generation and automatic submission before verification", () => {
      const context = bundleContext();
      expect(() => prepareMacosAveCoreBundle({ ...context, targets: [{ name: "zip" }] })).toThrow("--dir");
      const requested = context.packager.info.options.targets.get(context.packager.platform);
      requested?.set(3, ["dir", "zip"]);
      expect(() => prepareMacosAveCoreBundle(context)).toThrow("--dir");
      requested?.set(3, ["dir"]);
      context.packager.platformSpecificBuildOptions = { notarize: true };
      expect(() => prepareMacosAveCoreBundle(context)).toThrow("notarized");
      context.packager.platformSpecificBuildOptions = {};
      prepareMacosAveCoreBundle(context);
      expect(context.packager.platformSpecificBuildOptions).toMatchObject({ notarize: false });
      context.packager.platformSpecificBuildOptions = {};
      expect(() => stageMacosAveCoreBundle(context)).toThrow("notarization");
    });

    it("binds selection and the bundle path to the same packager and refuses an omitted signing hook", async () => {
      const context = bundleContext();
      expect(() => stageMacosAveCoreBundle(context)).toThrow("selection");
      prepareMacosAveCoreBundle(context);
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("fresh");
      expect(() => stageMacosAveCoreBundle({ ...context, appOutDir: join(root, "another") })).toThrow("path");
      vi.stubEnv("AVE_BUILD_MACOS_CORE", "0");
      expect(() => stageMacosAveCoreBundle(context)).toThrow("selection");
      await expect(context.packager.addBuildFinalizeTask.mock.calls[0][0]()).rejects.toThrow("not verified");
    });

    it("refuses output aliases, writable package roots and stale architecture directories", () => {
      const alias = join(root, "alias");
      symlinkSync(root, alias);
      expect(() => prepareMacosAveCoreBundle({ ...bundleContext(), appOutDir: alias })).toThrow("Unsafe");
      const context = bundleContext();
      prepareMacosAveCoreBundle(context);
      chmodSync(root, 0o775);
      expect(() => stageMacosAveCoreBundle(context)).toThrow("Unsafe");
      chmodSync(root, 0o700);
      mkdirSync(join(dirname(dirname(executable)), "x64"), { recursive: true });
      expect(() => stageMacosAveCoreBundle(context)).toThrow("empty");
      expect(io.spawnSync).not.toHaveBeenCalled();
    });

    it("refuses a writable output directory after staging even when the image still matches", () => {
      const { context } = staged();
      chmodSync(root, 0o777);
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("Unsafe");
      chmodSync(root, 0o700);
    });

    it("accepts the recorded image after a signature change and never starts it", async () => {
      const { context, finish, pin } = staged();
      expect(readFileSync(pin, "utf8")).toBe(`${imageSha256}\n`);
      writeFileSync(executable, machoFixture({ signature: Buffer.alloc(200) }));
      expect(verifyMacosAveCoreBundle(context)).toEqual({ signing: "developer-id", team: "ABCD123456" });
      await expect(finish()).resolves.toBeUndefined();
      expect(io.spawn).not.toHaveBeenCalled();
    });

    it("rejects a rewritten pin and refuses a replacement even if its pin is rewritten too", async () => {
      const { context, finish, pin } = staged();
      const replacement = machoFixture({ code: Buffer.from("changed") });
      writeFileSync(pin, `${machoImageDigest(replacement)}\n`);
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("digest");
      writeFileSync(executable, replacement);
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("before-pack");
      await expect(finish()).rejects.toThrow("not verified");
    });

    it("rejects an ad hoc release, a broken app seal and a foreign signer", async () => {
      const { context, finish } = staged();
      signing();
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("Ad hoc");
      signing(team, team, appBundle);
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("signing verification failed");
      signing(team, team.replace("ABCD", "EFGH"));
      expect(() => verifyMacosAveCoreBundle(context)).toThrow("team");
      await expect(finish()).rejects.toThrow("not verified");
    });
  });
});
