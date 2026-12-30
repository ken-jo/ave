import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { ensureFileAccess } from "../../tools/file-access-policy.js";
import { canReadVerifiedShellPaths } from "../../tools/shell-path-policy.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveWindowsPathKindHelper } from "../../main/windows-paths/path-kind-launcher.js";
import { aveHome } from "../../shared/ave-home.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { setWindowsDriveTypeForTest, WINDOWS_DRIVE_FIXED } from "../../shared/windows-drive-type.js";
import * as admittedObligation from "../admitted-obligation.js";
import { inspectVerifiedReadInputs, type VerifiedReadPath } from "../rules/verified-read-inputs.js";

// The suite setup answers every drive as local; these cases need the classifier with injected drive facts.
vi.unmock("../../shared/windows-drive-locality.js");
withSourceHostResources();

const METADATA = [{ path: ".git", access: "metadata", depth: Infinity }] as const;
let root: string;
let project: string;

function driveFacts(mapping: string | null | Error, type: number): void {
  setWindowsDriveQueryForTest(() => {
    if (mapping instanceof Error) throw mapping;
    return mapping;
  });
  setWindowsDriveTypeForTest(() => type);
}

beforeAll(() => {
  // The proof names its cwd as execution pins it, through the shipped path-kind helper.
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  if (process.platform === "win32") resolveWindowsPathKindHelper();
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "verified-read-windows-")));
  project = join(root, "project");
  mkdirSync(join(project, ".git", "refs"), { recursive: true });
  writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
});
afterEach(() => {
  setWindowsDriveQueryForTest();
  setWindowsDriveTypeForTest();
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32")("Windows verified read locality", () => {
  it("proves a project on a local fixed drive", async () => {
    driveFacts(String.raw`\Device\HarddiskVolume3`, WINDOWS_DRIVE_FIXED);
    const inputs = await inspectVerifiedReadInputs(project, METADATA);
    expect(inputs?.cwd.realpath.toLowerCase()).toBe(project.toLowerCase());
    expect(inputs?.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("proves a project when its drive letter is lowercase", async () => {
    driveFacts(String.raw`\Device\HarddiskVolume3`, WINDOWS_DRIVE_FIXED);
    const lowerDrive = project.replace(/^[A-Z](?=:)/u, letter => letter.toLowerCase());
    expect(await inspectVerifiedReadInputs(lowerDrive, METADATA)).toMatchObject({ cwd: { realpath: project } });
  });

  it("proves in-project metadata but refuses ordinary writes when an unused drive query fails", async () => {
    // The read fence also checks the session namespace and compares the operand with the host runtime.
    const policyPaths = [aveHome(), process.execPath];
    const inspectedPaths = [project, ...policyPaths, ...policyPaths.map(path => realpathSync.native(path))];
    const inspectedDrives = new Set(inspectedPaths.map(path => path.slice(0, 2).toUpperCase()));
    const otherDrive = [..."ZYXWVUTSRQPONMLKJIHGFEDCBA"].map(letter => `${letter}:`)
      .find(drive => !inspectedDrives.has(drive));
    if (!otherDrive) throw new Error("No drive letter available for the unused grant fixture");
    const driveQueryError = new Error("unused drive query failed");
    let refusedDrive: string | undefined;
    setWindowsDriveQueryForTest(drive => {
      if (!inspectedDrives.has(drive)) {
        refusedDrive = drive;
        throw driveQueryError;
      }
      return String.raw`\Device\HarddiskVolume3`;
    });
    setWindowsDriveTypeForTest(() => WINDOWS_DRIVE_FIXED);
    const extraAllowed = [`${otherDrive}\\Other`];
    let lastBatch: readonly VerifiedReadPath[] | undefined;
    const canRead = (paths: readonly VerifiedReadPath[]) => {
      lastBatch = paths;
      return canReadVerifiedShellPaths(paths, project, extraAllowed, true);
    };
    const proof = await inspectVerifiedReadInputs(project, METADATA, canRead);
    const lastInputs = lastBatch?.map(({ lexical, physical }) => lexical === physical ? lexical : `${lexical} -> ${physical}`).join(", ");
    expect(proof, [
      `Proof refused for ${join(project, ".git")}.`,
      `Last read-fence inputs: ${lastInputs ?? "none"}.`,
      `Failed drive query: ${refusedDrive ?? "none"}.`,
      `Fixture paths: ${inspectedPaths.join(", ")}.`,
    ].join("\n")).toBeDefined();

    const target = join(project, "note.txt");
    const context = { cwd: project, extraAllowedDirectories: extraAllowed, metadata: {} };
    expect(() => ensureFileAccess(target, context, "write")).toThrow(driveQueryError);
  });

  it.each(["partial", "unavailable"] as const)("gives no proof when the containment batch is %s", async batch => {
    driveFacts(String.raw`\Device\HarddiskVolume3`, WINDOWS_DRIVE_FIXED);
    const admit = admittedObligation.admitWindowsLookupPaths;
    const query = vi.spyOn(admittedObligation, "admitWindowsLookupPaths").mockImplementation((paths, purpose) => {
      if (paths.length < 2) return admit(paths, purpose);
      return batch === "partial" ? admit(paths.slice(0, -1), purpose) : new Map();
    });
    try {
      const canRead = (paths: readonly VerifiedReadPath[]) => canReadVerifiedShellPaths(paths, project, [], true);
      expect(await inspectVerifiedReadInputs(project, METADATA, canRead)).toBeUndefined();
      expect(query).toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  it.each([false, true])("checks hundreds of Git metadata entries within the inspection budget (read fence %s)", async fenced => {
    const refs = join(project, ".git", "refs", "heads");
    mkdirSync(refs);
    for (let index = 0; index < 320; index++) {
      writeFileSync(join(refs, `branch-${index}`), "0123456789abcdef0123456789abcdef01234567\n");
    }
    const canRead = (paths: readonly VerifiedReadPath[]) => canReadVerifiedShellPaths(paths, project, [], fenced);
    expect(await inspectVerifiedReadInputs(project, METADATA, canRead)).toBeDefined();
  });

  it.each([
    ["a redirector share", String.raw`\Device\Mup\;Z:0000000000012345\server\share`, 4],
    ["a UNC mapping", String.raw`\??\UNC\server\share`, 4],
    ["a substitute drive", String.raw`\??\C:\real\folder`, WINDOWS_DRIVE_FIXED],
    ["a removable disk", String.raw`\Device\HarddiskVolume7`, 2],
    ["an optical drive", String.raw`\Device\CdRom0`, 5],
    ["a floppy drive", String.raw`\Device\Floppy0`, 2],
    ["an unknown drive type", String.raw`\Device\HarddiskVolume3`, 0],
    ["an absent drive", null, WINDOWS_DRIVE_FIXED],
    ["a classifier failure", new Error("classifier failed"), WINDOWS_DRIVE_FIXED],
  ] as const)("gives no proof for a project on %s", async (_name, mapping, type) => {
    driveFacts(mapping, type);
    expect(await inspectVerifiedReadInputs(project, METADATA)).toBeUndefined();
  });

  it("resolves a junction to the real project and refuses one that leaves it", async () => {
    driveFacts(String.raw`\Device\HarddiskVolume3`, WINDOWS_DRIVE_FIXED);
    const alias = join(root, "alias");
    symlinkSync(project, alias, "junction");
    const inside = (paths: readonly VerifiedReadPath[]) => paths.every(({ physical }) => physical.toLowerCase().startsWith(project.toLowerCase()));
    const inputs = await inspectVerifiedReadInputs(alias, METADATA, inside);
    expect(inputs?.cwd.realpath.toLowerCase()).toBe(project.toLowerCase());
    const outside = join(root, "outside");
    mkdirSync(outside);
    rmSync(join(project, ".git"), { recursive: true });
    symlinkSync(outside, join(project, ".git"), "junction");
    expect(await inspectVerifiedReadInputs(project, METADATA, inside)).toBeUndefined();
  });
});
