// Derive the canonical, deduplicated union of the plugin data root and allowed directories without invoking OS isolation.
import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { baseAllowedDirectories } from "../base-allowed-directories.js";
import { containerShellAllowedDirectories, deriveSandboxWritePaths } from "../sandbox-write-jail.js";
import { canonicalizePathForMatch } from "../sensitive-paths.js";
import { PermissionTestResources } from "./test-resources.js";
import { resolvePluginWritableRoot } from "../../plugins/plugin-storage-layout.js";

const resources = new PermissionTestResources();

afterEach(async () => {
  await resources.cleanup();
});

describe("deriveSandboxWritePaths", () => {
  it("never makes the Ave home a write root, but keeps a project inside it", () => {
    const home = resources.makeTmpDir("ave-jail-home-");
    const workspace = join(home, "workspace");
    mkdirSync(workspace);
    vi.stubEnv("AVE_HOME", home);
    try {
      expect(deriveSandboxWritePaths({ allowedDirectories: [workspace, home] }))
        .toEqual([canonicalizePathForMatch(workspace)]);
    } finally { vi.unstubAllEnvs(); }
  });


  it("jails to the allowed directories when there is no owner plugin (builtin shell)", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const result = deriveSandboxWritePaths({ allowedDirectories: [cwd] });
    expect(result).toEqual([canonicalizePathForMatch(cwd)]);
  });

  it("includes the owner plugin sandbox root when the tool is plugin-owned", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const pluginRoot = resources.makeTmpDir("ave-jail-plugin-");
    const result = deriveSandboxWritePaths({
      ownerPluginSandboxRoot: pluginRoot,
      allowedDirectories: [cwd],
    });
    expect(result).toContain(canonicalizePathForMatch(pluginRoot));
    expect(result).toContain(canonicalizePathForMatch(cwd));
    expect(result).toHaveLength(2);
  });

  it("unions the owner plugin root with all in-scope allowed directories", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const extra = resources.makeTmpDir("ave-jail-extra-");
    const pluginRoot = resources.makeTmpDir("ave-jail-plugin-");
    const result = deriveSandboxWritePaths({
      ownerPluginSandboxRoot: pluginRoot,
      allowedDirectories: [cwd, extra],
    });
    expect(new Set(result)).toEqual(
      new Set([
        canonicalizePathForMatch(pluginRoot),
        canonicalizePathForMatch(cwd),
        canonicalizePathForMatch(extra),
      ]),
    );
  });

  it("de-duplicates paths that canonicalize to the same location", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    // Same dir passed twice (e.g. cwd also listed as an extra) collapses to one.
    const result = deriveSandboxWritePaths({ allowedDirectories: [cwd, cwd] });
    expect(result).toEqual([canonicalizePathForMatch(cwd)]);
  });

  it("does not treat the owner plugin root as writable when it is undefined", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const result = deriveSandboxWritePaths({
      ownerPluginSandboxRoot: undefined,
      allowedDirectories: [cwd],
    });
    expect(result).toEqual([canonicalizePathForMatch(cwd)]);
  });

  it("drops empty-string entries from both sources", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const result = deriveSandboxWritePaths({
      ownerPluginSandboxRoot: "",
      allowedDirectories: ["", cwd],
    });
    expect(result).toEqual([canonicalizePathForMatch(cwd)]);
  });

  it.skipIf(process.platform === "win32")("leaves out an allowed folder that was deleted, and takes it again once it is back", () => {
    const [cwd, allowed] = [resources.makeTmpDir("ave-jail-cwd-"), resources.makeTmpDir("ave-jail-deleted-")];
    const roots = () => deriveSandboxWritePaths({ allowedDirectories: [cwd, allowed] });
    const both = [cwd, allowed].map((path) => canonicalizePathForMatch(path));
    expect(roots()).toEqual(both);
    rmSync(allowed, { recursive: true });
    expect(roots()).toEqual(both.slice(0, 1));
    mkdirSync(allowed);
    expect(roots()).toEqual(both);
  });

  it("returns an empty set when no writable region is supplied", () => {
    expect(deriveSandboxWritePaths({ allowedDirectories: [] })).toEqual([]);
  });

  it("canonicalizes paths (the OS jail and the reviewer see identical strings)", () => {
    const base = resources.makeTmpDir("ave-jail-canon-");
    // A path with a redundant '.' segment must canonicalize to the same string the reviewer's sensitive-path layer produces.
    const dotted = join(base, ".", "");
    const result = deriveSandboxWritePaths({ allowedDirectories: [dotted] });
    expect(result).toEqual([canonicalizePathForMatch(dotted)]);
    expect(result[0]).toBe(canonicalizePathForMatch(base));
  });

  it("does not admit the owner plugin's installed bundle into the write jail", () => {
    // Producers derive the owner root via resolvePluginWritableRoot, so the jail covers `<pluginRoot>/data` only. `dist/` — the module the next load imports into the Electron main process — stays outside it.
    const cwd = resources.makeTmpDir("ave-jail-bundle-cwd-");
    const writableRoot = resolvePluginWritableRoot("ave-plugin-jail-fixture");
    const result = deriveSandboxWritePaths({
      ownerPluginSandboxRoot: writableRoot,
      allowedDirectories: [cwd],
    });
    const pluginRoot = join(writableRoot, "..");
    expect(result).not.toContain(canonicalizePathForMatch(pluginRoot));
    expect(result).not.toContain(canonicalizePathForMatch(join(pluginRoot, "dist")));
  });
});

describe("containerShellAllowedDirectories", () => {
  it.runIf(process.platform === "win32")("drops the host temp directory, however it is spelled, and keeps every other directory", () => {
    const cwd = resources.makeTmpDir("ave-jail-cwd-");
    const added = resources.makeTmpDir("ave-jail-added-");
    const temp = baseAllowedDirectories()[0] ?? "";
    expect(containerShellAllowedDirectories(cwd, [temp, temp.toUpperCase(), temp + sep, added])).toEqual([cwd, added]);
    // A working directory inside the temp directory stays: only the directory itself is the base entry.
    expect(containerShellAllowedDirectories(cwd, [])).toEqual([cwd]);
  });

  it("drops nothing on macOS and Linux", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(containerShellAllowedDirectories("/work", [...baseAllowedDirectories(), "/added"], platform))
        .toEqual(["/work", ...baseAllowedDirectories(), "/added"]);
    }
  });
});
