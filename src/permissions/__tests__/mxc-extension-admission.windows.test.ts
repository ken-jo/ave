import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../__tests__/test-helpers.js";
import { configureHostResources } from "../../main/host-resources.js";
import { policyHomeAnchors } from "../../shared/policy-home.js";
import { admitMxcExtensionFilesystem, initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { admitWindowsLookupPaths, consumeObligations } from "../admitted-obligation.js";
import { closeExtensionFiles, rankExtensionFilesystem } from "../extension-closed-files.js";
import { MXC_FRAME_MAX_BYTES } from "../mxc-extension-protocol.js";
import { assertExtensionFoldersOpen, isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";
import { assertMxcNoWritableDenyAncestorExposure, inspectMxcProtectedNameLimitation } from "../mxc-ranked-holder-filesystem.js";
import { mxcConfinementStatePaths } from "../mxc-runtime-root.js";
import { admitMxcFilesystem, mxcPolicyRows, rankMxcFilesystem, type MxcRankedPath } from "../mxc-windows.js";
import { MxcProtectedNameLimitationError, MxcWritableDenyAncestorError } from "../mxc-extension-errors.js";

vi.mock("../../shared/policy-home.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../shared/policy-home.js")>();
  return { ...actual, policyHomeAnchors: () => [actual.getPolicyHome()] };
});

