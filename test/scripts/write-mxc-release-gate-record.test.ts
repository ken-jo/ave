import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../src/__tests__/support/tmp-dir-teardown.js";
import { pinnedLauncherSha256 } from "../../src/permissions/mxc-launcher.js";
import { parseMxcReleaseGateRecord, readMxcReleaseGateRecord } from "../../src/permissions/mxc-release-gate-record.js";
import {
  buildMxcReleaseGateRecord,
  MXC_RELEASE_GATE_FIELDS,
  mxcReleaseGateRecordFile,
  parseArguments,
  writeMxcReleaseGateRecord,
} from "../../scripts/write-mxc-release-gate-record.mjs";

// The packager's per-arch macro, spelled out so it is not read as a template literal.
const ARCH_MACRO = "$" + "{arch}";
const OBSERVED = Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map(field => [field, true]));
const build = (arch: "x64" | "arm64", appVersion = "1.2.3") => ({ appVersion, arch, launcherSha256: pinnedLauncherSha256(`win32-${arch}`) });

describe("release-gate record producer", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(cleanupTmpDir)); });

  it.each(["x64", "arm64"] as const)("writes a %s record the boot loader accepts", arch => {
    const record = buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch, observations: OBSERVED });
    expect(parseMxcReleaseGateRecord(JSON.stringify(record), build(arch))).toEqual({ ok: true, evidence: OBSERVED });
  });

  it.each([
    ["a false observation", { ...OBSERVED, noWorkerPort: false }, "did not observe noWorkerPort"],
    ["a missing observation", { ...OBSERVED, reparseSubstitutionRefused: undefined }, "did not observe reparseSubstitutionRefused"],
    ["a truthy non-boolean", { ...OBSERVED, ownProxySucceeded: "true" }, "did not observe ownProxySucceeded"],
    ["an unknown observation", { ...OBSERVED, extra: true }, "Unknown release-gate observation: extra"],
    ["no observations", null, "must be an object"],
    ["a list", [OBSERVED], "must be an object"],
  ])("writes nothing for %s", (_label, observations, message) => {
    expect(() => buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "x64", observations })).toThrow(message);
  });

  it("refuses an unknown architecture, a malformed version and a missing launcher pin", () => {
    expect(() => buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "ia32", observations: OBSERVED })).toThrow("architecture");
    expect(() => buildMxcReleaseGateRecord({ appVersion: "unknown", arch: "x64", observations: OBSERVED })).toThrow("version");
    expect(() => buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "x64", observations: OBSERVED, pins: { targets: {} } })).toThrow("launcher pin");
  });

  it("binds the record to the checkout's version and writes it where the Windows package collects it", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-release-gate-producer-"));
    dirs.push(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ave", version: "2.0.0" }));
    const observationsFile = join(root, "observations.json");
    writeFileSync(observationsFile, JSON.stringify(OBSERVED));
    const file = writeMxcReleaseGateRecord({ root, arch: "x64", observationsFile });
    expect(file).toBe(mxcReleaseGateRecordFile(root, "x64"));
    expect(file).toBe(join(root, "resources", "mxc-release-gate", "x64.json"));
    expect(readMxcReleaseGateRecord(file, build("x64", "2.0.0"))).toEqual({ ok: true, evidence: OBSERVED });
    expect(readMxcReleaseGateRecord(file, build("x64", "2.0.1"))).toEqual({ ok: false, reason: "build-mismatch" });
  });

  it("takes exactly an architecture and an observations file", () => {
    expect(parseArguments(["--arch", "x64", "--observations", "gate.json"])).toMatchObject({ arch: "x64" });
    expect(() => parseArguments(["--arch", "x64"])).toThrow("Usage");
    expect(() => parseArguments(["--observations", "gate.json", "--arch", "x64"])).toThrow("Usage");
  });

  it("ships the record in the Windows package beside the other per-arch resources", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { build: { win: { extraResources: { from: string; to: string }[] } } };
    expect(pkg.build.win.extraResources).toContainEqual({ from: `resources/mxc-release-gate/${ARCH_MACRO}.json`, to: `mxc-release-gate/${ARCH_MACRO}.json` });
  });
});
