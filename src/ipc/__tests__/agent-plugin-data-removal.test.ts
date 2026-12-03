import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
// Confined servers may outlive uninstall; rename their data to tombstones for the next boot sweep.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { agentPluginDataDir } from "../../marketplace/content/agent-plugin-data.js";
import { ContentLedger } from "../../marketplace/content/ledger.js";
import { removeAgentPluginData } from "../domains/marketplace-content.js";
import { TOMBSTONE_SUBDIR } from "../../plugins/installed-entry-layout.js";
import { _resetConfinedProcessPhaseForTests, noteConfinedProcessesMayRun } from "../../lib/confined-process-phase.js";

withSourceHostResources();

describe("removeAgentPluginData", () => {
  let home: string;
  let previousHome: string | undefined;
  const settings = { getSecret: async () => null, deleteSecret: async () => undefined };

  beforeEach(async () => {
    previousHome = process.env.AVE_HOME;
    home = mkdtempSync(join(tmpdir(), "agent-plugin-data-"));
    process.env.AVE_HOME = home;
    await mkdir(join(home, "agent-plugin-data", "notes"), { recursive: true });
    await writeFile(join(home, "agent-plugin-data", "notes", "state"), "kept by a live server");
  });

  afterEach(async () => {
    _resetConfinedProcessPhaseForTests();
    if (previousHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  it("tombstones the data directory once confined processes may run", async () => {
    noteConfinedProcessesMayRun();

    await removeAgentPluginData(settings, "notes", [], () => true);

    expect(existsSync(join(home, "agent-plugin-data", "notes"))).toBe(false);
    const tombstones = await readdir(join(home, "agent-plugin-data", TOMBSTONE_SUBDIR));
    expect(tombstones).toHaveLength(1);
    expect(await readFile(join(home, "agent-plugin-data", TOMBSTONE_SUBDIR, tombstones[0]!, "state"), "utf8"))
      .toBe("kept by a live server");
  });

  it.each(["notes", "notes.review", "7notes"])("deletes data for %s before any confined process can run", async (name) => {
    const dir = join(home, "agent-plugin-data", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "marker"), "installed data");
    await removeAgentPluginData(settings, name, [], () => true);

    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(home, "agent-plugin-data", TOMBSTONE_SUBDIR))).toBe(false);
  });

  it("uses the same encoded Windows device name as a reopened payload receipt", async () => {
    const platform = process.platform;
    const name = "con";
    const installId = "00000000-0000-4000-8000-000000000001";
    const payloadDir = `agent-plugin/_con/.installs/${installId}`;
    const version = "1.0.0";
    const ledgerPath = join(home, "ledger.json");
    await writeFile(ledgerPath, JSON.stringify({ version: 1, packages: [{ kind: "agent-plugin", name, version,
      origin: { sourceId: null, sourceOrigin: null, commit: null, packagePath: "", version, installId, payloadDir,
        installedAt: "2026-01-01T00:00:00.000Z", contentSha256: "a".repeat(64) },
    }] }));
    try {
      setProcessPlatform("win32");
      const receipt = (await ContentLedger.open(ledgerPath)).get("agent-plugin", name);
      expect(receipt?.origin.payloadDir).toBe(payloadDir);
      const dataDir = await agentPluginDataDir(name, async (segment) => join(home, "agent-plugin-data", segment));
      expect(dataDir).toBe(join(home, "agent-plugin-data", "_con"));
    } finally {
      setProcessPlatform(platform);
    }
  });
});