describe.runIf(process.platform === "win32")("Windows container holder write admission", () => {
  const makeFixture = useTempDirs("mxc-admission-");
  let fixture: string;
  let target: string;
  let local: string;

  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  beforeEach(() => {
    fixture = makeFixture();
    const home = join(fixture, "alice");
    target = join(fixture, "allowed");
    local = join(home, "AppData", "Local");
    mkdirSync(target);
    mkdirSync(local, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("AVE_TEST_SANDBOX_BASE", join(fixture, "sandbox-cache"));
    expect(policyHomeAnchors().every(anchor => anchor === home), "sandbox policy homes must be fixture-scoped").toBe(true);
  });
  afterEach(async () => {
    try {
      await resetOsSandbox();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** What the start gets with these saved rules: the folder it may write, one it may read and its own one. */
  const started = async (...rules: string[]) => {
    const readable = join(fixture, "readable"), own = join(fixture, "own");
    for (const file of [join(target, "deep", "key.txt"), join(target, "deep", "open.txt"), join(readable, "key.txt"), join(own, "key.txt")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "made-up");
    }
    const asked = { allowRead: [readable], allowWrite: [target, own], floorPierces: [] };
    const denies = isolatedFileDenies(savedFileDenies(fixture, rules.map(pattern => ({ pattern, action: "deny" }))));
    const { model } = admitMxcExtensionFilesystem(asked, { readRoots: [readable], writeRoots: [target, own], hostStorageRoots: [] });
    const ranked = rankExtensionFilesystem(model, await closeExtensionFiles({ rules: denies, own: [own] }, asked), from => {
      let rows: readonly MxcRankedPath[] = [];
      return { grants: rankMxcFilesystem(from, paths => { rows = paths; }), rows };
    });
    const inFixture = (paths: readonly string[]) => paths.filter(path => /(?:key|open)\.txt$|(?:allowed|readable|own)$/u.test(path)).map(path => win32.relative(fixture, path)).sort();
    return { ranked, denies, readable, denied: inFixture(ranked.grants.denied), readonly: inFixture(ranked.grants.readonly), readwrite: inFixture(ranked.grants.readwrite) };
  };

  it("starts an extension with only the files closed that the person closed", async () => {
    const plain = await started();
    expect(plain.ranked.grants).toBe(plain.ranked.beforeSavedRules.grants);
    const { ranked, ...given } = await started("Read(allowed/deep/key.txt)", "Edit(allowed/deep/open.txt)", "Read(**/readable/*.txt)", "Read(own/key.txt)");
    expect(given).toMatchObject({
      denied: ["allowed\\deep\\key.txt", "readable\\key.txt"], readonly: ["allowed\\deep\\open.txt", "readable"], readwrite: ["allowed", "own"],
    });
    expect(ranked.closedBySavedRules.map(path => win32.relative(fixture, path)).sort()).toEqual(["allowed\\deep\\key.txt", "allowed\\deep\\open.txt", "readable\\key.txt"]);
    // The saved rule lies below a folder that can be written, which only a saved rule may.
    expect(() => assertMxcNoWritableDenyAncestorExposure(ranked.grants)).toThrow(MxcWritableDenyAncestorError);
    expect(() => assertMxcNoWritableDenyAncestorExposure(ranked.beforeSavedRules.grants)).not.toThrow();
  });

  it("keeps two starts of one folder apart for protected places, not for what only a saved rule closes", async () => {
    const heldApart = ({ ranked }: Awaited<ReturnType<typeof started>>) => ranked.heldApart.map(path => win32.relative(fixture, path));
    const closed = heldApart(await started("Read(allowed/deep/key.txt)", "Edit(allowed/deep/open.txt)"));
    expect(closed).toContain("allowed");
    expect(closed).not.toContain("allowed\\deep\\key.txt");
    expect(closed).not.toContain("allowed\\deep\\open.txt");

    await initializeOsSandbox({ denyRead: [join(target, "deep", "key.txt")], windows: { externalConfinement: true } });
    expect(heldApart(await started("Read(allowed/deep/key.txt)"))).toContain("allowed\\deep\\key.txt");
    // Closing the folder above takes the entry of the protected file away, not its protection.
    const above = await started("Read(allowed/deep/**)");
    expect(above.denied).not.toContain("allowed\\deep\\key.txt");
    expect(heldApart(above)).toContain("allowed\\deep\\key.txt");
  });

  it("gives a start no entry for a closed file in none of its folders", async () => {
    mkdirSync(join(fixture, "elsewhere"));
    writeFileSync(join(fixture, "elsewhere", "key.txt"), "made-up");
    const { ranked, denied } = await started("Read(elsewhere/key.txt)", "Read(allowed/deep/key.txt)");
    expect(denied).toEqual(["allowed\\deep\\key.txt"]);
    expect(ranked.rows.some(({ path }) => path.includes("elsewhere"))).toBe(false);
  });

  it("refuses for a deny of another source at the place that a saved rule closes too", async () => {
    await initializeOsSandbox({ denyRead: [join(target, "deep", "key.txt")], windows: { externalConfinement: true } });
    const { ranked, denied } = await started("Read(allowed/deep/key.txt)");
    expect(denied).toEqual(["allowed\\deep\\key.txt"]);
    // What anything else closes too does not count as closed by a saved rule.
    expect(ranked.closedBySavedRules).toEqual([]);
    expect(() => assertMxcNoWritableDenyAncestorExposure(ranked.beforeSavedRules.grants)).toThrow(MxcWritableDenyAncestorError);
  });

  it("takes away a whole folder, or only its changes, and refuses by name when the start needs it", async () => {
    expect(await started("Read(readable/**)", "Edit(allowed/**)")).toMatchObject({ readonly: ["allowed"], readwrite: ["own"] });
    const { denies } = await started("Read(readable/**)", "Edit(allowed/**)");
    expect(() => assertExtensionFoldersOpen(denies, [join(fixture, "readable", "server")])).toThrow("Read(readable/**)");
    expect(() => assertExtensionFoldersOpen(denies, [target])).not.toThrow();
    expect(() => assertExtensionFoldersOpen(denies, [], [target])).toThrow("Edit(allowed/**)");
  });

  it("closes what a pattern finds only as far as the start message has room, and always what a rule names", async () => {
    const folder = join(target, "x".repeat(120));
    mkdirSync(folder);
    for (let index = 0; index < 300; index += 1) writeFileSync(join(folder, `${index}.pem`), "");
    const { ranked, denied } = await started("Read(**/*.pem)", "Read(allowed/deep/key.txt)");
    expect(denied).toEqual(["allowed\\deep\\key.txt"]);
    const closed = ranked.grants.denied.filter(path => path.endsWith(".pem"));
    expect(closed.length).toBeGreaterThan(50);
    expect(Buffer.byteLength(JSON.stringify(closed))).toBeLessThanOrEqual(MXC_FRAME_MAX_BYTES / 2);
  });

  it("admits an extension output beside bracketed Documents and retains the profile deny", async () => {
    const documents = join(fixture, "Work [Archive]", "Documents");
    const profile = join(documents, "PowerShell", "profile.ps1");
    mkdirSync(dirname(profile), { recursive: true });
    writeFileSync(profile, "");
    await initializeOsSandbox({
      resolveWindowsDocumentsPath: () => documents,
      windows: { externalConfinement: true },
    });

    const policy = mxcPolicyRows(admitMxcExtensionFilesystem({ allowRead: [], allowWrite: [target] }, {
      readRoots: [], writeRoots: [target], hostStorageRoots: [],
    }).model);
    expect(policy.writeGrants).toEqual([target]);
    expect(policy.writeFloor).toContain(profile);
  });

  it("keeps main's origin labels on ordinary MXC obligations", async () => {
    const userDataDir = join(fixture, "settings-data");
    const settingsReadDeny = join(fixture, "settings-private");
    const settingsWriteDeny = join(fixture, "settings-readonly");
    const callerDeny = join(target, "caller-readonly");
    const requiredDeny = join(target, ".ave", "commands");
    await initializeOsSandbox({ userDataDir, denyRead: [settingsReadDeny], denyWrite: [settingsWriteDeny],
      windows: { externalConfinement: true } });
    const { model } = admitMxcExtensionFilesystem({ allowRead: [], allowWrite: [target], denyWrite: [callerDeny] },
      { readRoots: [], writeRoots: [target], hostStorageRoots: [] });
    const obligations = consumeObligations(admitMxcFilesystem(model), "mxc-launch");

    for (const [path, access, source] of [
      [userDataDir, "read", "floor"], [settingsReadDeny, "read", "settings"],
      [requiredDeny, "write", "per-command"], [settingsWriteDeny, "write", "per-command"], [callerDeny, "write", "per-command"],
    ] as const) {
      expect(obligations.filter(row => row.polarity.effect === "deny" && row.polarity.access === access
        && win32.normalize(row.origin.row).replace(/\\$/u, "") === path).map(row => row.origin.source), path).toContain(source);
    }
  });

  it.each([false, true])("classifies a staging .ave deny only without a matching setting (configured: %s)", async configured => {
    const staging = join(target, "staging");
    mkdirSync(staging);
    const deny = join(staging, ".ave");
    const writeRoots = [target, staging];
    if (configured) await initializeOsSandbox({ denyWrite: [deny], windows: { externalConfinement: true } });
    const { model, configuredWriteDenies } = admitMxcExtensionFilesystem({ allowRead: [], allowWrite: writeRoots, denyWrite: [deny] },
      { readRoots: [], writeRoots, hostStorageRoots: [] }, staging);
    let ranked: readonly MxcRankedPath[] = [];
    const grants = rankMxcFilesystem(model, paths => { ranked = paths; });
    expect(grants.denied).toContain(deny);
    const lookup = admitWindowsLookupPaths([...grants.readwrite, deny], "mxc-launch");
    const classify = () => inspectMxcProtectedNameLimitation(
      { readwrite: grants.readwrite, denied: [deny] }, lookup, ranked, staging, configuredWriteDenies);
    if (configured) {
      expect(classify).toThrow(new MxcWritableDenyAncestorError(deny, target));
    } else {
      const limitation = classify();
      expect(limitation).toBeInstanceOf(MxcProtectedNameLimitationError);
      expect(limitation?.scope).toMatchObject([{ kind: "staging", denied: "<holder-staging>\\.ave" }]);
    }
  });

  it("re-checks a container holder's pinned writes at admission, except its own staging root", async () => {
    const [runtimeRoot] = mxcConfinementStatePaths();
    const staging = join(runtimeRoot, "staging", "0123456789abcdef0123456789abcdef");
    mkdirSync(staging, { recursive: true });
    await initializeOsSandbox({ windows: { externalConfinement: true } });

    const admit = (allowWrite: string[], stagingRoot?: string) => admitMxcExtensionFilesystem({ allowRead: [], allowWrite },
      { readRoots: [], writeRoots: allowWrite, hostStorageRoots: [] }, stagingRoot);
    expect(() => admit([target, staging])).toThrow(expect.objectContaining({ code: "confinement-state-write-grant", reason: "container-runtime" }));
    expect(() => admit([dirname(staging)], staging)).toThrow(expect.objectContaining({ code: "confinement-state-write-grant", reason: "container-runtime" }));
    expect(mxcPolicyRows(admit([target, staging], staging).model).writeGrants).toEqual(expect.arrayContaining([target, staging]));
  });
});
