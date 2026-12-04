import { MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_PROBE, MXC_RELEASE_GATE_ROWS } from "../../scripts/lib/mxc-release-gate-probe-contract.mjs";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { passingPackagedObservations } from "../../src/__tests__/support/mxc-release-gate-receipts.js";
import { asarFixture } from "../../src/__tests__/support/asar-fixture.js";
import { cleanupTmpDir } from "../../src/__tests__/support/tmp-dir-teardown.js";
import { pinnedLauncherSha256 } from "../../src/permissions/mxc-launcher.js";
import type { MxcExtensionReleaseGateEvidence } from "../../src/permissions/mxc-extension-readiness.js";
import { readMxcReleaseGateObserved, readMxcReleaseGateRecordShape } from "../../scripts/lib/mxc-release-gate-record-format.mjs";
import { parseMxcReleaseGateRecord, readMxcReleaseGateRecord } from "../../src/permissions/mxc-release-gate-record.js";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadRoots, mxcReleasePayloadSha256 } from "../../scripts/lib/mxc-release-payload.mjs";
import {
  buildMxcReleaseGateRecord,
  mxcReleaseGateRecordFile,
  parseArguments,
  writeMxcReleaseGateRecord,
} from "../../scripts/write-mxc-release-gate-record.mjs";

// The packager's per-arch macro, spelled out so it is not read as a template literal.
const ARCH_MACRO = "$" + "{arch}";
const OBSERVED = Object.fromEntries(MXC_RELEASE_GATE_FIELDS.map(field => [field, true]));
const PAYLOAD_A = { "app.asar": "a".repeat(64), "mxc/x64/wxc-exec.exe": "b".repeat(64) };
const PAYLOAD_B = { ...PAYLOAD_A, "app.asar": "c".repeat(64) };
const IDENTITY_A = { asarHeaderSha256: "d".repeat(64), sizes: { "app.asar": 10, "mxc/x64/wxc-exec.exe": 20 } };
const IDENTITY_B = { ...IDENTITY_A, asarHeaderSha256: "e".repeat(64) };
const ROWS = passingPackagedObservations(PAYLOAD_A);
const RELEASE_ROWS = ROWS.filter(({ receipts }) => receipts !== undefined);
const releaseObservations = readMxcReleaseGateObserved(Object.assign({}, ...RELEASE_ROWS.map((row) => row.observed)));
if (!releaseObservations) throw new Error("Missing observations in the release-gate test receipt");
const ROW_13_OBSERVATION = releaseObservations.row13;
const probeOutput = (payload: Record<string, string>, arch = "x64", overrides: Record<string, unknown> = {}) => ({
  probe: MXC_RELEASE_GATE_PROBE, verdict: "measured", nativeVerified: true, cleanupVerified: true,
  runtime: { arch }, payload, payloadAfter: payload, observations: passingPackagedObservations(payload), ...overrides,
});
const build = (arch: "x64" | "arm64", payload: Record<string, string>, appVersion = "1.2.3", payloadIdentity: { asarHeaderSha256: string; sizes: Record<string, number> } = IDENTITY_A) =>
  ({ appVersion, arch, launcherSha256: pinnedLauncherSha256(`win32-${arch}`), payload, payloadIdentity });

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");

