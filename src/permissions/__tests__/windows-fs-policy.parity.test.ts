import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as vendor from "@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js";
import * as ave from "../windows-fs-policy.js";
import type { WindowsAdmission } from "../sandbox-config-types.js";
import { normalizeCaseForComparison } from "../sandbox-path-spelling.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";

function outcome(call: () => unknown) {
  try {
    return { value: call() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const { name, message } = error;
    return { error: { name, code: "code" in error ? error.code : undefined, message } };
  }
}

function expectParity(owned: () => unknown, upstream: () => unknown) {
  const actual = outcome(owned);
  expect(actual).toEqual(outcome(upstream));
  return actual;
}

const DISK_PATH = "C:\\policy\\file";
const UNC_PATH = "\\\\policy.invalid\\share\\File";
const UNADMITTED_ERROR = {
  name: "WindowsSandboxError",
  code: "unadmitted_fs_entry",
  message: "Windows filesystem policy contains an unadmitted entry",
};
const BUDGET_ERROR = {
  name: "WindowsSandboxError",
  code: "acl_policy_too_large",
  message: "Windows ACL policy exceeds 256 KiB or 1,024 deny rows",
};

describe("Windows filesystem policy parity", () => {
  it.each([
    ["local path", DISK_PATH, "file", true],
    ["drive root", "c:\\", "dir", true],
    ["trailing separator", `${DISK_PATH}\\`, "missing", true],
    ["brackets", "C:\\[project]\\file", "file", true],
    ["forward slash", "C:/policy/file", "file", false],
    ["mixed slashes", "C:\\policy/file", "file", false],
    ["drive-relative", "C:policy", "file", false],
    ["root-relative", "\\policy", "file", false],
    ["extended prefix", `\\\\?\\${DISK_PATH}`, "file", false],
    ["UNC", UNC_PATH, "file", false],
    ["star", `${DISK_PATH}*`, "file", false],
    ["question mark", `${DISK_PATH}?`, "file", false],
    ["quote", `${DISK_PATH}"`, "file", false],
    ["left angle", `${DISK_PATH}<`, "file", false],
    ["right angle", `${DISK_PATH}>`, "file", false],
    ["pipe", `${DISK_PATH}|`, "file", false],
    ["interior dot", "C:\\policy\\.\\file", "file", false],
    ["terminal dot-dot", "C:\\policy\\..", "dir", false],
    ["unknown kind", DISK_PATH, "other", false],
  ] as const)("validates %s", (_label, path, kind, accepted) => {
    const admission = { kind, volumeSerial: "1234", fileId: "5678" } as WindowsAdmission;
    const entry = { path, literal: true, admitted: admission };
    expect(ave.isAdmittedWindowsEntry(entry)).toBe(vendor.isAdmittedWindowsEntry(entry));
    expect(ave.isAdmittedWindowsEntry(entry)).toBe(accepted);
    const result = expectParity(
      () => ave.admittedWindowsEntry(path, admission),
      () => vendor.admittedWindowsEntry(path, admission),
    );
    if (accepted) {
      expect(result.value).toEqual(entry);
      expect(Object.isFrozen(result.value)).toBe(true);
      expect(Object.isFrozen((result.value as typeof entry).admitted)).toBe(true);
    } else {
      expect(result.error).toEqual({ ...UNADMITTED_ERROR, message: `Not an admitted local path: ${path}` });
    }
  });

  it.each([
    null,
    "path",
    {},
    { literal: false },
    { literal: true, path: 1 },
    { literal: true, path: DISK_PATH, admitted: null },
    { literal: true, path: DISK_PATH, admitted: "file" },
  ])("rejects malformed entry %j", (input) => {
    expect(ave.isAdmittedWindowsEntry(input)).toBe(vendor.isAdmittedWindowsEntry(input));
    expect(ave.isAdmittedWindowsEntry(input)).toBe(false);
  });

  it("rejects a plain row in either admitted-only entry point", () => {
    const entries = [{ path: DISK_PATH, literal: true }] as const;
    expect(
      expectParity(
        () => ave.expandWindowsFsPaths(entries, { admittedEntriesOnly: true }),
        () => vendor.expandWindowsFsPaths(entries, { admittedEntriesOnly: true }),
      ).error,
    ).toEqual(UNADMITTED_ERROR);
    expect(
      expectParity(
        () => ave.expandWindowsAclDenyLists([], [], entries, [], true),
        () => vendor.expandWindowsAclDenyLists([], [], entries, [], true),
      ).error,
    ).toEqual(UNADMITTED_ERROR);
  });

  it.each(["dir", "file", "missing"] as const)("emits admitted %s entries verbatim", (kind) => {
    const entry = ave.admittedWindowsEntry("c:\\MiXeD\\", { kind });
    for (const mode of ["grant", "deny"] as const) {
      const owned = new Set<string>();
      const upstream = new Set<string>();
      const result = expectParity(
        () => ave.expandWindowsFsPaths([entry], { mode, admitted: owned, admittedEntriesOnly: true }),
        () => vendor.expandWindowsFsPaths([entry], { mode, admitted: upstream, admittedEntriesOnly: true }),
      );
      expect(result.value).toEqual(kind === "missing" && mode === "grant" ? [] : [entry.path]);
      expect([...owned]).toEqual([...upstream]);
    }
  });

  it.each([-1, 0, 1])("matches the row ceiling with offset %i", (offset) => {
    const rows: string[] = Array(1024 + offset).fill(DISK_PATH);
    for (const split of [0, 1]) {
      const inputs = [
        rows.slice(1, rows.length - split),
        rows.slice(0, 1),
        rows.slice(rows.length - split),
      ] as const;
      expect(
        expectParity(
          () => ave.assertWindowsAclPolicyBudget(...inputs),
          () => vendor.assertWindowsAclPolicyBudget(...inputs),
        ).error,
      ).toEqual(offset > 0 ? BUDGET_ERROR : undefined);
    }
  });

  it.each([-1, 0, 1])("matches the JSON byte ceiling with offset %i", (offset) => {
    for (const extraRead of [[], [DISK_PATH]]) {
      const specimen = { path: "C:\\多é\\", literal: true } as const;
      const base = Buffer.byteLength(
        JSON.stringify({ denyRead: extraRead, denyWrite: [specimen], existingOnly: true }),
      );
      const write = [{ ...specimen, path: specimen.path + "x".repeat(256 * 1024 + offset - base) }];
      expect(
        expectParity(
          () => ave.assertWindowsAclPolicyBudget([], write, extraRead),
          () => vendor.assertWindowsAclPolicyBudget([], write, extraRead),
        ).error,
      ).toEqual(offset > 0 ? BUDGET_ERROR : undefined);
    }
  });

  it("ranks by path component and applies denies to held grants", () => {
    const credential = "C:\\POLICY\\private";
    const deniedWrite = "C:\\policy";
    const deniedTarget = `${credential.toLowerCase()}\\key`;
    const sibling = "C:\\policy-neighbor\\file";
    const lists = {
      allowRead: [deniedTarget],
      allowWrite: [deniedTarget, DISK_PATH, sibling],
      denyRead: [deniedWrite],
      denyWrite: [deniedWrite],
      credentialDeny: [credential],
      admitted: [credential, deniedWrite, deniedTarget, DISK_PATH, sibling],
      held: { grantRead: [deniedTarget], grantWrite: [DISK_PATH], admitted: [DISK_PATH] },
    };
    expect(
      expectParity(
        () => ave.rankWindowsFsAccess(lists),
        () => vendor.rankWindowsFsAccess(lists),
      ).value,
    ).toEqual({
      grantRead: [DISK_PATH],
      grantWrite: [sibling],
      denyRead: [deniedWrite, credential, deniedTarget],
      denyWrite: [deniedWrite, DISK_PATH],
      admitted: lists.admitted,
    });
  });
});
describe.runIf(process.platform === "win32")("Windows filesystem-backed path policy parity", () => {
  const requireNativeCases = process.env.AVE_REQUIRE_SANDBOX_CASES === "1"
    || (process.env.GITHUB_ACTIONS === "true" && Boolean(process.env.AVE_WINDOWS_TEST_SHARD));
  let root: string;
  const at = (...parts: string[]) => join(root, ...parts);
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "wfp-")));
    mkdirSync(at("nested", "Deep"), { recursive: true });
    mkdirSync(at("[project]"));
    writeFileSync(at("Top.TXT"), "");
    writeFileSync(at("nested", "Second.txt"), "");
    writeFileSync(at("nested", "Deep", "Third.txt"), "");
    writeFileSync(at("[project]", "Notes.txt"), "");
    symlinkSync(at("nested"), at("Link"), "junction");
  });
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["existing file", () => [at("Top.TXT")], "grant", () => [at("Top.TXT")]],
    ["existing directory", () => [at("nested")], "grant", () => [at("nested")]],
    ["missing grant", () => [at("missing")], "grant", () => []],
    ["missing deny", () => [at("missing")], "deny", () => [at("missing")]],
    ["missing directory deny", () => [`${at("missing")}\\`], "deny", () => [`${at("missing")}\\`]],
    ["asterisk", () => [at("*.txt")], "grant", () => [at("Top.TXT")]],
    ["globstar", () => [at("nested", "**", "Third.txt")], "deny", () => [at("nested", "Deep", "Third.txt")]],
    ["question mark", () => [at("T?p.txt")], "grant", () => [at("Top.TXT")]],
    ["mid-path glob", () => [at("n*", "Second.txt")], "grant", () => [at("nested", "Second.txt")]],
    ["no matches", () => [at("nothing*")], "deny", () => []],
    ["junction itself", () => [at("L?nk")], "deny", () => [at("Link")]],
    ["junction traversal", () => [at("L*", "**", "Third.txt")], "deny", () => []],
    ["literal bracket anchor", () => [at("[project]", "*.txt")], "deny", () => [at("[project]", "Notes.txt")]],
    ["UNC literal", () => [UNC_PATH], "deny", () => [UNC_PATH]],
    ["extended UNC literal", () => [`\\\\?\\UNC\\${UNC_PATH.slice(2)}`], "grant", () => [UNC_PATH]],
  ] as const)("expands %s", (_label, entries, mode, expected) => {
    const input = entries();
    expect(
      expectParity(
        () => ave.expandWindowsFsPaths(input, { mode }),
        () => vendor.expandWindowsFsPaths(input, { mode }),
      ).value,
    ).toEqual(expected());
  });

  it("expands and ranks a real Windows short-name alias", ({ skip }) => {
    const longName = "LongDirectoryForPolicy";
    const longDir = at(longName);
    const target = join(longDir, "match.txt");
    mkdirSync(longDir);
    writeFileSync(target, "");
    if (requireNativeCases) execFileSync(win32SystemBinary("fsutil"), ["file", "setshortname", longDir, "LONGDI~1"]);

    const listing = execFileSync(win32SystemBinary("cmd"), ["/d", "/c", "dir /a:d /x"], { cwd: root, encoding: "utf8" });
    const row = listing.split(/\r?\n/u).find((line) => line.trimEnd().endsWith(` ${longName}`));
    expect(row, "The native directory listing must contain the fixture").toBeDefined();
    const alias = row?.trim().split(/\s+/u).at(-2);
    if (requireNativeCases) expect(alias).toBe("LONGDI~1");
    if (alias === undefined || alias === "<DIR>") {
      return skip(`8.3 name generation is disabled for newly created directories on ${win32.parse(root).root}`);
    }
    const shortDir = at(alias);
    expect(realpathSync.native(shortDir)).toBe(longDir);
    const expanded = expectParity(
      () => ave.expandWindowsFsPaths([join(shortDir, "*.txt")], { mode: "deny" }),
      () => vendor.expandWindowsFsPaths([join(shortDir, "*.txt")], { mode: "deny" }),
    ).value;
    expect(expanded).toEqual([join(shortDir, "match.txt")]);
    const lists = { allowRead: [], allowWrite: [target], denyRead: [], denyWrite: [shortDir], credentialDeny: [] };
    expect(expectParity(() => ave.rankWindowsFsAccess(lists), () => vendor.rankWindowsFsAccess(lists)).value)
      .toMatchObject({ grantRead: [target], grantWrite: [], denyWrite: [shortDir] });
  });

  it("expands a native UNC deny glob over the loopback admin share", ({ skip }) => {
    const { root: drive } = win32.parse(root);
    const uncShare = `\\\\localhost\\${drive[0]}$\\`;
    if (requireNativeCases) expect(drive.toUpperCase()).toBe("C:\\");
    if (!existsSync(uncShare)) {
      const reason = `Admin share ${uncShare} is unreachable`;
      if (requireNativeCases) throw new Error(reason);
      return skip(reason);
    }
    const uncRoot = win32.join(uncShare, root.slice(drive.length));
    const paths = [win32.join(uncRoot, "*.txt")];
    expect(expectParity(
      () => ave.expandWindowsFsPaths(paths, { mode: "deny" }),
      () => vendor.expandWindowsFsPaths(paths, { mode: "deny" }),
    ).value).toEqual([win32.join(uncRoot, "Top.TXT")]);
  });

  it("expands an existing extended-length drive path", () => {
    const target = at("nested", "Second.txt");
    const extended = `\\\\?\\${target}`;
    expect(existsSync(extended)).toBe(true);
    expect(expectParity(
      () => ave.expandWindowsFsPaths([extended], { mode: "grant" }),
      () => vendor.expandWindowsFsPaths([extended], { mode: "grant" }),
    ).value).toEqual([target]);
  });

  it("preserves dollar sequences in the profile path as an intentional parity divergence", () => {
    const profile = at("A$&B$1C$$D");
    const target = join(profile, "data");
    mkdirSync(target, { recursive: true });
    vi.stubEnv("USERPROFILE", profile);
    try {
      const paths = ["%USERPROFILE%\\data"];
      expect(ave.expandWindowsFsPaths(paths, { mode: "deny" })).toEqual([target]);
      // String replacement interprets dollar sequences in the profile path as substitution syntax.
      expect(vendor.expandWindowsFsPaths(paths, { mode: "deny" })).toEqual([at("A%USERPROFILE%B$1C$D", "data")]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("matches case-differing duplicate behavior", () => {
    const paths = [at("Top.TXT"), at("top.txt"), at("Top.TXT")];
    expectParity(() => ave.expandWindowsFsPaths(paths), () => vendor.expandWindowsFsPaths(paths));
  });

  it("expands environment references and can preserve a marked literal write deny", () => {
    vi.stubEnv("USERPROFILE", root);
    try {
      const spelling = "%USERPROFILE%\\Top.TXT";
      expect(
        expectParity(
          () => ave.expandWindowsFsPaths([spelling]),
          () => vendor.expandWindowsFsPaths([spelling]),
        ).value,
      ).toEqual([at("Top.TXT")]);
      const marked = [{ path: at("%USERPROFILE%"), literal: true }] as const;
      expect(
        expectParity(
          () => ave.expandWindowsFsPaths(marked, { mode: "deny", preserveLiteralWriteDenies: false }),
          () => vendor.expandWindowsFsPaths(marked, { mode: "deny" }),
        ).value,
      ).not.toEqual([marked[0].path]);
      const lists = [[], marked] as const;
      const preserved = expectParity(
        () => ave.expandWindowsAclDenyLists(...lists),
        () => vendor.expandWindowsAclDenyLists(...lists),
      ).value;
      expect(preserved).toMatchObject({ denyWrite: [marked[0].path] });
      expect(ave.expandWindowsFsPaths(marked, { mode: "deny", preserveLiteralWriteDenies: true })).toEqual([
        marked[0].path,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("expands overlapping deny lists and preserves masked rows", () => {
    const row = ave.admittedWindowsEntry(at("Top.TXT"), { kind: "file" });
    const args = [[row, at("T?p.txt")], [row, at("nested")], [row], [row.path]] as const;
    expect(
      expectParity(
        () => ave.expandWindowsAclDenyLists(...args),
        () => vendor.expandWindowsAclDenyLists(...args),
      ).value,
    ).toEqual({
      denyRead: [row.path],
      denyWrite: [row.path, at("nested")],
      credentialDeny: [row.path, row.path],
      admitted: [row.path],
    });
    const admitted = [[row], [row], [row], [row.path], true] as const;
    expectParity(
      () => ave.expandWindowsAclDenyLists(...admitted),
      () => vendor.expandWindowsAclDenyLists(...admitted),
    );
  });

  it("refuses when the shared walk visits more than 16,384 entries", () => {
    const scan = at("scan");
    mkdirSync(scan);
    for (let index = 0; index < 127; index++) writeFileSync(join(scan, String(index)), "");
    // Each walk visits one directory and 127 nonmatches. Split the work across read and write.
    const read = Array.from({ length: 64 }, () => join(scan, "miss*"));
    const write = [...read];
    expect(
      expectParity(
        () => ave.expandWindowsAclDenyLists(read, write),
        () => vendor.expandWindowsAclDenyLists(read, write),
      ).value,
    ).toMatchObject({ denyRead: [], denyWrite: [] });
    expect(
      expectParity(
        () => ave.expandWindowsAclDenyLists(read, write, [read[0]]),
        () => vendor.expandWindowsAclDenyLists(read, write, [read[0]]),
      ).error,
    ).toEqual({
      ...BUDGET_ERROR,
      message: "Windows ACL deny expansion exceeds its work or policy budget",
    });
  });

  it("compares final, missing, UNC, and extended path spellings", () => {
    const link = at("Link", "Second.txt");
    const final = at("nested", "Second.txt");
    const missing = at("absent");
    const key = (path: string) =>
      normalizeCaseForComparison(win32.normalize(path).replace(/\\/g, "/").replace(/\/+$/, ""));
    expect(ave.windowsPathKey(link)).toBe(key(final));
    expect(ave.windowsPathKey(link, new Set([link]))).toBe(key(link));
    expect(ave.windowsPathKey(missing)).toBe(key(missing));
    expect(ave.windowsPathKey(`\\\\?\\${missing}`)).toBe(key(missing));
    expect(ave.windowsPathKey(UNC_PATH)).toBe(key(UNC_PATH));
    // Ranking observes the private comparison key on both sides of the parity check.
    const lists = {
      allowRead: [],
      allowWrite: [link, missing, UNC_PATH],
      denyRead: [],
      denyWrite: [final, missing.toLowerCase(), `\\\\?\\UNC\\${UNC_PATH.slice(2)}`],
      credentialDeny: [],
    };
    expect(
      expectParity(
        () => ave.rankWindowsFsAccess(lists),
        () => vendor.rankWindowsFsAccess(lists),
      ).value,
    ).toMatchObject({ grantRead: [link, missing, UNC_PATH], grantWrite: [] });
  });
});
