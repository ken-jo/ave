import "../../../__tests__/support/mutation-admission-mocks.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupplementalMutationAdmissionFixture } from "../../../__tests__/support/mutation-admission-fixture.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import * as featureNamespace from "../../../main/storage/feature-namespace.js";
import { digestOf } from "../installed-files.js";
import { ContentLedger, contentLedgerOrigins } from "../ledger.js";
import { parseContent } from "../kinds.js";
import { ContentStore, type StagedContent } from "../store.js";

describe("legacy passive recovery ordering", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();
  afterEach(() => vi.unstubAllEnvs());

  const cases = ([1, 2] as const).flatMap((version) =>
    (["first install", "replacement"] as const).map((operation) => ({ version, operation })));
  it.each(cases)("keeps ledger v$version journal and candidate through a refused $operation rollback", async ({ version, operation }) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    const store = fixture.store;
    const install = (version: string, commit: string) => {
      const files = [{ path: "SKILL.md", data: Buffer.from("---\nname: harbor\ndescription: Fixture skill\n---\nBody\n"), executable: false }];
      const plan = { kind: "skill", name: "harbor", version, sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: commit.repeat(40), packagePath: "skills/harbor" } as StagedContent["plan"];
      return store.install({
        plan, files, contentSha256: digestOf(files), content: parseContent("skill", files, { name: "harbor", version, sourceOrigin: "custom", payload: null }),
        minAppVersion: null, hostProtocol: null,
      });
    };
    const previous = operation === "replacement" ? (await install("1.0.0", "a")).entry : null;
    const activate = fixture.activation.activate.getMockImplementation();
    if (!activate) throw new Error("Missing activation fixture");
    fixture.activation.activate.mockImplementationOnce(async (...args) => {
      await activate(...args);
      return { retired: new Promise<void>(() => {}) };
    });
    const candidate = (await install("1.1.0", "b")).entry;
    if (previous) expect(existsSync(store.packageDir(previous))).toBe(true);
    const candidatePath = store.packageDir(candidate);
    const ledgerPath = join(fixture.root, "packages", "ledger.json");
    const journal = JSON.stringify({
      version, packages: [candidate], pendingInstall: { installId: candidate.origin.installId, previous },
      ...(process.platform === "win32" && { legacySettings: {} }),
    });
    await featureNamespace.writeAuthorityFileAtomicAtPath(ledgerPath, journal);
    expect(existsSync(candidatePath)).toBe(true);
    const reopened = await ContentLedger.open(ledgerPath);
    const write = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath")
      .mockRejectedValueOnce(new Error("injected rollback ledger write refusal"));
    try {
      await expect(reopened.recoverPendingInstall()).rejects.toThrow("injected rollback ledger write refusal");
      expect(write).toHaveBeenCalledTimes(1);
      expect(readFileSync(ledgerPath, "utf8")).toBe(journal);
      expect(existsSync(candidatePath)).toBe(true);
      expect((await ContentLedger.open(ledgerPath)).list().map((entry) => entry.version)).toEqual(previous ? [previous.version] : []);
      expect((await contentLedgerOrigins(ledgerPath, undefined, "retained")()).map((origin) => origin.commit))
        .toEqual(previous ? [candidate.origin.commit, previous.origin.commit] : [candidate.origin.commit]);
    } finally {
      write.mockRestore();
    }
    const repaired = await ContentStore.open({ root: join(fixture.root, "packages"), activation: fixture.activation });
    expect(repaired.list()).toEqual(previous ? [previous] : []);
    if (process.platform === "win32") {
      expect(await repaired.sweep()).toEqual([]);
      expect(existsSync(candidatePath)).toBe(true);
      const restarted = await ContentStore.open({ root: join(fixture.root, "packages"), activation: fixture.activation });
      const canonicalCandidate = realpathSync(candidatePath);
      expect(await restarted.sweep()).toEqual([canonicalCandidate]);
      expect(existsSync(candidatePath)).toBe(false);
      expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).not.toHaveProperty("retainedEntries");
      expect(restarted.hasCurrentInventory()).toBe(true);
    } else {
      expect(await repaired.sweep()).toEqual([candidatePath]);
      expect(existsSync(candidatePath)).toBe(false);
    }
    if (previous) expect(existsSync(repaired.packageDir(previous))).toBe(true);
  });
});
