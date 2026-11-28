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
const RECORD = { schema: 3, platform: "win32", ...BUILD, payload: PAYLOAD, observationsSha256: "c".repeat(64), evidence: EVIDENCE };
const measured = async () => IDENTITY;
const text = (value: unknown) => JSON.stringify(value);
const JUNCTION = 0xa0000003;
const LAUNCHED = { harness: false, resourcesOverride: false } as const;
const PRODUCTION = { identity: LAUNCHED, env: {}, testRunner: false };

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");

const USER = "S-1-5-21-1000-1000-1000-1001";
const OWNED = { identity: { volumeSerial: "0x0000000000000001", fileId: "0x00000000000000000000000000000001" }, owner: USER,
  protected: true, nullDacl: false, aces: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: USER }] };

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

/** Replaces the test folder's inherited entries with full control for the user, SYSTEM and Administrators only, as a
 * per-user install folder has. */
function protectOwnerOnly(path: string): void {
  const user = readWindowsDacls([path], { access: true })[0]?.currentUserSid;
  if (user === undefined) throw new Error("no current user");
  icacls(path, "/inheritance:r", "/grant:r", `*${user}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F");
}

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
    ["a later schema", text({ ...RECORD, schema: 4 }), "wrong-schema"],
    ["a string schema", text({ ...RECORD, schema: "3" }), "wrong-schema"],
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

  it.runIf(process.platform === "win32")("reads a drive-root install", () => {
    const record = writeRecord(join(dir, "resources"), text(RECORD));
    const read = vi.fn((_path: string) => fakeRead()(record));
    expect(readMxcReleaseGateRecord("C:\\resources\\mxc-release-gate\\x64.json", BUILD, read)).toEqual({ ok: true, evidence: EVIDENCE });
    expect(read).toHaveBeenCalledWith("C:\\resources\\mxc-release-gate\\x64.json");
  });

  describe("writers other than the user, SYSTEM and Administrators", () => {
    const OTHER = "S-1-5-32-545";
    const withAce = (ace: { type: number; flags: number; mask: number; sid: string | null }, owner = USER) => ({ ...OWNED, owner, aces: [...OWNED.aces, ace] });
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

    it("accepts an install only the user, SYSTEM and Administrators can write, with foreign read and denied or inherit-only entries", async () => {
      expect(await load({})).toEqual({ ok: true, evidence: EVIDENCE });
      const trusted = { ...OWNED, owner: "S-1-5-32-544", aces: [...OWNED.aces, { type: 0, flags: 0, mask: 0x1f01ff, sid: "S-1-5-18" },
        { type: 0, flags: 0, mask: 0x1f01ff, sid: "S-1-5-32-544" }, { type: 0, flags: 0, mask: 0x1200a9, sid: OTHER },
        { type: 1, flags: 0, mask: 0x1f01ff, sid: OTHER }, { type: 0, flags: 0x0b, mask: 0x1f01ff, sid: OTHER }] };
      expect(await load({ [record]: trusted, [dirname(record)]: trusted, [resources]: trusted, [install]: trusted })).toEqual({ ok: true, evidence: EVIDENCE });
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
    protectOwnerOnly(dir);
    const packaged = (resourcesPath: string) => {
      host.resources = { resourcePath: resourcesPath, isPackaged: true };
      return loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION, measured);
    };
    const real = join(dir, "real");
    const record = writeRecord(real, text(RECORD));
    expect(await packaged(real)).toEqual({ ok: true, evidence: EVIDENCE });
    const linkedRoot = join(dir, "linked");
    symlinkSync(real, linkedRoot, "junction");
    expect(statSync(join(linkedRoot, "mxc-release-gate", "x64.json"), { bigint: true }).ino).toBe(statSync(record, { bigint: true }).ino);
    expect(await packaged(linkedRoot)).toEqual({ ok: false, reason: "unreadable" });
    const root = join(dir, "root");
    mkdirSync(root);
    symlinkSync(join(real, "mxc-release-gate"), join(root, "mxc-release-gate"), "junction");
    expect(await packaged(root)).toEqual({ ok: false, reason: "unreadable" });
  });

  it.runIf(process.platform === "win32")("refuses a record whose real ACL lets another principal write it, its folder or the install root", async () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    protectOwnerOnly(dir);
    const resourcesPath = join(dir, "Ave", "resources");
    const record = writeRecord(resourcesPath, text(RECORD));
    host.resources = { resourcePath: resourcesPath, isPackaged: true };
    const load = () => loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION, measured);
    expect(await load()).toEqual({ ok: true, evidence: EVIDENCE });
    const grants = [
      [record, "W"], [record, "WA"], [record, "WEA"], [dirname(record), "DC"], [dirname(record), "WD"], [dirname(record), "AD"],
      [resourcesPath, "WO"], [resourcesPath, "WA"], [dirname(resourcesPath), "WDAC"], [dirname(resourcesPath), "WEA"], [dirname(resourcesPath), "DE"],
      [dirname(resourcesPath), "(OI)(CI)(IO)(W)"],
    ] as const;
    for (const [path, rights] of grants) {
      icacls(path, "/grant", `*S-1-5-32-545:${rights.startsWith("(") ? rights : `(${rights})`}`);
      expect(await load(), `${path} ${rights}`).toEqual({ ok: false, reason: "foreign-writer" });
      icacls(path, "/remove:g", "*S-1-5-32-545");
      expect(await load()).toEqual({ ok: true, evidence: EVIDENCE });
    }
    icacls(dirname(resourcesPath), "/grant", "*S-1-5-32-545:(OI)(CI)(IO)(RX)", "/deny", "*S-1-5-32-545:(WD)");
    expect(await load()).toEqual({ ok: true, evidence: EVIDENCE });
    icacls(dirname(resourcesPath), "/remove:g", "*S-1-5-32-545", "/remove:d", "*S-1-5-32-545");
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
    expect(await load()).toEqual({ ok: true, evidence: EVIDENCE });
    plainFs.writeFileSync(join(dir, "app.asar"), asarFixture("other-relay.js"));
    expect(await load()).toEqual({ ok: false, reason: "build-mismatch" });
    plainFs.writeFileSync(join(dir, "app.asar"), asarFixture("relay.js"));
    writeFileSync(join(dir, "app.asar.unpacked", "node_modules", "koffi", "planted.node"), "planted");
    expect(await load()).toEqual({ ok: false, reason: "build-mismatch" });
    rmSync(join(dir, "app.asar.unpacked", "node_modules", "koffi", "planted.node"));
    // Boot reads sizes and the archive header only: a same-size byte change passes here and is caught by the full
    // comparison after packaging and at installer re-verify.
    plainFs.writeFileSync(join(dir, "mxc", "x64", "wxc-exec.exe"), "BYTES of mxc/x64/wxc-exec.exe");
    expect(await load()).toEqual({ ok: true, evidence: EVIDENCE });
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
