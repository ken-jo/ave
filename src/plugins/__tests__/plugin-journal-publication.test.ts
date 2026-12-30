import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as atomic from "../../lib/atomic-file.js";
import { PluginGenerationHealthJournal } from "../plugin-generation-health-journal.js";
import { PluginRetirementJournal } from "../plugin-retirement-journal.js";
import { PluginUninstallCleanupJournal } from "../plugin-uninstall-cleanup-journal.js";

const generation = "a".repeat(64);

function open(kind: string, path: string) {
  if (kind === "health") {
    const journal = new PluginGenerationHealthJournal(path);
    return {
      list: () => journal.list(),
      add: (id: string) => journal.record(id, generation, "runtime-post-publish", new Error("test")),
      remove: (id: string) => journal.clearGeneration(id, generation),
    };
  }
  if (kind === "retirement") {
    const journal = new PluginRetirementJournal(path);
    return {
      list: () => journal.list(),
      add: (id: string) => journal.record(id, generation),
      remove: (id: string) => journal.complete(id, generation),
    };
  }
  const journal = new PluginUninstallCleanupJournal(path);
  return {
    list: () => journal.list(),
    add: (id: string) => journal.prepare({ pluginId: id, installPluginId: id, secretKeys: [], authPartitions: [], cleanupCache: false }),
    remove: (id: string) => journal.complete(id),
  };
}

describe.each(["health", "retirement", "uninstall"])("%s journal publication", kind => {
  it.each([false, true])("keeps the next write consistent with the file after an error (committed=%s)", async committed => {
    const root = mkdtempSync(join(tmpdir(), "ave-journal-publication-"));
    const path = join(root, "journal.json");
    const journal = open(kind, path);
    const write = atomic.writeUtf8FileAtomicWithRetry;
    const spy = vi.spyOn(atomic, "writeUtf8FileAtomicWithRetry");
    const error = committed ? Object.assign(new Error("parent sync failed"), { committed }) : new Error("stage failed");
    const failOnce = () => spy.mockImplementationOnce(async (...args) => {
      if (committed) await write(...args);
      throw error;
    });
    const check = (ids: string[]) => {
      expect(journal.list().map(record => record.pluginId)).toEqual(ids);
      expect(open(kind, path).list()).toEqual(journal.list());
    };
    try {
      failOnce();
      await expect(journal.add("first")).rejects.toBe(error);
      check(committed ? ["first"] : []);
      await journal.add("second");
      check(committed ? ["first", "second"] : ["second"]);
      failOnce();
      await expect(journal.remove("second")).rejects.toBe(error);
      check(committed ? ["first"] : ["second"]);
      await journal.add("third");
      check(committed ? ["first", "third"] : ["second", "third"]);
    } finally {
      spy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
