import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Count the opens of each covered file: a read the verifier made, as opposed to one it reused.
// `entries` stands in for what a path's lstat reports, as a Windows writer that set the change time back would leave it.
const opened = vi.hoisted(() => ({ paths: [] as string[], entries: new Map<string, import("node:fs").Stats>() }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const openSync = ((path: import("node:fs").PathLike, ...rest: unknown[]) => {
    opened.paths.push(String(path));
    return (real.openSync as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof real.openSync;
  const lstatSync = ((path: import("node:fs").PathLike, ...rest: unknown[]) =>
    opened.entries.get(String(path)) ?? (real.lstatSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof real.lstatSync;
  return { ...real, default: { ...real, openSync, lstatSync }, openSync, lstatSync };
});

import { registerAveHomeTrustFixture } from "../../shared/__tests__/ave-home-trust-fixture.js";
import { approveAveHomeTrustItems, getAveHomeTrustReview, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { capturePersistedPolicyVersion, isPersistedPolicyVersionCurrent, type PersistedPolicyVersion } from "../persisted-policy-version.js";
import { __resetSessionStoreForTest, lookupUserDecision, recordApproval, userApprovalFilePath } from "../user-approval-store.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const { home, boot } = registerAveHomeTrustFixture();

// A reused read is seeded only from a file that last changed before the racy-timestamp window; the tests move the clock
// past it instead of sleeping.
const realNow = Date.now.bind(Date);
beforeEach(() => {
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10_000);
  __resetSessionStoreForTest();
});
const hostPlatform = process.platform;
afterEach(() => {
  setProcessPlatform(hostPlatform);
  opened.entries.clear();
  vi.restoreAllMocks();
  __resetSessionStoreForTest();
});

function versionOf(path: string, options?: { withheld?: boolean }): PersistedPolicyVersion {
  const version = capturePersistedPolicyVersion(path, options);
  if (version === undefined) throw new Error(`no policy version for ${path}`);
  return version;
}

const opensOf = (path: string): number => opened.paths.filter((candidate) => resolve(candidate) === resolve(path)).length;

function rules(extra: string): string {
  return `${JSON.stringify({ version: 1, mode: "strict", updatedAt: "2026-01-01T00:00:00.000Z", rules: [], note: extra }, null, 2)}\n`;
}

function approvalsDocument(keys: readonly string[]): string {
  const approvals: Record<string, unknown> = {};
  for (const key of keys) {
    approvals[key] = {
      toolName: "file_write", args: "{}", source: "builtin", decision: "allow", scope: "persistent",
      createdAt: "2026-01-01T00:00:00.000Z", revokedAt: null, verdictAtApproval: "medium", nlJustification: null,
    };
  }
  return `${JSON.stringify({ approvals }, null, 2)}\n`;
}

async function trustedHome(): Promise<{ dir: string; rulesPath: string }> {
  const dir = home();
  boot(dir);
  const rulesPath = join(dir, "permissions.json");
  await writeAuthorityFileAtomicAtPath(rulesPath, rules("one"));
  expect(readAveHomeInputSync(rulesPath).status).toBe("trusted");
  return { dir, rulesPath };
}

describe("rule and approval files reused by verified identity", () => {
  it("reads an unchanged rules file once across repeated currency checks", async () => {
    const { rulesPath } = await trustedHome();
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    opened.paths.length = 0;
    for (let check = 0; check < 8; check++) expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    // On Windows the change time can be set back, so an unchanged identity proves nothing and every check reads the file.
    expect(opensOf(rulesPath)).toBe(process.platform === "win32" ? 8 : 0);
  });

  it("parses the approvals file once across lookups that miss the session store", async () => {
    await trustedHome();
    await writeAuthorityFileAtomicAtPath(userApprovalFilePath(), approvalsDocument(["builtin:file_write:a"]));
    const parse = vi.spyOn(JSON, "parse");
    const text = readFileSync(userApprovalFilePath(), "utf8");
    for (let lookup = 0; lookup < 4; lookup++) {
      expect(await lookupUserDecision("file_write", JSON.stringify({ path: `/miss/${lookup}` }), "builtin")).toBeNull();
    }
    expect(parse.mock.calls.filter(([raw]) => raw === text)).toHaveLength(1);
  });

  it("reads the rules file again when it is edited in place, even keeping its size and modification time", async () => {
    const { rulesPath } = await trustedHome();
    // A whole-second modification time can be put back exactly, so only the change time tells the edit apart.
    const second = 1_700_000_000;
    utimesSync(rulesPath, second, second);
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    const before = statSync(rulesPath);
    // Edit in a later clock tick than the restored times: a timestamp tick (100 ns on NTFS, but advanced only by the clock
    // interrupt) can hold the earlier change and this one alike. The racy window keeps such a file out of the cache with a
    // real clock; the moved clock above skips that window, so the test steps past the tick itself.
    while (realNow() <= before.ctimeMs + 50) { /* wait for the next tick */ }
    writeFileSync(rulesPath, rules("two"));
    utimesSync(rulesPath, second, second);
    const after = statSync(rulesPath);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    // An edit Ave did not make is untrusted; the old digest must not be served from the earlier read.
    expect(isPersistedPolicyVersionCurrent(version)).toBe(false);
    expect(readAveHomeInputSync(rulesPath).status).toBe("untrusted");
  });
  it("reads the rules file again on Windows when an in-place edit also sets the change time back", async () => {
    const { rulesPath } = await trustedHome();
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    const before = statSync(rulesPath);
    writeFileSync(rulesPath, rules("owt"));
    expect(statSync(rulesPath).size).toBe(before.size);
    // Any writer with write-attributes access can restore ChangeTime with SetFileInformationByHandle, so the pinned entry
    // reads exactly as it did when the bytes were cached.
    opened.entries.set(rulesPath, before);
    setProcessPlatform("win32");
    opened.paths.length = 0;
    expect(isPersistedPolicyVersionCurrent(version)).toBe(false);
    expect(opensOf(rulesPath)).toBe(1);
    expect(readAveHomeInputSync(rulesPath, { reuseUnchanged: true }).status).toBe("untrusted");
  });
  it("on Windows reads an unchanged rules file on every check but hands out the bytes it read before", async () => {
    const { rulesPath } = await trustedHome();
    const first = readAveHomeInputSync(rulesPath, { reuseUnchanged: true });
    setProcessPlatform("win32");
    opened.paths.length = 0;
    const second = readAveHomeInputSync(rulesPath, { reuseUnchanged: true });
    expect(opensOf(rulesPath)).toBe(1);
    expect(second.status).toBe("trusted");
    if (first.status !== "trusted" || second.status !== "trusted") throw new Error("rules file not trusted");
    expect(second.bytes).toBe(first.bytes);
  });

  it("reads the rules file again when a new file replaces it", async () => {
    const { rulesPath } = await trustedHome();
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    await writeAuthorityFileAtomicAtPath(rulesPath, rules("two"));
    expect(isPersistedPolicyVersionCurrent(version)).toBe(false);
    expect(isPersistedPolicyVersionCurrent(versionOf(rulesPath))).toBe(true);
  });

  it("sees an approval saved after an earlier lookup read the file", async () => {
    await trustedHome();
    await writeAuthorityFileAtomicAtPath(userApprovalFilePath(), approvalsDocument(["builtin:file_write:a"]));
    const args = JSON.stringify({ command: "ls" });
    expect(await lookupUserDecision("bash_run", args, "builtin")).toBeNull();
    await recordApproval("bash_run", args, "builtin", { scope: "persistent", verdictAtApproval: "medium", nlJustification: null });
    __resetSessionStoreForTest();
    expect((await lookupUserDecision("bash_run", args, "builtin"))?.decision ?? "allow").toBe("allow");
    expect(await lookupUserDecision("bash_run", args, "builtin")).not.toBeNull();
  });

  it.runIf(process.platform !== "win32")("refuses an unchanged file once a link appears above it, as an uncached read does", async () => {
    const { dir } = await trustedHome();
    const approvals = userApprovalFilePath();
    await writeAuthorityFileAtomicAtPath(approvals, approvalsDocument(["builtin:file_write:a"]));
    const version = versionOf(approvals);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    // The same file, reached through a linked directory: the identity is unchanged but the route is not.
    const moved = join(dir, "permissions-real");
    mkdirSync(moved);
    linkSync(approvals, join(moved, "user-approvals.json"));
    rmSync(join(dir, "permissions"), { recursive: true });
    symlinkSync(moved, join(dir, "permissions"));
    expect(readAveHomeInputSync(approvals).status).toBe("untrusted");
    expect(isPersistedPolicyVersionCurrent(version)).toBe(false);
    expect(await lookupUserDecision("file_write", "{}", "builtin")).toBeNull();
  });

  it("follows the trust verdict when the file is unchanged but approved after review", async () => {
    const { dir } = await trustedHome();
    const approvals = userApprovalFilePath();
    mkdirSync(join(dir, "permissions"), { recursive: true });
    const key = "builtin:file_write:external";
    writeFileSync(approvals, approvalsDocument([key]));
    const withheld = versionOf(approvals, { withheld: true });
    expect(withheld.withheld).toBe(true);
    expect(isPersistedPolicyVersionCurrent(withheld)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(withheld)).toBe(true);
    const review = getAveHomeTrustReview();
    if (review === undefined) throw new Error("no trust review");
    expect(review.rows.map((row) => row.key)).toContain("permissions/user-approvals.json");
    expect(approveAveHomeTrustItems(review.snapshotId, ["permissions/user-approvals.json"])).toBe(1);
    expect(readAveHomeInputSync(approvals).status).toBe("trusted");
    // The withheld version described the untrusted bytes; once trusted, it is no longer current.
    expect(isPersistedPolicyVersionCurrent(withheld)).toBe(false);
    expect(isPersistedPolicyVersionCurrent(versionOf(approvals))).toBe(true);
  });

  it("fails closed as before when the file is replaced by a directory", async () => {
    const { rulesPath } = await trustedHome();
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    renameSync(rulesPath, `${rulesPath}.moved`);
    mkdirSync(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(false);
  });

  it("does not reuse a read of a file changed within the racy-timestamp window", async () => {
    vi.mocked(Date.now).mockImplementation(() => realNow());
    const { rulesPath } = await trustedHome();
    const version = versionOf(rulesPath);
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    opened.paths.length = 0;
    expect(isPersistedPolicyVersionCurrent(version)).toBe(true);
    expect(opensOf(rulesPath)).toBe(1);
  });
});
