// windows-permission
// The rules of a Windows shell container are built in one synchronous run that looks every path up once. The same
// folders are judged here with live lookups and with shared ones: the rules have to be the same.
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const probe = vi.hoisted(() => ({
  writes: ["appendFileSync", "chmodSync", "copyFileSync", "linkSync", "mkdirSync", "mkdtempSync", "renameSync", "rmSync", "rmdirSync", "symlinkSync", "truncateSync",
    "unlinkSync", "utimesSync", "writeFileSync", "writeSync"] as const,
  shared: true, resolved: [] as string[], changed: [] as string[],
  beforeOpen: undefined as ((path: string) => void) | undefined,
}));

vi.mock("../../shared/local-path-io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/local-path-io.js")>();
  return { ...actual, withLookupsSharedOnce: <T>(fn: () => T): T => probe.shared ? actual.withLookupsSharedOnce(fn) : actual.withLocalityDecision(fn) };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writes = Object.fromEntries(probe.writes.map(name => [name, (...args: unknown[]): unknown => {
    probe.changed.push(`${name} ${String(args[0])}`);
    return (actual[name] as (...args: unknown[]) => unknown)(...args);
  }]));
  const native = (...args: Parameters<typeof actual.realpathSync.native>) => {
    probe.resolved.push(String(args[0]));
    return actual.realpathSync.native(...args);
  };
  const openSync = (...args: Parameters<typeof actual.openSync>) => {
    probe.beforeOpen?.(String(args[0]));
    return actual.openSync(...args);
  };
  const realpath = (...args: Parameters<typeof actual.realpathSync>) => actual.realpathSync(...args);
  const mocked = { ...actual, ...writes, openSync, realpathSync: Object.assign(realpath, { native }) };
  return { ...mocked, default: mocked };
});

import { admitLocalPath, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import type { getBuiltinShellReadPolicy } from "../../permissions/os-sandbox.js";
import { _powerShellMxcFilesystemForTest } from "../shell-tools.js";

withSourceHostResources();

describe.runIf(process.platform === "win32")("the rules of one Windows shell container", () => {
  let base: string;
  let project: string;
  const at = (...names: string[]) => join(project, ...names);
  const read = { allowRead: [], denyRead: [], floorPierces: [] } as unknown as ReturnType<typeof getBuiltinShellReadPolicy>;
  const rules = () => _powerShellMxcFilesystemForTest([project], read, [], project);

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-rule-lookups-")));
    project = join(base, "project");
    for (const folder of [".vscode", ".husky", "one", "two", ".git/hooks", ".git/objects", ".git/refs"]) mkdirSync(at(folder), { recursive: true });
    writeFileSync(at(".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(at(".git", "config"), "[core]\n\trepositoryformatversion = 0\n\thooksPath = linked\n");
    symlinkSync(at("one"), at("linked"), "junction");
  });
  afterEach(async () => {
    probe.shared = true;
    probe.beforeOpen = undefined;
    await cleanupTmpDir(base);
  });

  it("are the ones that live lookups give", () => {
    probe.shared = false;
    const live = rules();
    probe.shared = true;
    expect(live.filesystem.denyWrite).toContain(at("one"));
    expect(rules()).toEqual(live);
  });

  it("resolve each path once and write nothing", () => {
    probe.resolved = [];
    probe.changed = [];
    rules();
    expect(probe.resolved.length).toBeGreaterThan(0);
    expect(probe.resolved).toHaveLength(new Set(probe.resolved).size);
    expect(probe.changed).toEqual([]);
  });

  it("follow a link that changed since the last ones, also in one decision", () => {
    withLocalityDecision(() => {
      expect(rules().filesystem.denyWrite).toContain(at("one"));
      unlinkSync(at("linked"));
      symlinkSync(at("two"), at("linked"), "junction");
      const next = rules().filesystem.denyWrite;
      expect(next).toContain(at("two"));
      expect(next).not.toContain(at("one"));
      // The checks that follow look for themselves.
      const there = () => localFs.lstat(admitLocalPath(at(".husky"))) !== undefined;
      expect(there()).toBe(true);
      rmSync(at(".husky"), { recursive: true });
      expect(there()).toBe(false);
    });
  });

  it("are not built from a file that was replaced while it was opened", () => {
    const config = at(".git", "config");
    probe.beforeOpen = (path) => {
      if (!path.toLowerCase().endsWith("\\config") || !path.startsWith(base)) return;
      probe.beforeOpen = undefined;
      writeFileSync(`${config}.new`, "[core]\n\thooksPath = two\n");
      unlinkSync(config);
      renameSync(`${config}.new`, config);
    };
    expect(rules).toThrow("Sandbox Git metadata changed during discovery");
  });
});
