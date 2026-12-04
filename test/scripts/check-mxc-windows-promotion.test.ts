import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAcceptedWindowsAssets, checkWindowsCandidateArtifact, checkWindowsCandidateRun, hashReleaseFile, readWindowsTagAcceptance } from "../../scripts/check-mxc-windows-promotion.mjs";

const SHA = "a".repeat(40);
const REPOSITORY = "example/project";
const expected = { name: "v1.2.3", sourceSha: SHA };
const witness = {
  schema: 1, arch: "x64", sourceSha: SHA, runId: "42", payloadSha256: "b".repeat(64),
  installerSha256: "c".repeat(64), installedExeSha256: "d".repeat(64),
  artifactId: "81", artifactDigest: "sha256:" + "e".repeat(64),
  assets: { "Ave-windows-x64-setup.exe": "c".repeat(64), "Ave.zip": "b".repeat(64), "latest.yml": "a".repeat(64) },
  install: { protectedInstall: true, normalBoot: true, registeredRecord: true, missingRecordRefused: true, invalidRecordRefused: true },
  holders: { pluginEntry: true, worker: true, stdioMcp: true, userHook: true, pluginHook: true, offlineInference: true },
  n1: { pluginHandshake: true, mcpInitializeCallStop: true, trustedHookEvent: true, physicalCwd: true, effectiveToken: true, treeTeardown: true },
  n2: { firstDecision: true, exactTrustReuse: true, revocation: true, definitionOrGenerationChange: true, denial: true,
    staleApproval: true, cancellation: true, replacement: true, noUnauthorizedOrDuplicateStarts: true, eligibleCasesChooseMxc: true },
};
const tag = (acceptance: object) => ({
  tag: expected.name, object: { type: "commit", sha: SHA }, message: `Windows release\nMXC-Windows-Acceptance: ${JSON.stringify(acceptance)}`,
});
const run = {
  id: 42, event: "workflow_dispatch", status: "completed", conclusion: "success",
  path: ".github/workflows/build-installers.yml", head_sha: SHA,
  repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY },
};

describe("public Windows promotion", () => {
  it.each([
    { arch: "arm64" },
    { sourceSha: "e".repeat(40) },
    { installerSha256: "" },
  ])("refuses another release identity (%j)", (overrides) => {
    expect(() => readWindowsTagAcceptance(tag({ ...witness, ...overrides }), expected)).toThrow("identity");
  });

  it("requires an explicit candidate and completed acceptance for normal boot and controls", () => {
    expect(() => readWindowsTagAcceptance({ ...tag(witness), message: "Release without acceptance" }, expected)).toThrow("select");
    expect(() => readWindowsTagAcceptance(tag({ ...witness, holders: { ...witness.holders, offlineInference: false } }), expected)).toThrow("holders");
    expect(() => readWindowsTagAcceptance(tag({ ...witness, n2: { ...witness.n2, replacement: undefined } }), expected)).toThrow("n2");
  });

  it("accepts only the selected successful same-SHA candidate dispatch", () => {
    const acceptance = readWindowsTagAcceptance(tag(witness), expected);
    expect(checkWindowsCandidateRun(run, acceptance, REPOSITORY)).toEqual({ runId: 42, headSha: SHA });
    expect(() => checkWindowsCandidateRun({ ...run, id: 43 }, acceptance, REPOSITORY)).toThrow("another run");
    expect(() => checkWindowsCandidateRun({ ...run, head_sha: "e".repeat(40) }, acceptance, REPOSITORY)).toThrow("another commit");
  });

  it("rejects substituted, expired, and differently digested candidate artifacts", () => {
    const acceptance = readWindowsTagAcceptance(tag(witness), expected);
    const artifact = { id: 81, digest: witness.artifactDigest, name: "mxc-windows-candidate-x64", expired: false, workflow_run: { id: 42 } };
    expect(() => checkWindowsCandidateArtifact(artifact, acceptance)).not.toThrow();
    for (const change of [{ id: 82 }, { expired: true }, { digest: "sha256:" + "f".repeat(64) }, { workflow_run: { id: 43 } }]) {
      expect(() => checkWindowsCandidateArtifact({ ...artifact, ...change }, acceptance)).toThrow("artifact identity");
    }
  });

  it("binds exact promoted assets and the installed executable to the acceptance", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ave-windows-candidate-"));
    const assetsDir = path.join(directory, "assets");
    const setup = "Ave-1.2.3-windows-x64-setup.exe";
    const zip = "Ave-1.2.3-win-x64.zip";
    const assets: Record<string, string> = {};
    try {
      await mkdir(assetsDir);
      for (const name of [setup, zip, "latest.yml", setup + ".blockmap", "extra.exe"]) {
        const file = path.join(assetsDir, name);
        await writeFile(file, name);
        assets[name] = await hashReleaseFile(file);
      }
      const manifest = {
        schema: 1, arch: "x64", runId: "42", sourceSha: SHA, payloadSha256: witness.payloadSha256,
        executableSha256: witness.installedExeSha256, assets,
      };
      const manifestPath = path.join(directory, "candidate.json");
      await writeFile(manifestPath, JSON.stringify(manifest));
      const acceptance = readWindowsTagAcceptance(tag({ ...witness, assets, installerSha256: assets[setup] }), expected);
      await expect(checkAcceptedWindowsAssets(directory, acceptance)).resolves.toBeUndefined();
      await expect(checkAcceptedWindowsAssets(directory, { ...acceptance, installedExeSha256: "f".repeat(64) })).rejects.toThrow("identity");
      await expect(checkAcceptedWindowsAssets(directory, { ...acceptance, installerSha256: "f".repeat(64) })).rejects.toThrow("installer differs");
      const extra = path.join(assetsDir, "unlisted.exe");
      await writeFile(extra, "unlisted");
      await expect(checkAcceptedWindowsAssets(directory, acceptance)).rejects.toThrow("asset set");
      await rm(extra);
      await rm(path.join(assetsDir, zip));
      await expect(checkAcceptedWindowsAssets(directory, acceptance)).rejects.toThrow("asset set");
      await writeFile(path.join(assetsDir, zip), "changed payload");
      await expect(checkAcceptedWindowsAssets(directory, acceptance)).rejects.toThrow("candidate asset changed");
      assets[zip] = await hashReleaseFile(path.join(assetsDir, zip));
      await writeFile(manifestPath, JSON.stringify(manifest));
      await expect(checkAcceptedWindowsAssets(directory, acceptance)).rejects.toThrow("manifest differs from installed acceptance");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
