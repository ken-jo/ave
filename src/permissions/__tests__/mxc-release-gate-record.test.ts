import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import type { WindowsPathFacts } from "../../shared/windows-path-facts.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { pinnedLauncherSha256 } from "../mxc-launcher.js";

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
const BUILD = { appVersion: getAveAppVersion(), arch: "x64", launcherSha256: pinnedLauncherSha256("win32-x64") };
const RECORD = { schema: 1, platform: "win32", ...BUILD, evidence: EVIDENCE };
const text = (value: unknown) => JSON.stringify(value);
const JUNCTION = 0xa0000003;
const PRODUCTION = { env: {}, testRunner: false };

/** Facts the native pin would report: the record's identity, with an optional reparse tag on one named component. */
function fakePin(options: { reparseAt?: string; identityOf?: string } = {}) {
  return (path: string): WindowsPathFacts => {
    const component = (at: string, directory: boolean) => {
      const stats = lstatSync(directory ? at : options.identityOf ?? at, { bigint: true });
      const reparseTag = options.reparseAt === at ? JUNCTION : 0;
      return { exists: true, canonical: at, volumeSerial: String(stats.dev), fileId: String(stats.ino), volumeSerialNumber: String(stats.dev),
        fileIndex: String(stats.ino), changeTime: null, attributes: reparseTag === 0 ? 0 : 0x400, reparseTag, directory, reparseTarget: null };
    };
    const ancestors = [dirname(dirname(dirname(path))), dirname(dirname(path)), dirname(path)].map(at => component(at, true));
    return { ...component(path, false), ancestors };
  };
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
    ["a later schema", text({ ...RECORD, schema: 2 }), "wrong-schema"],
    ["a string schema", text({ ...RECORD, schema: "1" }), "wrong-schema"],
    ["another platform", text({ ...RECORD, platform: "darwin" }), "malformed"],
    ["an extra key", text({ ...RECORD, override: true }), "malformed"],
    ["an extra evidence key", text({ ...RECORD, evidence: { ...EVIDENCE, extra: true } }), "malformed"],
    ["a missing field", text({ ...RECORD, evidence: { ...EVIDENCE, reparseSubstitutionRefused: undefined } }), "malformed"],
    ["a non-boolean field", text({ ...RECORD, evidence: { ...EVIDENCE, ownProxySucceeded: "true" } }), "malformed"],
    ["another arch", text({ ...RECORD, arch: "arm64" }), "wrong-arch"],
    ["another app version", text({ ...RECORD, appVersion: "0.0.1" }), "build-mismatch"],
    ["another launcher", text({ ...RECORD, launcherSha256: "0".repeat(64) }), "build-mismatch"],
  ])("refuses %s", (_label, input, reason) => {
    expect(parseMxcReleaseGateRecord(input, BUILD)).toEqual({ ok: false, reason });
  });
});

