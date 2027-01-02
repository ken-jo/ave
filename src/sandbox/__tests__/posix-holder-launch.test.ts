// A macOS holder command that is a `#!` script: the interpreter the kernel would run is resolved by the holder's own
// executable rule, so `#!/usr/bin/env node` cannot pick up a program from an unchecked PATH entry at run time.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MxcExecutableNotAdmissibleError, prepareMxcHolderStart, resolvePosixHolderLaunch, spawnMxcBundledHolder } from "../wrap-bundled-command.js";
import { isHostProgramNotFound } from "../../shared/host-program-path.js";
import { aveHome } from "../../shared/ave-home.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { getLocale, setLocale } from "../../i18n/index.js";

vi.mock("../../permissions/sandbox-capability.js", async (actual) => ({
  ...await actual<typeof import("../../permissions/sandbox-capability.js")>(),
  getExtensionBackendPlan: () => ({ selectedBackend: "mxc", readiness: "ready" }),
  isPluginWorkerConfinementRequestedAtBoot: () => true,
}));

let root: string;
let bin: string;

function program(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

describe.runIf(process.platform === "darwin" || process.platform === "linux")("POSIX holder executable admission", () => {
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "phl-")));
    bin = join(root, "bin");
    program(bin, "fake-node", "\x7fELF-not-a-script");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("tells a program that is not there from one it may not run", () => {
    const failure = (command: string): unknown => {
      try { return resolvePosixHolderLaunch(command, { PATH: bin }); } catch (error) { return error; }
    };
    expect(failure("not-installed")).toBeInstanceOf(MxcExecutableNotAdmissibleError);
    expect(isHostProgramNotFound(failure("not-installed"))).toBe(true);
    program(bin, "odd-interpreter", "#!/usr/bin/env -S fake-node\n");
    expect(failure("odd-interpreter")).toBeInstanceOf(MxcExecutableNotAdmissibleError);
    expect(isHostProgramNotFound(failure("odd-interpreter"))).toBe(false);
  });

  it.each([
    ["darwin", "en", "[Oo]pen a narrower project folder"],
    ["darwin", "ko", "더 좁은 프로젝트 폴더"],
    ["linux", "en", "[Oo]pen a narrower project folder"],
    ["linux", "ko", "더 좁은 프로젝트 폴더"],
  ] as const)(
    "uses the %s workspace refusal copy in %s",
    (platform, locale, guidance) => {
      const previousPlatform = process.platform;
      const previous = getLocale();
      try {
        setProcessPlatform(platform);
        setLocale(locale);
        expect(() => prepareMxcHolderStart({
          label: "workspace executable", executable: join(bin, "fake-node"), baseEnv: {}, allowWrite: [bin],
        })).toThrow(expect.objectContaining({
          code: "executable-not-admissible",
          message: expect.stringMatching(new RegExp(`^(?!.*%APPDATA%).*${guidance}`, "u")),
        }));
      } finally {
        setLocale(previous);
        setProcessPlatform(previousPlatform);
      }
    },
  );

  it("runs a binary as itself, with no prefix", () => {
    const launch = resolvePosixHolderLaunch(join(bin, "fake-node"), { PATH: bin });
    expect(launch).toEqual({ command: join(bin, "fake-node"), prefix: [], files: [join(bin, "fake-node")] });
  });

  it("ignores only the masked home read when checking grants against the dependency store", async () => {
    const home = aveHome();
    const runtime = join(home, "runtime");
    const store = join(runtime, "plugin-deps");
    // A writable executable stops admission after the store check, before native staging.
    const input = {
      label: "reader", command: join(bin, "fake-node"), args: [], baseEnv: {}, holderEnv: {},
      allowRead: [home], allowWrite: [bin], ownedReadRoots: [],
      egressOwner: { kind: "worker", role: "mcp-server", pluginId: undefined, instanceId: "reader" },
    } as const;
    await expect(spawnMxcBundledHolder(input)).rejects.toBeInstanceOf(MxcExecutableNotAdmissibleError);
    for (const grants of [
      { allowRead: [home, runtime] }, { allowRead: [store] }, { allowRead: [join(store, "sample")] },
      { allowWrite: [home] }, { floorPierces: [home] },
    ]) {
      await expect(spawnMxcBundledHolder({ ...input, ...grants })).rejects.toThrow(/sealed dependency/);
    }
  });

  it("resolves an env interpreter on the holder's PATH and execs it with the script as its argument", () => {
    const script = program(join(root, "pkg"), "server.js", "#!/usr/bin/env fake-node\nconsole.log(1)\n");
    const launch = resolvePosixHolderLaunch(script, { PATH: bin });
    expect(launch.command).toBe(join(bin, "fake-node"));
    expect(launch.prefix).toEqual([script]);
    // Both files take the executable rule: a script inside a writable root is refused as well as its interpreter.
    expect(launch.files).toEqual([script, join(bin, "fake-node")]);
  });

  it("keeps an absolute interpreter's arguments in front of the script", () => {
    const script = program(join(root, "pkg"), "tool.sh", "#!/bin/sh -e\necho hi\n");
    expect(resolvePosixHolderLaunch(script, { PATH: bin })).toMatchObject({ command: realpathSync.native("/bin/sh"), prefix: ["-e", script] });
  });

  it("refuses an env interpreter the holder's PATH does not resolve, or one on a relative PATH entry", () => {
    const script = program(join(root, "pkg"), "absent.js", "#!/usr/bin/env no-such-runtime\n");
    expect(() => resolvePosixHolderLaunch(script, { PATH: bin })).toThrow(MxcExecutableNotAdmissibleError);
    const found = program(join(root, "pkg"), "rel.js", "#!/usr/bin/env fake-node\n");
    expect(() => resolvePosixHolderLaunch(found, { PATH: `relative/bin:${bin}` })).toThrow(MxcExecutableNotAdmissibleError);
  });

  it.each([
    ["env with an option", "#!/usr/bin/env -S fake-node --flag"],
    ["env with an assignment", "#!/usr/bin/env FOO=1 fake-node"],
    ["env with a path", "#!/usr/bin/env ./fake-node"],
    ["a relative interpreter", "#!fake-node"],
  ])("refuses %s by name", (_case, line) => {
    const script = program(join(root, "pkg"), `case-${Math.random().toString(16).slice(2)}.js`, `${line}\n`);
    expect(() => resolvePosixHolderLaunch(script, { PATH: bin })).toThrow(expect.objectContaining({ code: "executable-not-admissible", message: expect.stringContaining(line) }));
  });

  it.each([
    ["a doubled slash", "#!//usr/bin/env fake-node"],
    ["a dot-dot spelling", "#!/usr/bin/../bin/env fake-node"],
  ])("takes the env rule for env spelled with %s, so the runtime is resolved here", (_case, line) => {
    const script = program(join(root, "pkg"), `spell-${Math.random().toString(16).slice(2)}.js`, `${line}\n`);
    expect(resolvePosixHolderLaunch(script, { PATH: bin })).toEqual({ command: join(bin, "fake-node"), prefix: [script], files: [script, join(bin, "fake-node")] });
  });

  it("refuses env spelled another way with an option, as it refuses /usr/bin/env -S", () => {
    const script = program(join(root, "pkg"), "spell-s.js", "#!/usr/bin/../bin/env -S fake-node -x\n");
    expect(() => resolvePosixHolderLaunch(script, { PATH: bin })).toThrow(MxcExecutableNotAdmissibleError);
  });

  it("reads a one-line script with no trailing newline as the kernel does", () => {
    const script = program(join(root, "pkg"), "oneline.sh", "#!/bin/sh");
    expect(resolvePosixHolderLaunch(script, { PATH: bin })).toMatchObject({ command: realpathSync.native("/bin/sh"), prefix: [script] });
  });

  it("refuses an executable it cannot read with the admission error, not a raw EACCES", () => {
    const script = program(join(root, "pkg"), "unreadable.sh", "#!/bin/sh\necho hi\n");
    chmodSync(script, 0o111);
    try {
      expect(() => resolvePosixHolderLaunch(script, { PATH: bin })).toThrow(expect.objectContaining({ code: "executable-not-admissible" }));
    } finally { chmodSync(script, 0o755); }
  });

  it("refuses an interpreter that is itself a script", () => {
    const wrapper = program(join(root, "wrap"), "runtime", "#!/bin/sh\nexec /bin/cat\n");
    const script = program(join(root, "pkg"), "nested.js", `#!${wrapper}\n`);
    expect(() => resolvePosixHolderLaunch(script, { PATH: bin })).toThrow(expect.objectContaining({ code: "executable-not-admissible", message: expect.stringContaining(`#!${wrapper}`) }));
  });
});
