import { chmodSync, mkdirSync, mkdtempSync, promises as fs, realpathSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeCodexSchemas } from "../../__tests__/support/codex-protocol-schemas.js";
import { mapPrefixIntoFixture } from "../../__tests__/support/mapped-prefix.js";
import { nativeExecutableBytes, normalizeFixtureAncestorPermissions, writeNativeExecutable } from "../../__tests__/support/native-executable.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { CODEX_DISABLED_FEATURES } from "../codex-conversation-runtime.js";
import { createPrivateDirectories } from "../codex-executable-location.js";
import { CodexUserRuntimeLocator } from "../codex-user-runtime.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = (await import("../../__tests__/support/native-executable.js")).maskFixtureAncestorAcl(await importOriginal());
  return { ...original, execFile: vi.fn(original.execFile) };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(execFile).mockReset();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

type Platform = "darwin" | "linux";
type Layout = "cask package" | "cask program" | "npm";
const TRIPLE = {
  darwin: `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`,
  linux: `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl`,
};

async function install(prefix: string, platform: Platform, layout: Layout, cask = "codex") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-homebrew-")));
  roots.push(root);
  normalizeFixtureAncestorPermissions(root);
  const dirs = ["home", "home/runtime", "sqlite", "workspace", "temp"].map((name) => join(root, name));
  await createPrivateDirectories(dirs);
  const { translate } = mapPrefixIntoFixture(join(root, "mapped"), prefix);
  const launcher = `${prefix}/bin/codex`;
  const scope = `${prefix}/lib/node_modules/@openai`;
  const version = `${prefix}/Caskroom/${cask}/0.180.0`;
  const program = layout === "npm"
    ? `${scope}/codex/node_modules/@openai/codex-${platform}-${process.arch}/vendor/${TRIPLE[platform]}/bin/codex`
    : `${version}/${layout === "cask package" ? "bin/codex" : `codex-${TRIPLE[platform]}`}`;
  const linked = layout === "npm" ? `${scope}/codex/bin/codex.js` : program;
  writeNativeExecutable(translate(program), nativeExecutableBytes(platform));
  if (layout === "npm") {
    mkdirSync(dirname(translate(linked)), { recursive: true });
    writeFileSync(translate(linked), "#!/usr/bin/env node\n", { mode: 0o755 });
    writeFileSync(translate(`${scope}/codex/package.json`), JSON.stringify({ name: "@openai/codex" }), { mode: 0o644 });
  }
  mkdirSync(translate(`${prefix}/bin`), { recursive: true });
  symlinkSync(relative(`${prefix}/bin`, linked), translate(launcher));
  // Nothing below the prefix may depend on the umask of the test run.
  for (let path = dirname(translate(program)); path !== root; path = dirname(path)) chmodSync(path, 0o755);
  if (layout === "npm") chmodSync(dirname(translate(linked)), 0o755);
  const shared = [prefix, `${prefix}/bin`, ...(layout === "npm"
    ? [`${prefix}/lib`, `${prefix}/lib/node_modules`] : [`${prefix}/Caskroom`, dirname(version), version])];
  for (const path of shared) chmodSync(translate(path), 0o775);
  const run = vi.fn(async (_executable: string, args: readonly string[]) => {
    if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.180.0\n" };
    if (args[0] === "features") return { code: 0, stdout: CODEX_DISABLED_FEATURES.join("\n") };
    for (const [name, document] of Object.entries(completeCodexSchemas())) writeFileSync(join(String(args.at(-1)), name), JSON.stringify(document));
    return { code: 0, stdout: "" };
  });
  const locator = new CodexUserRuntimeLocator({
    runtimeHome: join(root, "home"), runtimeDirectory: join(root, "home", "runtime"), sqliteHome: join(root, "sqlite"),
    workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "temp"),
    env: { PATH: `${prefix}/bin` }, homeDir: join(root, "user"), platform, run,
  });
  return { locator, program, translate, run };
}

// Fixed POSIX prefixes do not exist on Windows.
describe.skipIf(process.platform === "win32")("a CLI installed below the package manager's prefix", () => {
  it.each([
    ["/opt/homebrew", "darwin"], ["/usr/local", "darwin"], ["/home/linuxbrew/.linuxbrew", "linux"],
  ] as const)("starts where its group-writable folders are the package manager's own: %s on %s", async (prefix, platform) => {
    for (const layout of ["cask package", "cask program", "npm"] as const) {
      const { locator, program } = await install(prefix, platform, layout);
      await expect(locator.resolve(), layout).resolves.toEqual({ executable: program, version: "0.180.0" });
      vi.restoreAllMocks();
      vi.mocked(execFile).mockReset();
    }
  });

  it.each([
    ["a world-writable folder", "cask package", "/opt/homebrew/bin", 0o777],
    ["a world-writable package folder", "npm", "/opt/homebrew/lib/node_modules", 0o777],
    ["a folder above the prefix", "cask package", "/opt", 0o775],
    ["a folder inside the cask's package", "cask package", "/opt/homebrew/Caskroom/codex/0.180.0/bin", 0o775],
    ["a folder inside the npm package", "npm", "/opt/homebrew/lib/node_modules/@openai/codex", 0o775],
  ] as const)("refuses %s that others can write to", async (_what, layout, path, mode) => {
    const { locator, translate, run } = await install("/opt/homebrew", "darwin", layout);
    chmodSync(translate(path), mode);
    await expect(locator.resolve()).rejects.toMatchObject({ code: "codex-runtime-unsafe-location" });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a program the group can write to", async () => {
    const { locator, program, translate, run } = await install("/opt/homebrew", "darwin", "cask package");
    chmodSync(translate(program), 0o775);
    await expect(locator.resolve()).rejects.toMatchObject({ code: "codex-runtime-unsafe-location" });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a prefix another account owns", async () => {
    const { locator, run } = await install("/opt/homebrew", "darwin", "cask package");
    const lstat = vi.mocked(fs.lstat).getMockImplementation() as typeof fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await lstat(...args) as Stats;
      return String(args[0]) === "/opt/homebrew/bin"
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: (process.getuid?.() ?? 0) + 1 }) : stat;
    }) as typeof fs.lstat);
    await expect(locator.resolve()).rejects.toMatchObject({ code: "codex-runtime-unsafe-location" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["another package of the prefix", "/opt/homebrew", "darwin", "other"],
    ["a prefix the package manager does not use by default", "/opt/tools", "darwin", "codex"],
    ["the macOS prefix on Linux", "/opt/homebrew", "linux", "codex"],
  ] as const)("keeps %s under the usual rule", async (_what, prefix, platform, cask) => {
    const { locator, run } = await install(prefix, platform, "cask package", cask);
    await expect(locator.resolve()).rejects.toMatchObject({ code: "codex-runtime-unsafe-location" });
    expect(run).not.toHaveBeenCalled();
  });
});