describe("release-gate record file", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ave-release-gate-record-")); });
  afterEach(async () => {
    host.resources = undefined;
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
    writeFileSync(join(dir, "large.json"), " ".repeat(5000) + text(RECORD));
    expect(readMxcReleaseGateRecord(join(dir, "large.json"), BUILD)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("never reads through a link", (context) => {
    const target = writeRecord(join(dir, "real"), text(RECORD));
    const link = join(dir, "link.json");
    try { symlinkSync(target, link, "file"); } catch { context.skip(); }
    expect(readMxcReleaseGateRecord(link, BUILD)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("reads a record only when no component of its path is a reparse point and the opened file is the pinned one", () => {
    const root = join(dir, "resources");
    const path = writeRecord(root, text(RECORD));
    expect(readMxcReleaseGateRecord(path, BUILD, fakePin(), PRODUCTION)).toEqual({ ok: true, evidence: EVIDENCE });
    expect(readMxcReleaseGateRecord(path, BUILD, fakePin({ reparseAt: root }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, fakePin({ reparseAt: dirname(path) }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, fakePin({ reparseAt: path }))).toEqual({ ok: false, reason: "unreadable" });
    const other = writeRecord(join(dir, "other"), text(RECORD));
    expect(readMxcReleaseGateRecord(path, BUILD, fakePin({ identityOf: other }))).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, () => { throw new Error("helper unavailable"); })).toEqual({ ok: false, reason: "unreadable" });
    expect(readMxcReleaseGateRecord(path, BUILD, () => undefined)).toEqual({ ok: false, reason: "unreadable" });
  });

  it.runIf(process.platform === "win32")("refuses a linked resources root and a junction at the record folder, natively", () => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    const packaged = (resourcesPath: string) => {
      host.resources = { resourcePath: resourcesPath, isPackaged: true };
      return loadPackagedMxcReleaseGateRecord({ platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, resourcesPath }, undefined, PRODUCTION);
    };
    const real = join(dir, "real");
    writeRecord(real, text(RECORD));
    expect(packaged(real)).toEqual({ ok: true, evidence: EVIDENCE });
    const linkedRoot = join(dir, "linked");
    symlinkSync(real, linkedRoot, "junction");
    expect(packaged(linkedRoot)).toEqual({ ok: false, reason: "unreadable" });
    const root = join(dir, "root");
    mkdirSync(root);
    symlinkSync(join(real, "mxc-release-gate"), join(root, "mxc-release-gate"), "junction");
    expect(packaged(root)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("gives this test process no evidence", () => {
    expect(loadPackagedMxcReleaseGateRecord()).toEqual({ ok: false, reason: "ineligible-runtime" });
  });

  it("refuses test runtimes and a resources-folder override even with packaged facts and a valid record", () => {
    writeRecord(dir, text(RECORD));
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    host.resources = { resourcePath: dir, isPackaged: true };
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: true, evidence: EVIDENCE });
    for (const runtime of [
      { env: {}, testRunner: true },
      { env: { VITEST: "true" }, testRunner: false },
      { env: { NODE_ENV: "test" }, testRunner: false },
      { env: { AVE_E2E: "1" }, testRunner: false },
      { env: { AVE_RESOURCES_DIR: dir }, testRunner: false },
    ]) expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), runtime)).toEqual({ ok: false, reason: "ineligible-runtime" });
    expect(loadPackagedMxcReleaseGateRecord({ ...packaged, defaultApp: true }, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
  });

  it("loads only for a packaged Windows process whose host resources are its own resources folder", () => {
    writeRecord(dir, text(RECORD));
    const packaged = { platform: "win32", arch: "x64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    host.resources = { resourcePath: dir, isPackaged: true };
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: true, evidence: EVIDENCE });

    expect(loadPackagedMxcReleaseGateRecord({ ...packaged, platform: "linux" }, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
    expect(loadPackagedMxcReleaseGateRecord({ ...packaged, defaultApp: true }, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
    expect(loadPackagedMxcReleaseGateRecord({ ...packaged, versions: {} }, fakePin(), PRODUCTION))
      .toEqual({ ok: false, reason: "not-packaged" });
    expect(loadPackagedMxcReleaseGateRecord({ ...packaged, arch: "ia32" }, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = { resourcePath: dir, isPackaged: false };
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = { resourcePath: join(dir, "elsewhere"), isPackaged: true };
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
    host.resources = undefined;
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "not-packaged" });
  });

  it("refuses a record for the other architecture", () => {
    writeRecord(dir, text(RECORD), "arm64");
    host.resources = { resourcePath: dir, isPackaged: true };
    const packaged = { platform: "win32", arch: "arm64", versions: { electron: "45.3.4" }, defaultApp: undefined, resourcesPath: dir } as const;
    expect(loadPackagedMxcReleaseGateRecord(packaged, fakePin(), PRODUCTION)).toEqual({ ok: false, reason: "wrong-arch" });
  });
});
