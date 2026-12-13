import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { passingPackagedObservations } from "../../src/__tests__/support/mxc-release-gate-receipts.js";
import { asarFixture } from "../../src/__tests__/support/asar-fixture.js";
import { cleanupTmpDir } from "../../src/__tests__/support/tmp-dir-teardown.js";
import { pinnedLauncherSha256 } from "../../src/permissions/mxc-launcher.js";
import { parseMxcReleaseGateRecord } from "../../scripts/lib/mxc-release-gate-record-format.mjs";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadRoots, mxcReleasePayloadSha256 } from "../../scripts/lib/mxc-release-payload.mjs";
// @ts-expect-error standalone release archive utilities have no declaration output
import { assertOrdinaryMxcReleaseArchive } from "../../scripts/lib/mxc-release-archive.mjs";
import { buildMxcReleaseGateRecord } from "../../scripts/write-mxc-release-gate-record.mjs";
import { MXC_RELEASE_GATE_PROBE } from "../../scripts/lib/mxc-release-gate-probe-contract.mjs";
import { checkMxcReleaseGatePackage, checkSuppliedMxcReleaseGateRecord, parseArguments } from "../../scripts/check-mxc-release-gate-package.mjs";

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");
const VERSION = "1.2.3";
describe("post-package release-gate check", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs) plainFs.rmSync(dir, { recursive: true, force: true });
    await Promise.all(dirs.splice(0).map(cleanupTmpDir));
  });

  function packageResources(): string {
    const resources = join(mkdtempSync(join(tmpdir(), "ave-release-gate-check-")), "resources");
    dirs.push(dirname(resources));
    const { files, trees } = mxcReleasePayloadRoots("x64");
    for (const relative of [...files, ...trees.map(tree => `${tree}/index.js`)]) {
      const file = join(resources, ...relative.split("/"));
      mkdirSync(dirname(file), { recursive: true });
      plainFs.writeFileSync(file, relative === "app.asar" ? asarFixture("relay.js") : `bytes of ${relative}`);
    }
    return resources;
  }

  it("rejects a diagnostic archive even when its manifest and archive bytes can be measured", () => {
    const resources = packageResources();
    const file = join(resources, "app.asar");
    const manifest = "dist/src/main/bundle-manifest.json";
    // Match the plain Node release scripts: the archive reader needs the physical file.
    const previousNoAsar = process.noAsar;
    process.noAsar = true;
    try {
      plainFs.writeFileSync(file, asarFixture(manifest, JSON.stringify({ mxcVerificationBuild: false })));
      expect(() => assertOrdinaryMxcReleaseArchive(resources)).not.toThrow();
      plainFs.writeFileSync(file, asarFixture(manifest, JSON.stringify({ mxcVerificationBuild: true })));
      expect(() => assertOrdinaryMxcReleaseArchive(resources)).toThrow("Diagnostic archive");
    } finally {
      process.noAsar = previousNoAsar;
    }
  });

  async function shipRecord(resources: string, arch = "x64", edit: (record: Record<string, unknown>) => unknown = record => record): Promise<string> {
    const payload = await measureMxcReleasePayload(resources, "x64");
    const identity = await measureMxcReleasePayloadIdentity(resources, "x64");
    const record = buildMxcReleaseGateRecord({ appVersion: VERSION, arch, payload, identity, probeOutput: {
      probe: MXC_RELEASE_GATE_PROBE, verdict: "measured", nativeVerified: true, cleanupVerified: true, runtime: { arch }, payload, payloadAfter: payload, observations: passingPackagedObservations(payload),
    } });
    const file = join(resources, "mxc-release-gate", "x64.json");
    mkdirSync(dirname(file), { recursive: true });
    plainFs.writeFileSync(file, JSON.stringify(edit({ ...record })));
    return file;
  }

  const digest = async (resources: string) => mxcReleasePayloadSha256(await measureMxcReleasePayload(resources, "x64"));
  let keyed = "0".repeat(64);
  const check = (resources: string, verified: boolean) => checkMxcReleaseGatePackage({ resources, arch: "x64", verified, appVersion: VERSION, payloadSha256: keyed });

  it("reports an ordinary build without a record as ungated and writes nothing", async () => {
    const resources = packageResources();
    await expect(check(resources, false)).resolves.toMatchObject({ status: "ungated" });
    expect(existsSync(join(resources, "mxc-release-gate"))).toBe(false);
  });

  it("fails a verified release that ships no record", async () => {
    await expect(check(packageResources(), true)).rejects.toThrow("ships no release-gate record");
  });

  it("passes the record the schema accepts for the same package", async () => {
    const resources = packageResources();
    const file = await shipRecord(resources);
    keyed = await digest(resources);
    await expect(check(resources, true)).resolves.toEqual({ status: "verified", file, payloadSha256: keyed });
    const build = { appVersion: VERSION, arch: "x64", launcherSha256: pinnedLauncherSha256("win32-x64"), payload: await measureMxcReleasePayload(resources, "x64"),
      payloadIdentity: await measureMxcReleasePayloadIdentity(resources, "x64") };
    expect(parseMxcReleaseGateRecord(readFileSync(file, "utf8"), build)).toMatchObject({ ok: true });
  });

  it("fails a verified record keyed to another payload digest, and a verified check that names none", async () => {
    const resources = packageResources();
    await shipRecord(resources);
    keyed = "f".repeat(64);
    await expect(check(resources, true)).rejects.toThrow("keyed to another payload");
    await expect(checkMxcReleaseGatePackage({ resources, arch: "x64", verified: true, appVersion: VERSION })).rejects.toThrow("names no payload digest");
  });

  it("reports a record in an ordinary build as unverified, never verified, without reading it or failing", async () => {
    const resources = packageResources();
    const file = await shipRecord(resources);
    await expect(check(resources, false)).resolves.toEqual({ status: "unverified", file });
    plainFs.writeFileSync(file, "{");
    await expect(check(resources, false)).resolves.toEqual({ status: "unverified", file });
  });

  it("fails a malformed, stale, wrong-arch or unobserved record in verified mode", async () => {
    const verified = true;
    const resources = packageResources();
    const file = await shipRecord(resources);
    keyed = await digest(resources);
    plainFs.writeFileSync(file, readFileSync(file, "utf8").slice(0, 40));
    await expect(check(resources, verified)).rejects.toThrow("(malformed)");

    await shipRecord(resources);
    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("rebuilt.js"));
    await expect(check(resources, verified)).rejects.toThrow("(build-mismatch)");
    // The boot identity reads sizes and the archive header only; after packaging, every byte is compared.
    await shipRecord(resources);
    plainFs.writeFileSync(join(resources, "mxc", "x64", "wxc-exec.exe"), "BYTES of mxc/x64/wxc-exec.exe");
    await expect(check(resources, verified)).rejects.toThrow("(build-mismatch)");
    await expect(checkMxcReleaseGatePackage({ resources, arch: "x64", verified, appVersion: "1.2.4", payloadSha256: keyed })).rejects.toThrow("(build-mismatch)");

    await shipRecord(resources, "arm64");
    await expect(check(resources, verified)).rejects.toThrow("(wrong-arch)");

    await shipRecord(resources, "x64", record => ({ ...record, evidence: { ...(record.evidence as object), noWorkerPort: false } }));
    await expect(check(resources, verified)).rejects.toThrow("does not observe noWorkerPort");

    plainFs.rmSync(file);
    mkdirSync(file);
    await expect(check(resources, verified)).rejects.toThrow("not a regular file");
  });

  describe("a record supplied before packaging", () => {
    async function supplied(edit?: (record: Record<string, unknown>) => unknown) {
      const resources = packageResources();
      const file = await shipRecord(resources, "x64", edit);
      return { directory: dirname(file), file, payloadSha256: await digest(resources) };
    }
    const checkSupplied = (directory: string, payloadSha256: string) => checkSuppliedMxcReleaseGateRecord({ directory, arch: "x64", payloadSha256, appVersion: VERSION });

    it("requires the exact retained receipt bytes for candidate staging", async () => {
      const bytes = Buffer.from('{"observations":[]}\n');
      const receiptSha256 = createHash("sha256").update(bytes).digest("hex");
      const { directory, payloadSha256 } = await supplied(record => ({ ...record, receiptSha256 }));
      const receiptFile = join(directory, "..", "receipt.json");
      const options = { directory, arch: "x64", payloadSha256, appVersion: VERSION, receiptFile };
      await expect(checkSuppliedMxcReleaseGateRecord(options)).rejects.toThrow("retained receipt");
      plainFs.writeFileSync(receiptFile, bytes);
      await expect(checkSuppliedMxcReleaseGateRecord(options)).resolves.toMatchObject({ status: "supplied" });
      plainFs.appendFileSync(receiptFile, "\n");
      await expect(checkSuppliedMxcReleaseGateRecord(options)).rejects.toThrow("retained receipt");
    });

    it("accepts exactly one record for the architecture, keyed to the named payload digest", async () => {
      const { directory, file, payloadSha256 } = await supplied();
      await expect(checkSupplied(directory, payloadSha256)).resolves.toEqual({ status: "supplied", file });
    });

    it("refuses a missing, extra, malformed, stale, wrong-arch, unobserved or other-payload record", async () => {
      const { directory, file, payloadSha256 } = await supplied();
      await expect(checkSupplied(directory, "f".repeat(64))).rejects.toThrow("keyed to another payload");
      plainFs.writeFileSync(join(directory, "arm64.json"), "{}");
      await expect(checkSupplied(directory, payloadSha256)).rejects.toThrow("exactly x64.json");
      plainFs.rmSync(join(directory, "arm64.json"));
      plainFs.writeFileSync(file, "{");
      await expect(checkSupplied(directory, payloadSha256)).rejects.toThrow("(malformed)");
      plainFs.rmSync(file);
      await expect(checkSupplied(directory, payloadSha256)).rejects.toThrow("exactly x64.json");
      await expect(checkSupplied(join(directory, "absent"), payloadSha256)).rejects.toThrow("No release-gate record was supplied");
      const cases: [(record: Record<string, unknown>) => unknown, string][] = [
        [record => ({ ...record, arch: "arm64" }), "(wrong-arch)"],
        [record => ({ ...record, appVersion: "1.2.4" }), "(build-mismatch)"],
        [record => ({ ...record, launcherSha256: "0".repeat(64) }), "(build-mismatch)"],
        [record => ({ ...record, schema: 2 }), "(wrong-schema)"],
        [record => ({ ...record, evidence: { ...(record.evidence as object), noWorkerPort: false } }), "does not observe noWorkerPort"],
      ];
      for (const [edit, reason] of cases) {
        const other = await supplied(edit);
        await expect(checkSupplied(other.directory, other.payloadSha256)).rejects.toThrow(reason);
      }
    });

    it("refuses a malformed payload digest before reading anything", async () => {
      const { directory } = await supplied();
      await expect(checkSupplied(directory, "F".repeat(64))).rejects.toThrow("names no payload digest");
    });
  });

  it("fetches and checks a supplied record only in verified mode, and reports every other Windows build ungated", () => {
    const workflow = readFileSync(join(process.cwd(), ".github", "workflows", "build-installers.yml"), "utf8");
    const steps = workflow.split("\n      - name: ");
    const step = (name: string): string => {
      const found = steps.filter(block => block.startsWith(name));
      expect(found, name).toHaveLength(1);
      return found[0] ?? "";
    };
    const expression = (name: string) => `${"$"}{{ ${name} }}`;
    const verified = "if: matrix.target == 'win' && github.event_name == 'workflow_dispatch' && inputs.mxc_release_gate_run_id != ''";
    expect(step("Require a complete release-gate input"))
      .toContain("if: matrix.target == 'win' && github.event_name == 'workflow_dispatch' && (inputs.mxc_release_gate_run_id != '' || inputs.mxc_release_gate_payload_sha256 != '')");
    const fetch = step("Fetch the release-gate record");
    expect(fetch).toContain(verified);
    expect(fetch).toContain(`name: mxc-release-gate-x64-${expression("inputs.mxc_release_gate_payload_sha256")}`);
    expect(fetch).toContain(`run-id: ${expression("inputs.mxc_release_gate_run_id")}`);
    expect(fetch).toContain("path: resources/mxc-release-gate");
    const before = step("Check the supplied release-gate record");
    expect(before).toContain(verified);
    expect(before).toContain('--supplied resources/mxc-release-gate --arch x64 --payload-sha256 "$GATE_PAYLOAD"');
    const after = step("Verify the release-gate record matches the Windows package");
    expect(after).toContain(verified);
    expect(after).toContain('--package release/win-unpacked/resources --arch x64 --verified --payload-sha256 "$GATE_PAYLOAD"');
    const report = step("Report the Windows release gate");
    expect(report).toContain("if: matrix.target == 'win' && github.event_name == 'workflow_dispatch' && inputs.mxc_release_gate_run_id == ''");
    expect(report).toMatch(/--package release\/win-unpacked\/resources --arch x64$/mu);
    expect(workflow.match(/check-mxc-release-gate-package\.mjs/gu)).toHaveLength(3);
    const producer = step("Validate the release-gate producer run");
    expect(producer).toContain(verified);
    expect(producer).toContain('/actions/runs/$' + '{GATE_RUN}"');
    expect(producer).toContain('node scripts/check-mxc-release-gate-producer.mjs --run "$RUNNER_TEMP/mxc-release-gate-run.json" --run-id "$GATE_RUN" --repository "$GITHUB_REPOSITORY" --head-sha "$GITHUB_SHA"');
    const withhold = step("Withhold any release-gate record from an ungated build");
    expect(withhold).toContain("if: matrix.target == 'win' && github.event_name == 'workflow_dispatch' && inputs.mxc_release_gate_run_id == ''");
    expect(withhold).toContain("rm -rf resources/mxc-release-gate");
    const order = ["Require a complete release-gate input", "Validate the release-gate producer run", "Fetch the release-gate record", "Check the supplied release-gate record", "Withhold any release-gate record from an ungated build", "Build installer",
      "Verify the release-gate record matches the Windows package"].map(name => steps.findIndex(block => block.startsWith(name)));
    expect(order).toEqual([...order].sort((left, right) => left - right));
  });

  it("takes a package or a supplied folder, an architecture, and the payload digest in verified mode", () => {
    const sha = "a".repeat(64);
    expect(parseArguments(["--package", "resources", "--arch", "x64"])).toMatchObject({ arch: "x64", verified: false });
    expect(parseArguments(["--package", "resources", "--arch", "x64", "--verified", "--payload-sha256", sha])).toMatchObject({ verified: true, payloadSha256: sha });
    expect(parseArguments(["--supplied", "records", "--arch", "x64", "--payload-sha256", sha])).toMatchObject({ supplied: true, payloadSha256: sha });
    expect(() => parseArguments(["--package", "resources", "--arch", "x64", "--verified"])).toThrow("Usage");
    expect(() => parseArguments(["--supplied", "records", "--arch", "x64"])).toThrow("Usage");
    expect(() => parseArguments(["--arch", "x64", "--package", "resources"])).toThrow("Usage");
    expect(() => parseArguments(["--package", "resources", "--arch", "x64", "--force"])).toThrow("Usage");
  });
});