function writePackage(resources: string, arch: string): void {
  const { files, trees } = mxcReleasePayloadRoots(arch);
  for (const relative of [...files, ...trees.map(tree => `${tree}/index.js`)]) {
    const file = join(resources, ...relative.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    plainFs.writeFileSync(file, relative === "app.asar" ? asarFixture("relay.js") : `bytes of ${relative}`);
  }
}

describe("release-gate record producer", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs) plainFs.rmSync(dir, { recursive: true, force: true });
    await Promise.all(dirs.splice(0).map(cleanupTmpDir));
  });

  it("keeps the probe fields, readiness type and runtime record schema in parity", () => {
    const parity: Record<keyof MxcExtensionReleaseGateEvidence, true> = Object.fromEntries(
      MXC_RELEASE_GATE_FIELDS.map((field) => [field, true]),
    ) as Record<(typeof MXC_RELEASE_GATE_FIELDS)[number], true>;
    const probeFields: Record<(typeof MXC_RELEASE_GATE_FIELDS)[number], true> = parity;
    const record = buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "x64", probeOutput: probeOutput(PAYLOAD_A), payload: PAYLOAD_A, identity: IDENTITY_A });
    expect(readMxcReleaseGateRecordShape(JSON.stringify({ ...record, evidence: probeFields })).ok).toBe(true);
    expect(new Set(Object.values(MXC_RELEASE_GATE_ROWS)).size).toBe(MXC_RELEASE_GATE_FIELDS.length);
  });

  it.each(["x64", "arm64"] as const)("writes a %s record the boot loader accepts for the measured package only", arch => {
    const record = buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch, probeOutput: probeOutput(PAYLOAD_A, arch), payload: PAYLOAD_A, identity: IDENTITY_A });
    expect(record.observationsSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(record.observed).toEqual({ inbound: { listening: true, hostConnected: false, accepted: 0 }, row13: ROW_13_OBSERVATION });
    expect(parseMxcReleaseGateRecord(JSON.stringify(record), build(arch, PAYLOAD_A))).toEqual({ ok: true, evidence: OBSERVED });
    expect(parseMxcReleaseGateRecord(JSON.stringify(record), build(arch, PAYLOAD_B))).toEqual({ ok: false, reason: "build-mismatch" });
    expect(parseMxcReleaseGateRecord(JSON.stringify(record), { ...build(arch, PAYLOAD_A), payload: undefined })).toEqual({ ok: true, evidence: OBSERVED });
    expect(parseMxcReleaseGateRecord(JSON.stringify(record), { ...build(arch, PAYLOAD_A, "1.2.3", IDENTITY_B), payload: undefined }))
      .toEqual({ ok: false, reason: "build-mismatch" });
  });

  it.each(["mappedImage", "processObservations"])("refuses a passing summary without raw %s evidence", (field) => {
    const observations = passingPackagedObservations(PAYLOAD_A);
    const row13 = observations.find((row) => row.name === MXC_RELEASE_GATE_ROWS.reparseSubstitutionRefused);
    const executable = row13?.receipts?.reparse.attempts.executable;
    expect(executable).toHaveProperty(field);
    delete executable?.[field];
    expect(row13?.passed).toBe(true);
    expect(() => buildMxcReleaseGateRecord({
      appVersion: "1.2.3", arch: "x64", probeOutput: probeOutput(PAYLOAD_A, "x64", { observations }), payload: PAYLOAD_A, identity: IDENTITY_A,
    })).toThrow("raw observations");
  });

  it("refuses a passing proxy summary without the raw connection arrivals", () => {
    const observations = passingPackagedObservations(PAYLOAD_A);
    const proxy = observations.find((row) => row.name === MXC_RELEASE_GATE_ROWS.ownProxySucceeded);
    expect(proxy?.passed).toBe(true);
    proxy?.receipts?.arrivals.httpA.splice(0);
    expect(() => buildMxcReleaseGateRecord({
      appVersion: "1.2.3", arch: "x64", probeOutput: probeOutput(PAYLOAD_A, "x64", { observations }), payload: PAYLOAD_A, identity: IDENTITY_A,
    })).toThrow("raw observations did not prove ownProxySucceeded");
  });

  it.each([
    ["missing mapped-image observation", { ...ROW_13_OBSERVATION, control: undefined }],
    ["mismatched mapped-image identity", { ...ROW_13_OBSERVATION, boundary: { ...ROW_13_OBSERVATION.boundary, identity: "b".repeat(48) } }],
    ["unverified Row 13 cleanup", { ...ROW_13_OBSERVATION, cleanupVerified: false }],
  ])("refuses a passing Row 13 with %s", (_label, row13) => {
    const observations = ROWS.map(row => row.name === MXC_RELEASE_GATE_ROWS.reparseSubstitutionRefused
      ? { ...row, observed: { row13 } } : row);
    const output = probeOutput(PAYLOAD_A, "x64", { observations });
    expect(() => buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "x64", probeOutput: output, payload: PAYLOAD_A, identity: IDENTITY_A }))
      .toThrow("invalid inbound or Row 13 observations");
  });

  it.each([
    ["bare booleans", OBSERVED, "not from the packaged probe"],
    ["no output", null, "must be an object"],
    ["a list", [OBSERVED], "must be an object"],
    ["another probe", probeOutput(PAYLOAD_A, "x64", { probe: "egress-policy" }), "not from the packaged probe"],
    ["an inconclusive run", probeOutput(PAYLOAD_A, "x64", { verdict: "inconclusive" }), "did not measure"],
    ["an unverified run", probeOutput(PAYLOAD_A, "x64", { nativeVerified: false }), "did not measure"],
    ["an unverified cleanup", probeOutput(PAYLOAD_A, "x64", { cleanupVerified: false }), "did not measure"],
    ["a run on another architecture", probeOutput(PAYLOAD_A, "arm64"), "another architecture"],
    ["a failed row", probeOutput(PAYLOAD_A, "x64", { observations: ROWS.map(row => row.name === MXC_RELEASE_GATE_ROWS.noWorkerPort ? { ...row, passed: false } : row) }), "did not observe noWorkerPort"],
    ["a missing row", probeOutput(PAYLOAD_A, "x64", { observations: ROWS.filter(row => row.name !== MXC_RELEASE_GATE_ROWS.reparseSubstitutionRefused) }), "did not observe reparseSubstitutionRefused"],
    ["a direct-egress row without its inbound observation", probeOutput(PAYLOAD_A, "x64", { observations: ROWS.map(row => row.name === MXC_RELEASE_GATE_ROWS.directEgressRefused ? { name: row.name, passed: true } : row) }), "invalid inbound or Row 13 observations"],
    ["a malformed inbound observation", probeOutput(PAYLOAD_A, "x64", { observations: ROWS.map(row => row.name === MXC_RELEASE_GATE_ROWS.directEgressRefused ? { ...row, observed: { inbound: { listening: "yes" } } } : row) }), "invalid inbound or Row 13 observations"],
    ["a repeated row", probeOutput(PAYLOAD_A, "x64", { observations: [...ROWS, ROWS[0]] }), "did not observe ownProxySucceeded"],
    ["only the packaged process rows", probeOutput(PAYLOAD_A, "x64", { observations: ROWS.slice(6) }), "did not observe ownProxySucceeded"],
    ["only release-gate rows", probeOutput(PAYLOAD_A, "x64", { observations: RELEASE_ROWS }), "every required observation"],
    ["a missing post-probe payload", probeOutput(PAYLOAD_A, "x64", { payloadAfter: undefined }), "another payload"],
    ["a changed post-probe payload", probeOutput(PAYLOAD_A, "x64", { payloadAfter: PAYLOAD_B }), "another payload"],
    ["a run that named no payload", probeOutput(PAYLOAD_A, "x64", { payload: undefined }), "another payload"],
    ["a run against another package", probeOutput(PAYLOAD_B), "another payload"],
  ])("writes nothing for %s", (_label, output, message) => {
    expect(() => buildMxcReleaseGateRecord({ appVersion: "1.2.3", arch: "x64", probeOutput: output, payload: PAYLOAD_A, identity: IDENTITY_A })).toThrow(message);
  });

  it("refuses an unknown architecture, a malformed version, a missing launcher pin, an empty payload and an identity of other files", () => {
    const input = { appVersion: "1.2.3", arch: "x64", probeOutput: probeOutput(PAYLOAD_A), payload: PAYLOAD_A, identity: IDENTITY_A };
    expect(() => buildMxcReleaseGateRecord({ ...input, arch: "ia32" })).toThrow("architecture");
    expect(() => buildMxcReleaseGateRecord({ ...input, appVersion: "unknown" })).toThrow("version");
    expect(() => buildMxcReleaseGateRecord({ ...input, pins: { targets: {} } })).toThrow("launcher pin");
    expect(() => buildMxcReleaseGateRecord({ ...input, payload: {} })).toThrow("payload");
    expect(() => buildMxcReleaseGateRecord({ ...input, identity: undefined })).toThrow("identity");
    expect(() => buildMxcReleaseGateRecord({ ...input, identity: { ...IDENTITY_A, sizes: { "app.asar": 10 } } })).toThrow("identity");
  });

  it("measures the package itself and binds the record to it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-release-gate-producer-"));
    dirs.push(root);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ave", version: "2.0.0" }));
    const resources = join(root, "package", "resources");
    writePackage(resources, "x64");
    const measured = await measureMxcReleasePayload(resources, "x64");
    const identity = await measureMxcReleasePayloadIdentity(resources, "x64");
    const probeOutputFile = join(root, "probe.json");
    writeFileSync(probeOutputFile, JSON.stringify(probeOutput(measured)));
    const { file, payloadSha256 } = await writeMxcReleaseGateRecord({ root, arch: "x64", probeOutputFile, packageResources: resources });
    expect(payloadSha256).toBe(mxcReleasePayloadSha256(measured));
    expect(file).toBe(mxcReleaseGateRecordFile(root, "x64"));
    expect(JSON.parse(readFileSync(file, "utf8")).receiptSha256).toBe(
      createHash("sha256").update(readFileSync(probeOutputFile)).digest("hex"),
    );
    expect(file).toBe(join(root, "resources", "mxc-release-gate", "x64.json"));
    expect(readMxcReleaseGateRecord(file, build("x64", measured, "2.0.0", identity))).toEqual({ ok: true, evidence: OBSERVED,
      bootstrapSha256: createHash("sha256").update("bytes of windows-job/x64/ave-job.exe").digest("hex") });
    expect(readMxcReleaseGateRecord(file, build("x64", measured, "2.0.1", identity))).toEqual({ ok: false, reason: "build-mismatch" });

    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("rebuilt.js"));
    expect(readMxcReleaseGateRecord(file, build("x64", await measureMxcReleasePayload(resources, "x64"), "2.0.0", identity)))
      .toEqual({ ok: false, reason: "build-mismatch" });
    expect(readMxcReleaseGateRecord(file, { ...build("x64", measured, "2.0.0", await measureMxcReleasePayloadIdentity(resources, "x64")), payload: undefined }))
      .toEqual({ ok: false, reason: "build-mismatch" });
    await expect(writeMxcReleaseGateRecord({ root, arch: "x64", probeOutputFile, packageResources: resources })).rejects.toThrow("another payload");
  });

  it("takes exactly an architecture, a probe output and a package", () => {
    expect(parseArguments(["--arch", "x64", "--probe-output", "probe.json", "--package", "resources"])).toMatchObject({ arch: "x64" });
    expect(() => parseArguments(["--arch", "x64", "--observations", "gate.json"])).toThrow("Usage");
    expect(() => parseArguments(["--package", "resources", "--arch", "x64", "--probe-output", "probe.json"])).toThrow("Usage");
  });

  it("ships the record in the Windows package beside the other per-arch resources", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { build: { win: { extraResources: { from: string; to: string }[] } } };
    expect(pkg.build.win.extraResources).toContainEqual({ from: `resources/mxc-release-gate/${ARCH_MACRO}.json`, to: `mxc-release-gate/${ARCH_MACRO}.json` });
  });
});
