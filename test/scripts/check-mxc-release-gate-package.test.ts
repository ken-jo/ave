import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asarFixture } from "../../src/__tests__/support/asar-fixture.js";
import { cleanupTmpDir } from "../../src/__tests__/support/tmp-dir-teardown.js";
import { pinnedLauncherSha256 } from "../../src/permissions/mxc-launcher.js";
import { readMxcReleaseGateRecord } from "../../src/permissions/mxc-release-gate-record.js";
import { measureMxcReleasePayload, measureMxcReleasePayloadIdentity, mxcReleasePayloadRoots } from "../../scripts/lib/mxc-release-payload.mjs";
import { buildMxcReleaseGateRecord, MXC_RELEASE_GATE_FIELDS, MXC_RELEASE_GATE_PROBE, MXC_RELEASE_GATE_ROWS } from "../../scripts/write-mxc-release-gate-record.mjs";
import { checkMxcReleaseGatePackage, parseArguments } from "../../scripts/check-mxc-release-gate-package.mjs";

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");
const VERSION = "1.2.3";
const ROWS = MXC_RELEASE_GATE_FIELDS.map(field => ({ name: MXC_RELEASE_GATE_ROWS[field], passed: true }));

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

  async function shipRecord(resources: string, arch = "x64", edit: (record: Record<string, unknown>) => unknown = record => record): Promise<string> {
    const payload = await measureMxcReleasePayload(resources, "x64");
    const identity = await measureMxcReleasePayloadIdentity(resources, "x64");
    const record = buildMxcReleaseGateRecord({ appVersion: VERSION, arch, payload, identity, probeOutput: {
      probe: MXC_RELEASE_GATE_PROBE, verdict: "measured", nativeVerified: true, cleanupVerified: true, runtime: { arch }, payload, observations: ROWS,
    } });
    const file = join(resources, "mxc-release-gate", "x64.json");
    mkdirSync(dirname(file), { recursive: true });
    plainFs.writeFileSync(file, JSON.stringify(edit({ ...record })));
    return file;
  }

  const check = (resources: string, verified: boolean) => checkMxcReleaseGatePackage({ resources, arch: "x64", verified, appVersion: VERSION });

  it("reports an ordinary build without a record as ungated and writes nothing", async () => {
    const resources = packageResources();
    await expect(check(resources, false)).resolves.toMatchObject({ status: "ungated" });
    expect(existsSync(join(resources, "mxc-release-gate"))).toBe(false);
  });

  it("fails a verified release that ships no record", async () => {
    await expect(check(packageResources(), true)).rejects.toThrow("ships no release-gate record");
  });

  it("passes the record the boot loader accepts for the same package", async () => {
    const resources = packageResources();
    const file = await shipRecord(resources);
    await expect(check(resources, true)).resolves.toEqual({ status: "verified", file });
    const build = { appVersion: VERSION, arch: "x64", launcherSha256: pinnedLauncherSha256("win32-x64"), payload: await measureMxcReleasePayload(resources, "x64"),
      payloadIdentity: await measureMxcReleasePayloadIdentity(resources, "x64") };
    expect(readMxcReleaseGateRecord(file, build)).toMatchObject({ ok: true });
  });

  it.each([true, false])("fails a malformed, stale, wrong-arch or unobserved record whatever the mode (verified: %s)", async (verified) => {
    const resources = packageResources();
    const file = await shipRecord(resources);
    plainFs.writeFileSync(file, readFileSync(file, "utf8").slice(0, 40));
    await expect(check(resources, verified)).rejects.toThrow("(malformed)");

    await shipRecord(resources);
    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("rebuilt.js"));
    await expect(check(resources, verified)).rejects.toThrow("(build-mismatch)");
    // The boot identity reads sizes and the archive header only; after packaging, every byte is compared.
    await shipRecord(resources);
    plainFs.writeFileSync(join(resources, "mxc", "x64", "wxc-exec.exe"), "BYTES of mxc/x64/wxc-exec.exe");
    await expect(check(resources, verified)).rejects.toThrow("(build-mismatch)");
    await expect(checkMxcReleaseGatePackage({ resources, arch: "x64", verified, appVersion: "1.2.4" })).rejects.toThrow("(build-mismatch)");

    await shipRecord(resources, "arm64");
    await expect(check(resources, verified)).rejects.toThrow("(wrong-arch)");

    await shipRecord(resources, "x64", record => ({ ...record, evidence: { ...(record.evidence as object), noWorkerPort: false } }));
    await expect(check(resources, verified)).rejects.toThrow("does not observe noWorkerPort");

    plainFs.rmSync(file);
    mkdirSync(file);
    await expect(check(resources, verified)).rejects.toThrow("not a regular file");
  });

  it("runs in the installer workflow only when a record was supplied", () => {
    const workflow = readFileSync(join(process.cwd(), ".github", "workflows", "build-installers.yml"), "utf8");
    const step = workflow.split("\n      - name: ").find(block => block.includes("check-mxc-release-gate-package.mjs"));
    expect(step).toContain("if: matrix.target == 'win' && hashFiles('resources/mxc-release-gate/*.json') != ''");
    expect(step).toContain("--package release/win-unpacked/resources --arch x64 --verified");
    expect(workflow.match(/check-mxc-release-gate-package\.mjs/gu)).toHaveLength(1);
  });

  it("takes a package and an architecture, and an optional verified flag", () => {
    expect(parseArguments(["--package", "resources", "--arch", "x64"])).toMatchObject({ arch: "x64", verified: false });
    expect(parseArguments(["--package", "resources", "--arch", "x64", "--verified"])).toMatchObject({ verified: true });
    expect(() => parseArguments(["--arch", "x64", "--package", "resources"])).toThrow("Usage");
    expect(() => parseArguments(["--package", "resources", "--arch", "x64", "--force"])).toThrow("Usage");
  });
});
