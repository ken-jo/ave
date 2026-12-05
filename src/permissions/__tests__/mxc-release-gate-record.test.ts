import { mxcReleaseGateWritableByOthers } from "../mxc-install-acl.js";
import { ROW_13_OBSERVATION } from "../../__tests__/support/mxc-release-gate-observation.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { readWindowsDacls, type WindowsDacl, type WindowsDaclFacts } from "../../shared/windows-path-facts.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { pinnedLauncherSha256 } from "../mxc-launcher.js";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadRoots } from "../../../scripts/lib/mxc-release-payload.mjs";
import { asarFixture } from "../../__tests__/support/asar-fixture.js";

const host = vi.hoisted(() => ({ resources: undefined as { resourcePath: string; isPackaged: boolean } | undefined }));
vi.mock("../../main/host-resources.js", async original => ({
  ...await original<typeof import("../../main/host-resources.js")>(),
  getConfiguredHostResources: () => host.resources,
}));

import {
  loadPackagedMxcReleaseGateRecord,
  mxcReleaseGateRecordPath,
  parseMxcReleaseGateRecord,
  readMxcReleaseGateRecord,
} from "../mxc-release-gate-record.js";

const EVIDENCE = {
  ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
  forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: true,
};
const PAYLOAD = { "app.asar": "a".repeat(64), "mxc/x64/wxc-exec.exe": "b".repeat(64) };
const IDENTITY = { asarHeaderSha256: "e".repeat(64), sizes: { "app.asar": 10, "mxc/x64/wxc-exec.exe": 20 } };
const BUILD = { appVersion: getAveAppVersion(), arch: "x64", launcherSha256: pinnedLauncherSha256("win32-x64"), payloadIdentity: IDENTITY };
const RECORD = { schema: 4, platform: "win32", ...BUILD, payload: PAYLOAD, observationsSha256: "c".repeat(64), evidence: EVIDENCE,
  observed: { inbound: { listening: true, hostConnected: false, accepted: 0 }, row13: ROW_13_OBSERVATION } };
const measured = async () => IDENTITY;
const text = (value: unknown) => JSON.stringify(value);
const JUNCTION = 0xa0000003;
const LAUNCHED = { harness: false, resourcesOverride: false } as const;
const PRODUCTION = { identity: LAUNCHED, env: {}, testRunner: false };

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");

const USER = "S-1-5-21-1000-1000-1000-1001";
const ADMINISTRATORS = "S-1-5-32-544";
const USERS = "S-1-5-32-545";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const inheritedAce = (mask: number, sid: string, flags = 0x10) => ({ type: 0, flags, mask, sid });
/** What the per-machine installer leaves on an installed folder, read from a Program Files install: owner Administrators;
 * inherited full control for TrustedInstaller, SYSTEM and Administrators; read and execute for Users and app packages;
 * inherit-only generic entries for children, CREATOR OWNER's included. */
