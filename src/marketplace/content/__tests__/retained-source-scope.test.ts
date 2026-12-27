import { promises as fs } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerSupplementalMutationAdmissionFixture } from "../../../__tests__/support/mutation-admission-fixture.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { writeAuthorityFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import { retainedCommitsFrom } from "../../sources/retained.js";
import { contentLedgerOrigins } from "../ledger.js";

describe("catalogue retention scoped to one source", () => {
  withSourceHostResources();
  const fixture = registerSupplementalMutationAdmissionFixture();

  it("allows a pending rewrite decision but withholds the source if its pinned snapshot disappears", async () => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    try {
      const ledger = join(fixture.root, "packages", "ledger.json");
      const source = join(fixture.root, "marketplaces", "pending");
      const pinnedCommit = "a".repeat(40);
      const snapshot = join(source, "snapshots", `${pinnedCommit}.json`);
      await fs.mkdir(join(source, "snapshots"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(join(source, "state.json"), JSON.stringify({
        enabled: true, pinnedCommit, pendingRewrite: { candidate: "b".repeat(40), seenAt: "2026-12-25T00:00:00.000Z" },
      }));
      await writeAuthorityFileAtomicAtPath(snapshot, "{}");
      // An extension or MCP server can keep an older revision without a content ledger.
      await writeAuthorityFileAtomicAtPath(join(source, "snapshots", `${"c".repeat(40)}.json`), "{}");
      const retained = retainedCommitsFrom([contentLedgerOrigins(ledger, undefined, "retained")]);
      await expect(retained("pending")).resolves.toEqual(new Set());
      await fs.unlink(snapshot);
      await expect(retained("pending")).rejects.toThrow(/provenance unavailable/);
      await fs.unlink(join(source, "state.json"));
      await expect(retained("pending")).rejects.toThrow(/provenance unavailable/);
      await expect(retained("healthy")).resolves.toEqual(new Set());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["absent", "empty", "established"])("isolates a damaged neighbour with an %s ledger", async (state) => {
    if (process.platform === "win32") await fixture.bootStore();
    else vi.stubEnv("AVE_HOME", fixture.root);
    const ledger = join(fixture.root, "packages", "ledger.json");
    const root = join(fixture.root, "marketplaces");
    const damaged = join(root, "damaged", "state.json");
    try {
      if (state === "empty") await writeAuthorityFileAtomicAtPath(ledger, JSON.stringify({ version: 1, packages: [], legacySettings: {} }));
      if (state === "established") await fixture.store.install(fixture.staged());
      await fs.mkdir(join(root, "damaged"), { recursive: true });
      await writeAuthorityFileAtomicAtPath(damaged, "{");
      const read = contentLedgerOrigins(ledger, undefined, "retained");
      const retained = retainedCommitsFrom([read]);
      await expect(retained("healthy")).resolves.toEqual(new Set());
      await expect(retained("damaged")).rejects.toThrow(/provenance unavailable/);
      await expect(read()).rejects.toThrow(/provenance unavailable/);
      expect(await fs.readFile(damaged, "utf8")).toBe("{");

      await fs.writeFile(join(root, "unknown"), "unattributed");
      await expect(retained("healthy")).rejects.toThrow(/provenance unavailable/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
