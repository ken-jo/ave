import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fsPromises, { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configureHostResources } from "../../main/host-resources.js";
import { tmpdir } from "node:os";

const budget = vi.hoisted(() => ({ bytes: 64 * 1024 * 1024 }));
vi.mock("../../shared/code-rewind.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/code-rewind.js")>();
  return { ...actual, CODE_CHECKPOINT_POLICY: {
    ...actual.CODE_CHECKPOINT_POLICY, get maxStorageBytes() { return budget.bytes; },
  } };
});
import { checkpointFileMutation, restoreCodeCheckpoint, withCodeCheckpoint } from "../code-checkpoints.js";

let root: string;
beforeEach(async () => {
  budget.bytes = 64 * 1024 * 1024;
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-count-quota-")));
  vi.stubEnv("AVE_HOME", join(root, "state"));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

describe("checkpoint line-count storage", () => {
  it("does not discard a fitting restore image to add informational counts at the quota boundary", async () => {
    const sessionId = randomUUID();
    const path = join(root, "source.txt");
    // Larger than the mark, so that the ledger with the mark still fits the budget without it.
    const original = "before\n".repeat(40);
    await writeFile(path, original);
    await withCodeCheckpoint({ sessionId, messageId: "latest" }, async () => {
      await checkpointFileMutation([{ path, content: "after\n" }], async () => {
        await writeFile(path, "after\n");
        const directory = join(root, "state", "code-checkpoints");
        const names = await readdir(directory);
        const sizes = await Promise.all(names.map(async (name) => (await stat(join(directory, name))).size));
        // The mark of the running edit leaves the ledger with the next write; the counts must not fit into its place.
        const text = await readFile(join(directory, "turns.json"), "utf8");
        const mark = text.length - text.replace(/,\s*"from": "[a-f0-9]{64}"/, "").length;
        expect(mark).toBeGreaterThan(0);
        budget.bytes = sizes.reduce((sum, size) => sum + size, 0) - mark;
      });
    });
    const ledger = JSON.parse(await readFile(join(root, "state", "code-checkpoints", "turns.json"), "utf8"));
    expect(ledger.turns).toHaveLength(1);
    expect(ledger.turns[0]).toMatchObject({ unavailable: false, consumed: false, changes: [
      { path, before: expect.stringMatching(/^image-/) },
    ] });
    expect(ledger.turns[0].changes[0]).not.toHaveProperty("addedLines");
    expect(ledger.turns[0].changes[0]).not.toHaveProperty("removedLines");
    budget.bytes = 64 * 1024 * 1024;
    expect(await restoreCodeCheckpoint(sessionId, "latest", { cwd: root, extraAllowedDirectories: [] })).toEqual({ ok: true });
    expect(await readFile(path, "utf8")).toBe(original);
  });

  it("writes the ledger once for each edit and keeps every line count", async () => {
    const sessionId = randomUUID();
    const ledgerPath = join(root, "state", "code-checkpoints", "turns.json");
    const stored = async () => JSON.parse(await readFile(ledgerPath, "utf8")).turns[0].changes as Array<Record<string, unknown>>;
    const paths = ["one.txt", "two.txt", "three.txt"].map((name) => join(root, name));
    for (const path of paths) await writeFile(path, "before\n");
    const rename = vi.spyOn(fsPromises, "rename");
    const ledgerWrites = () => rename.mock.calls.filter(([, destination]) => destination === ledgerPath).length;
    try {
      await withCodeCheckpoint({ sessionId, messageId: "latest" }, async () => {
        const admitted = ledgerWrites();
        for (const [index, path] of paths.entries()) {
          await checkpointFileMutation([{ path, content: "after\nmore\n" }], async () => {
            // The original is on disk before the edit runs.
            expect((await stored()).map((change) => change.path)).toEqual(paths.slice(0, index + 1));
            await writeFile(path, "after\nmore\n");
          });
        }
        expect(ledgerWrites() - admitted).toBe(paths.length);
      });
    } finally { rename.mockRestore(); }
    expect(await stored()).toEqual(paths.map((path) => expect.objectContaining({ path, addedLines: 2, removedLines: 1 })));
  });
});