const OWNED = { identity: { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001" }, owner: ADMINISTRATORS,
  protected: false, nullDacl: false, aces: [
    inheritedAce(0x1f01ff, TRUSTED_INSTALLER), inheritedAce(0x10000000, TRUSTED_INSTALLER, 0x1a),
    inheritedAce(0x1f01ff, "S-1-5-18"), inheritedAce(0x10000000, "S-1-5-18", 0x1b),
    inheritedAce(0x1f01ff, ADMINISTRATORS), inheritedAce(0x10000000, ADMINISTRATORS, 0x1b),
    inheritedAce(0x1200a9, USERS), inheritedAce(0xa0000000, USERS, 0x1b), inheritedAce(0x10000000, "S-1-3-0", 0x1b),
    inheritedAce(0x1200a9, "S-1-15-2-1"), inheritedAce(0xa0000000, "S-1-15-2-1", 0x1b),
    inheritedAce(0x1200a9, "S-1-15-2-2"), inheritedAce(0xa0000000, "S-1-15-2-2", 0x1b),
  ] };

/** Facts the native read would report: the path's identity, its and its parent's descriptors (owner-only unless named in
 * `dacls`) and, for the record, the bytes read on its handle, with an optional reparse tag on one named component and an
 * optional step after the read. */
function fakeRead(options: { reparseAt?: string; afterRead?: () => void; dacls?: Record<string, WindowsDacl> } = {}) {
  return (path: string, folder = false): WindowsDaclFacts => {
    const daclOf = (at: string) => options.dacls?.[at] ?? OWNED;
    const identity = { currentUserSid: USER, elevated: false, principals: {}, parent: daclOf(dirname(path)) };
    if (!existsSync(path)) {
      return { exists: false, canonical: null, volumeSerial: null, fileId: null, volumeSerialNumber: null, fileIndex: null, changeTime: null,
        attributes: 0, reparseTag: 0, directory: false, reparseTarget: null, ancestors: [], ...identity, dacl: null, contentHex: null };
    }
    const component = (at: string, directory: boolean) => {
      const stats = lstatSync(at, { bigint: true });
      const reparseTag = options.reparseAt === at ? JUNCTION : 0;
      return { exists: true, canonical: at, volumeSerial: String(stats.dev), fileId: String(stats.ino), volumeSerialNumber: String(stats.dev),
        fileIndex: String(stats.ino), changeTime: null, attributes: reparseTag === 0 ? 0 : 0x400, reparseTag, directory, reparseTarget: null };
    };
    const ancestors = [dirname(dirname(dirname(path))), dirname(dirname(path)), dirname(path)].map(at => component(at, true));
    if (folder) return { ...component(path, true), ancestors, ...identity, dacl: daclOf(path) };
    const contentHex = readFileSync(path).toString("hex");
    options.afterRead?.();
    return { ...component(path, false), ancestors, ...identity, dacl: daclOf(path), contentHex };
  };
}

function icacls(path: string, ...args: string[]): void {
  const result = spawnSync("icacls", [path, ...args], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`icacls ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
}

/** Gives the test folder and everything under it the per-machine installed entries (the user keeps no write), and
 * returns the step that hands it back to the user. A standard user cannot give the folder to Administrators, so it
 * stays the user's: the owner is judged apart. CREATOR OWNER is left out: on children the user owns it would become the
 * user's own write entry. */
function installedLayout(path: string): () => void {
  const user = readWindowsDacls([path], { access: true })[0]?.currentUserSid;
  if (user === undefined) throw new Error("no current user");
  icacls(path, "/inheritance:r", "/grant:r", `*${TRUSTED_INSTALLER}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", `*${ADMINISTRATORS}:(OI)(CI)F`,
    `*${USERS}:(OI)(CI)RX`);
  return () => icacls(path, "/grant", `*${user}:(OI)(CI)F`);
}

/** The four descriptors boot judges, read natively, each judged as if Administrators owned it. */
function judgeNatively(record: string, resourcesPath: string) {
  const [file] = readWindowsDacls([record], { parent: true, access: true });
  const [folder] = readWindowsDacls([resourcesPath], { parent: true, access: true });
  const asAdministrators = (dacl: WindowsDacl | null | undefined) => (dacl ? { ...dacl, owner: ADMINISTRATORS } : dacl);
  return {
    record: mxcReleaseGateWritableByOthers(asAdministrators(file?.dacl), false),
    folder: mxcReleaseGateWritableByOthers(asAdministrators(file?.parent), true),
    resources: mxcReleaseGateWritableByOthers(asAdministrators(folder?.dacl), true),
    install: mxcReleaseGateWritableByOthers(asAdministrators(folder?.parent), true),
  };
}
const NONE_WRITABLE = { record: false, folder: false, resources: false, install: false };

describe("release-gate record parsing", () => {
  it("accepts a record bound to this build and returns its evidence", () => {
    expect(parseMxcReleaseGateRecord(text(RECORD), BUILD)).toEqual({ ok: true, evidence: EVIDENCE });
  });

  it("keeps a false field so readiness classification names it", () => {
    const record = { ...RECORD, evidence: { ...EVIDENCE, noWorkerPort: false } };
    expect(parseMxcReleaseGateRecord(text(record), BUILD)).toEqual({ ok: true, evidence: { ...EVIDENCE, noWorkerPort: false } });
  });

  it.each([
    ["not JSON", "{", "malformed"],
    ["an array", text([RECORD]), "malformed"],
    ["null", "null", "malformed"],
    ["no schema", text({ ...RECORD, schema: undefined }), "wrong-schema"],
    ["the unbound first schema", text({ ...RECORD, schema: 1 }), "wrong-schema"],
    ["the schema without a boot identity", text({ ...RECORD, schema: 2, payloadIdentity: undefined }), "wrong-schema"],
    ["a later schema", text({ ...RECORD, schema: 5 }), "wrong-schema"],
    ["a string schema", text({ ...RECORD, schema: "4" }), "wrong-schema"],
    ["the previous record schema", text({ ...RECORD, schema: 3 }), "wrong-schema"],
    ["missing Row 13 observation", text({ ...RECORD, observed: { ...RECORD.observed, row13: undefined } }), "malformed"],
    ["wrong mapped identity", text({ ...RECORD, observed: { ...RECORD.observed, row13: { ...ROW_13_OBSERVATION,
      control: { ...ROW_13_OBSERVATION.control, identity: "b".repeat(48) } } } }), "malformed"],
    ["unverified Row 13 cleanup", text({ ...RECORD, observed: { ...RECORD.observed, row13: { ...ROW_13_OBSERVATION,
      cleanupVerified: false } } }), "malformed"],
    ["another platform", text({ ...RECORD, platform: "darwin" }), "malformed"],
    ["an extra key", text({ ...RECORD, override: true }), "malformed"],
    ["an extra evidence key", text({ ...RECORD, evidence: { ...EVIDENCE, extra: true } }), "malformed"],
    ["a missing field", text({ ...RECORD, evidence: { ...EVIDENCE, reparseSubstitutionRefused: undefined } }), "malformed"],
    ["a non-boolean field", text({ ...RECORD, evidence: { ...EVIDENCE, ownProxySucceeded: "true" } }), "malformed"],
    ["another arch", text({ ...RECORD, arch: "arm64" }), "wrong-arch"],
    ["another app version", text({ ...RECORD, appVersion: "0.0.1" }), "build-mismatch"],
    ["another launcher", text({ ...RECORD, launcherSha256: "0".repeat(64) }), "build-mismatch"],
    ["no payload", text({ ...RECORD, payload: undefined }), "malformed"],
    ["no observations digest", text({ ...RECORD, observationsSha256: undefined }), "malformed"],
    ["no inbound observation", text({ ...RECORD, observed: undefined }), "malformed"],
    ["an inbound observation with an extra field", text({ ...RECORD, observed: { ...RECORD.observed, inbound: { ...RECORD.observed.inbound, gated: true } } }), "malformed"],
    ["a payload digest that is not a digest", text({ ...RECORD, payload: { ...PAYLOAD, "app.asar": "relay" } }), "malformed"],
    ["no boot identity", text({ ...RECORD, payloadIdentity: undefined }), "malformed"],
    ["a boot identity naming other files", text({ ...RECORD, payloadIdentity: { ...IDENTITY, sizes: { "app.asar": 10 } } }), "malformed"],
    ["a negative size", text({ ...RECORD, payloadIdentity: { ...IDENTITY, sizes: { ...IDENTITY.sizes, "app.asar": -1 } } }), "malformed"],
    ["another archive header", text({ ...RECORD, payloadIdentity: { ...IDENTITY, asarHeaderSha256: "d".repeat(64) } }), "build-mismatch"],
    ["another file size", text({ ...RECORD, payloadIdentity: { ...IDENTITY, sizes: { ...IDENTITY.sizes, "app.asar": 11 } } }), "build-mismatch"],
    ["an extra payload file", text({ ...RECORD, payload: { ...PAYLOAD, "mxc/x64/extra.dll": "d".repeat(64) },
      payloadIdentity: { ...IDENTITY, sizes: { ...IDENTITY.sizes, "mxc/x64/extra.dll": 1 } } }), "build-mismatch"],
    ["a missing payload file", text({ ...RECORD, payload: { "app.asar": PAYLOAD["app.asar"] },
      payloadIdentity: { ...IDENTITY, sizes: { "app.asar": 10 } } }), "build-mismatch"],
    ["an empty payload", text({ ...RECORD, payload: {}, payloadIdentity: { ...IDENTITY, sizes: {} } }), "build-mismatch"],
  ])("refuses %s", (_label, input, reason) => {
    expect(parseMxcReleaseGateRecord(input, BUILD)).toEqual({ ok: false, reason });
  });
});

describe("release-gate record file", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ave-release-gate-record-")); });
  afterEach(async () => {
    host.resources = undefined;
    plainFs.rmSync(dir, { recursive: true, force: true });
    await cleanupTmpDir(dir);
  });

  const writeRecord = (resourcePath: string, value: string, arch = "x64") => {
    const path = join(resourcePath, "mxc-release-gate", `${arch}.json`);
    mkdirSync(join(resourcePath, "mxc-release-gate"), { recursive: true });
    writeFileSync(path, value);
    return path;
  };

  it("names the location inside the resources folder", () => {
    expect(mxcReleaseGateRecordPath("C:\\Program Files\\Ave\\resources", "x64", win32.join)).toBe("C:\\Program Files\\Ave\\resources\\mxc-release-gate\\x64.json");
    expect(mxcReleaseGateRecordPath(dir, "arm64")).toBe(join(dir, "mxc-release-gate", "arm64.json"));
  });

  it("reads a regular file", () => {
    expect(readMxcReleaseGateRecord(writeRecord(dir, text(RECORD)), BUILD)).toEqual({ ok: true, evidence: EVIDENCE });
  });

  it("reports a missing file, a directory and an oversized file", () => {
    expect(readMxcReleaseGateRecord(join(dir, "absent.json"), BUILD)).toEqual({ ok: false, reason: "missing" });
    mkdirSync(join(dir, "folder.json"));
    expect(readMxcReleaseGateRecord(join(dir, "folder.json"), BUILD)).toEqual({ ok: false, reason: "unreadable" });
    writeFileSync(join(dir, "large.json"), " ".repeat(1 << 20) + text(RECORD));
    expect(readMxcReleaseGateRecord(join(dir, "large.json"), BUILD)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("never reads through a link", (context) => {
    const target = writeRecord(join(dir, "real"), text(RECORD));
    const link = join(dir, "link.json");
    try { symlinkSync(target, link, "file"); } catch { context.skip(); }
    expect(readMxcReleaseGateRecord(link, BUILD)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("reads a record only from the native read's held handle, with no component of its path a reparse point", () => {
    const root = join(dir, "resources");
    const path = writeRecord(root, text(RECORD));
    expect(readMxcReleaseGateRecord(path, BUILD, fakeRead())).toEqual({ ok: true, evidence: EVIDENCE });
    expect(readMxcReleaseGateRecord(path, BUILD, fakeRead({ reparseAt: root }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, fakeRead({ reparseAt: dirname(path) }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, fakeRead({ reparseAt: path }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, () => { throw new Error("helper unavailable"); })).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, () => undefined)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("never reopens the record by name, so a substitution under the same file ID after the read changes nothing", () => {
    const path = writeRecord(join(dir, "resources"), text(RECORD));
    const before = lstatSync(path, { bigint: true }).ino;
    const substitute = () => writeFileSync(path, text({ ...RECORD, evidence: { ...EVIDENCE, noWorkerPort: false } }));
    expect(readMxcReleaseGateRecord(path, BUILD, fakeRead({ afterRead: substitute }))).toEqual({ ok: true, evidence: EVIDENCE });
    expect(lstatSync(path, { bigint: true }).ino).toBe(before);
  });

  it.runIf(process.platform === "win32").each([
    ["a UNC path", "\\\\server\\share\\resources\\mxc-release-gate\\x64.json"],
    ["a device-namespace UNC path", "\\\\?\\UNC\\server\\share\\resources\\mxc-release-gate\\x64.json"],
    ["a device-namespace drive path", "\\\\?\\C:\\Ave\\resources\\mxc-release-gate\\x64.json"],
    ["a relative path", "resources\\mxc-release-gate\\x64.json"],
  ])("refuses %s before any read", (_label, path) => {
    const read = vi.fn(fakeRead());
    expect(readMxcReleaseGateRecord(path, BUILD, read)).toEqual({ ok: false, reason: "unreadable" });
    expect(read).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("judges a drive-root install's root as its install root: refused under the real drive-root ACL, read under the installed one", async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const drive = `${process.env.SystemDrive ?? "C:"}\\`;
    const [root] = readWindowsDacls([drive], { access: true });
    expect(root?.dacl).toBeTruthy();
    expect(mxcReleaseGateWritableByOthers(root?.dacl, true)).toBe(true);
    const resources = join(dir, "resources");
    writeRecord(resources, text(RECORD));
    const resourcesPath = "C:\\resources";
    const local = (path: string) => path.replace("C:\\", `${dir}\\`);
    host.resources = { resourcePath: resourcesPath, isPackaged: true };
    const load = (dacls: Record<string, WindowsDacl>) => {
      const base = fakeRead({ dacls });
      return loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath },
        (path: string, folder?: boolean) => base(local(path), folder), PRODUCTION, measured);
    };
    expect(await load({})).toEqual({ ok: true, evidence: EVIDENCE });
    expect(await load({ [dir]: root?.dacl as WindowsDacl })).toEqual({ ok: false, reason: "foreign-writer" });
  });

  it.runIf(process.platform === "win32")("accepts the real Program Files folder natively, under its 8.3 spelling too", (context) => {
    const programFiles = process.env.ProgramFiles;
    if (programFiles === undefined) return context.skip();
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const short = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:ProgramFiles).ShortPath"], { encoding: "utf8", windowsHide: true }).stdout.trim();
    const [long, alias] = readWindowsDacls([programFiles, short], { access: true });
    expect(mxcReleaseGateWritableByOthers(long?.dacl, true)).toBe(false);
    if (short === "" || short.toLowerCase() === programFiles.toLowerCase()) return context.skip();
    expect(alias?.fileId).toBe(long?.fileId);
    expect(mxcReleaseGateWritableByOthers(alias?.dacl, true)).toBe(false);
  });

  it.runIf(process.platform === "win32")("reads a drive-root install", () => {
    const record = writeRecord(join(dir, "resources"), text(RECORD));
    const read = vi.fn((_path: string) => fakeRead()(record));
    expect(readMxcReleaseGateRecord("C:\\resources\\mxc-release-gate\\x64.json", BUILD, read)).toEqual({ ok: true, evidence: EVIDENCE });
    expect(read).toHaveBeenCalledWith("C:\\resources\\mxc-release-gate\\x64.json");
  });

  describe("writers other than SYSTEM, Administrators and TrustedInstaller", () => {
    const OTHER = USERS;
    const withAce = (ace: { type: number; flags: number; mask: number; sid: string | null }, owner = ADMINISTRATORS) => ({ ...OWNED, owner, aces: [...OWNED.aces, ace] });
    let install: string;
    let resources: string;
    let record: string;
    const load = (dacls: Record<string, WindowsDacl>) => {
      host.resources = { resourcePath: resources, isPackaged: true };
      return loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath: resources },
        fakeRead({ dacls }), PRODUCTION, measured);
    };
    beforeEach(() => {
      install = join(dir, "Ave");
      resources = join(install, "resources");
      record = writeRecord(resources, text(RECORD));
    });

    it("accepts the per-machine installed layout, with foreign read, deny and inherit-only entries, CREATOR OWNER's included", async () => {
      expect(await load({})).toEqual({ ok: true, evidence: EVIDENCE });
      const installed = { ...OWNED, owner: TRUSTED_INSTALLER, aces: [...OWNED.aces, { type: 1, flags: 0, mask: 0x1f01ff, sid: OTHER },
        { type: 0, flags: 0x0b, mask: 0x1f01ff, sid: USER }] };
      expect(await load({ [record]: installed, [dirname(record)]: installed, [resources]: installed, [install]: installed })).toEqual({ ok: true, evidence: EVIDENCE });
    });

    it("refuses a record the installing user can write or owns while the payload folders stay the installer's", async () => {
      expect(await load({ [record]: withAce(inheritedAce(0x1f01ff, USER, 0)) })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [record]: withAce(inheritedAce(0x2, USER, 0)) })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [record]: { ...OWNED, owner: USER } })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [dirname(record)]: withAce(inheritedAce(0x2, USER, 0)) })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [install]: { ...OWNED, owner: USER } })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [record]: withAce(inheritedAce(0x10000000, "S-1-3-0", 0x10)) })).toEqual({ ok: false, reason: "foreign-writer" });
    });

    it.each([
      ["the record grants write data", "record", 0x2],
      ["the record grants append", "record", 0x4],
      ["the record grants delete", "record", 0x10000],
      ["the record grants generic write", "record", 0x40000000],
      ["the record folder grants delete-child", "folder", 0x40],
      ["the record folder grants WRITE_DAC", "folder", 0x40000],
      ["the resources folder grants WRITE_OWNER", "resources", 0x80000],
      ["the install root grants generic all", "install", 0x10000000],
      ["the install root grants delete-child", "install", 0x40],
      ["the record grants write attributes", "record", 0x100],
      ["the record grants write extended attributes", "record", 0x10],
      ["the record folder grants add-file", "folder", 0x2],
      ["the record folder grants add-subdirectory", "folder", 0x4],
      ["the resources folder grants write attributes", "resources", 0x100],
      ["the resources folder grants write extended attributes", "resources", 0x10],
      ["the install root grants delete", "install", 0x10000],
      ["the install root grants generic write", "install", 0x40000000],
    ] as const)("refuses when %s to another principal", async (_label, where, mask) => {
      const at = { record, folder: dirname(record), resources, install }[where];
      expect(await load({ [at]: withAce({ type: 0, flags: 0, mask, sid: OTHER }) })).toEqual({ ok: false, reason: "foreign-writer" });
    });

    it("judges inherited entries like explicit ones and an inherit-only entry on the children it reaches", async () => {
      const inherited = withAce({ type: 0, flags: 0x10, mask: 0x2, sid: OTHER });
      expect(await load({ [dirname(record)]: inherited })).toEqual({ ok: false, reason: "foreign-writer" });
      const propagating = withAce({ type: 0, flags: 0x0b, mask: 0x40000000, sid: OTHER });
      expect(await load({ [install]: propagating })).toEqual({ ok: true, evidence: EVIDENCE });
      expect(await load({ [install]: propagating, [resources]: withAce({ type: 0, flags: 0x13, mask: 0x40000000, sid: OTHER }) }))
        .toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [install]: propagating, [resources]: withAce({ type: 0, flags: 0x10, mask: 0x40000000, sid: OTHER }) }))
        .toEqual({ ok: false, reason: "foreign-writer" });
    });

    it("refuses another owner, an unrestricted DACL and an entry type it cannot read", async () => {
      expect(await load({ [record]: { ...OWNED, owner: OTHER } })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [install]: { ...OWNED, owner: OTHER } })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [dirname(record)]: { ...OWNED, nullDacl: true, aces: [] } })).toEqual({ ok: false, reason: "foreign-writer" });
      expect(await load({ [resources]: withAce({ type: 9, flags: 0, mask: 0x1200a9, sid: OTHER }) })).toEqual({ ok: false, reason: "foreign-writer" });
    });

    it("refuses a resources folder read that is not the record's own ancestor", async () => {
      host.resources = { resourcePath: resources, isPackaged: true };
      const other = join(dir, "Other", "resources");
      mkdirSync(other, { recursive: true });
      const base = fakeRead();
      const read = (path: string, folder?: boolean) => base(folder === true ? other : path, folder);
      expect(await loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath: resources },
        read, PRODUCTION, measured)).toEqual({ ok: false, reason: "foreign-writer" });
    });
  });

  it.runIf(process.platform === "win32")("refuses a linked resources root and a junction at the record folder, natively, though the leaf ID matches", async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const packaged = (resourcesPath: string) => {
      host.resources = { resourcePath: resourcesPath, isPackaged: true };
      return loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION, measured);
    };
    const real = join(dir, "real");
    const record = writeRecord(real, text(RECORD));
    // The test folder is the standard user's own, so the unlinked record passes every reparse check and fails only at its writers.
    expect(await packaged(real)).toEqual({ ok: false, reason: "foreign-writer" });
    const linkedRoot = join(dir, "linked");
    symlinkSync(real, linkedRoot, "junction");
    expect(statSync(join(linkedRoot, "mxc-release-gate", "x64.json"), { bigint: true }).ino).toBe(statSync(record, { bigint: true }).ino);
    expect(await packaged(linkedRoot)).toEqual({ ok: false, reason: "unreadable" });
    const root = join(dir, "root");
    mkdirSync(root);
    symlinkSync(join(real, "mxc-release-gate"), join(root, "mxc-release-gate"), "junction");
    expect(await packaged(root)).toEqual({ ok: false, reason: "unreadable" });
  });

  it.runIf(process.platform === "win32")("judges every write right natively on the installed layout, and refuses the standard user's own install", async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const resourcesPath = join(dir, "Ave", "resources");
    const record = writeRecord(resourcesPath, text(RECORD));
    host.resources = { resourcePath: resourcesPath, isPackaged: true };
    const load = () => loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION, measured);
    expect(await load()).toEqual({ ok: false, reason: "foreign-writer" });
    // An administrator's default owner can be the group. Give this record an individual owner.
    const user = readWindowsDacls([record], { access: true })[0]?.currentUserSid;
    if (!user) throw new Error("no current user");
    icacls(record, "/grant", `*${user}:(WO)`);
    try { icacls(record, "/setowner", `*${user}`); }
    finally { icacls(record, "/remove:g", `*${user}`); }
    const restore = installedLayout(dir);
    try {
      expect(await load()).toEqual({ ok: false, reason: "foreign-writer" });
      const { dacl } = readWindowsDacls([record], { access: true })[0] ?? {};
      expect(dacl?.owner).toBe(user);
      expect(mxcReleaseGateWritableByOthers(dacl, false)).toBe(true);
      expect(judgeNatively(record, resourcesPath)).toEqual(NONE_WRITABLE);
      const install = dirname(resourcesPath);
      const grants = [
        [record, "W", ["record"]], [record, "WA", ["record"]], [record, "WEA", ["record"]],
        [dirname(record), "DC", ["folder"]], [dirname(record), "WD", ["folder"]], [dirname(record), "AD", ["folder"]],
        [resourcesPath, "WO", ["resources"]], [resourcesPath, "WA", ["resources"]],
        [install, "WDAC", ["install"]], [install, "WEA", ["install"]], [install, "DE", ["install"]],
        [install, "(OI)(CI)(IO)(W)", ["record", "folder", "resources"]],
      ] as const;
      for (const [path, rights, writable] of grants) {
        icacls(path, "/grant", `*${USERS}:${rights.startsWith("(") ? rights : `(${rights})`}`);
        expect(judgeNatively(record, resourcesPath), `${path} ${rights}`)
          .toEqual({ ...NONE_WRITABLE, ...Object.fromEntries(writable.map(where => [where, true])) });
        icacls(path, "/remove:g", `*${USERS}`);
        expect(judgeNatively(record, resourcesPath)).toEqual(NONE_WRITABLE);
      }
      icacls(install, "/deny", `*${USERS}:(WD)`);
      expect(judgeNatively(record, resourcesPath)).toEqual(NONE_WRITABLE);
      icacls(install, "/remove:d", `*${USERS}`);
    } finally {
      restore();
    }
  });

  it.runIf(process.platform === "win32" && existsSync(join(process.env.ProgramFiles ?? "", "Ave", "resources", "app.asar")))(
    "accepts the installed payload's own descriptors from a per-machine install on this host", () => {
      configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
      const resourcesPath = join(process.env.ProgramFiles ?? "", "Ave", "resources");
      const [asar] = readWindowsDacls([join(resourcesPath, "app.asar")], { parent: true, access: true });
      const [folder] = readWindowsDacls([resourcesPath], { parent: true, access: true });
      expect(mxcReleaseGateWritableByOthers(asar?.dacl, false)).toBe(false);
      expect(mxcReleaseGateWritableByOthers(folder?.dacl, true)).toBe(false);
      expect(mxcReleaseGateWritableByOthers(folder?.parent, true)).toBe(false);
    });

  it.runIf(process.platform === "win32")("refuses a linked record leaf natively", async (context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const real = writeRecord(join(dir, "real"), text(RECORD));
    const resourcesPath = join(dir, "leaf");
    mkdirSync(join(resourcesPath, "mxc-release-gate"), { recursive: true });
    try { symlinkSync(real, join(resourcesPath, "mxc-release-gate", "x64.json"), "file"); } catch { context.skip(); }
    host.resources = { resourcePath: resourcesPath, isPackaged: true };
    expect(await loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION, measured))
      .toEqual({ ok: false, reason: "unreadable" });
  });

  it("gives this test process no evidence", async () => {
    expect(await loadPackagedMxcReleaseGateRecord()).toEqual({ ok: false, reason: "ineligible-runtime" });
  });

  it("refuses test runtimes and a resources-folder override even with packaged facts and a valid record", async () => {
    writeRecord(dir, text(RECORD));
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    host.resources = { resourcePath: dir, isPackaged: true };
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: true, evidence: EVIDENCE });
    // A stale ambient marker the entry did not capture does not suppress production.
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), { ...PRODUCTION, env: { VITEST: "true", NODE_ENV: "test" } }, measured))
      .toEqual({ ok: true, evidence: EVIDENCE });
    for (const runtime of [
      { ...PRODUCTION, testRunner: true },
      { ...PRODUCTION, identity: undefined },
      { ...PRODUCTION, identity: { ...LAUNCHED, harness: true } },
      { ...PRODUCTION, identity: { ...LAUNCHED, resourcesOverride: true } },
      { ...PRODUCTION, env: { AVE_RESOURCES_DIR: dir } },
    ]) expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), runtime, measured)).toEqual({ ok: false, reason: "ineligible-runtime" });
    expect(await loadPackagedMxcReleaseGateRecord({ ...packaged, defaultApp: true }, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
  });

  it("loads only for a packaged Windows process whose host resources are its own resources folder", async () => {
    writeRecord(dir, text(RECORD));
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    host.resources = { resourcePath: dir, isPackaged: true };
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: true, evidence: EVIDENCE });

    expect(await loadPackagedMxcReleaseGateRecord({ ...packaged, platform: "linux" }, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
    expect(await loadPackagedMxcReleaseGateRecord({ ...packaged, defaultApp: true }, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
    expect(await loadPackagedMxcReleaseGateRecord({ ...packaged, versions: {} }, fakeRead(), PRODUCTION, measured))
      .toEqual({ ok: false, reason: "not-packaged" });
    expect(await loadPackagedMxcReleaseGateRecord({ ...packaged, arch: "ia32" }, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = { resourcePath: dir, isPackaged: false };
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = { resourcePath: join(dir, "elsewhere"), isPackaged: true };
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = undefined;
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "not-packaged" });
  });

  it("refuses a record for the other architecture", async () => {
    writeRecord(dir, text(RECORD), "arm64");
    host.resources = { resourcePath: dir, isPackaged: true };
    const packaged = { platform: "win32", arch: "arm64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measured)).toEqual({ ok: false, reason: "wrong-arch" });
  });

  it("enables only the package the record was measured on", async () => {
    const { files, trees } = mxcReleasePayloadRoots("x64");
    for (const relative of [...files, ...trees.map(tree => `${tree}/index.js`)]) {
      const file = join(dir, ...relative.split("/"));
      mkdirSync(dirname(file), { recursive: true });
      plainFs.writeFileSync(file, relative === "app.asar" ? asarFixture("relay.js") : `bytes of ${relative}`);
    }
    const payload = await measureMxcReleasePayload(dir, "x64");
    writeRecord(dir, text({ ...RECORD, payload, payloadIdentity: await measureMxcReleasePayloadIdentity(dir, "x64") }));
    host.resources = { resourcePath: dir, isPackaged: true };
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    const load = () => loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION);
    const admitted = { ok: true, evidence: EVIDENCE, bootstrapSha256: payload["windows-job/x64/ave-job.exe"] };
    expect(await load()).toEqual(admitted);
    plainFs.writeFileSync(join(dir, "app.asar"), asarFixture("other-relay.js"));
    expect(await load()).toEqual({ ok: false, reason: "build-mismatch" });
    plainFs.writeFileSync(join(dir, "app.asar"), asarFixture("relay.js"));
    writeFileSync(join(dir, "app.asar.unpacked", "node_modules", "koffi", "planted.node"), "planted");
    expect(await load()).toEqual({ ok: false, reason: "build-mismatch" });
    rmSync(join(dir, "app.asar.unpacked", "node_modules", "koffi", "planted.node"));
    // Boot reads sizes and the archive header only: a same-size byte change passes here and is caught by the full
    // comparison after packaging and at installer re-verify.
    plainFs.writeFileSync(join(dir, "mxc", "x64", "wxc-exec.exe"), "BYTES of mxc/x64/wxc-exec.exe");
    expect(await load()).toEqual(admitted);
    rmSync(join(dir, "app.asar.unpacked", "node_modules", "koffi"), { recursive: true });
    expect(await load()).toEqual({ ok: false, reason: "unreadable" });
  });

  it("measures nothing when there is no record", async () => {
    host.resources = { resourcePath: dir, isPackaged: true };
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    const measure = vi.fn(measured);
    expect(await loadPackagedMxcReleaseGateRecord(packaged, fakeRead(), PRODUCTION, measure)).toEqual({ ok: false, reason: "missing" });
    expect(measure).not.toHaveBeenCalled();
  });
});
