import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { MemoryRetrievalIndex } from "../memory-retrieval-index.js";
import { createTextNormalizer, DEFAULT_TEXT_NORMALIZER_ID } from "../text-normalizer.js";

it("checks files once on a cached query and observes changes made after preparation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-note-query-"));
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const input = { query: "beverage" };
  let admitted = true;
  const signature = vi.fn(() => String(admitted));
  const embedded: string[] = [];
  const index = new MemoryRetrievalIndex({
    dbPath: join(dir, "index.db"), memoryDir: dir, ensureDir: () => {},
    normalizer: createTextNormalizer(DEFAULT_TEXT_NORMALIZER_ID),
    isNoteFilename: name => name.endsWith(".md"), admissionSignature: signature,
    readNote: filename => admitted ? {
      filename, title: filename, body: readFileSync(join(dir, filename), "utf8"),
      pinned: false, derived: false, updatedAt: "2026-01-01",
    } : null,
    embeddings: {
      isEnabled: () => true,
      load: async () => ({
        id: "cached", dimensions: 2, minSimilarity: 0.9, languageMargin: 0.04,
        embed: async texts => {
          embedded.push(...texts);
          return texts.map(text => /coffee|beverage/.test(text) ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
        },
      }),
    },
  });
  const rank = () => index.rank(input, { visible: () => true, includeUnmatchedPinned: true, pruneWeakMatches: true });
  try {
    write("a.md", "coffee");
    await index.startBackfill();
    await index.prepareQuery(input);
    await index.startBackfill();
    signature.mockClear();
    await index.prepareQuery(input);
    expect(rank()).toEqual(["a.md"]);
    expect(signature).toHaveBeenCalledTimes(1);
    await index.prepareQuery(input);
    write("a.md", "socks");
    write("b.md", "coffee");
    expect(rank()).toEqual([]);
    await vi.waitFor(() => expect(embedded).toContain("b.md\ncoffee"));
    await index.startBackfill();
    expect(rank()).toEqual(["b.md"]);
    await index.prepareQuery(input);
    admitted = false;
    expect(rank()).toEqual([]);
    admitted = true;
    await index.startBackfill();
    await index.prepareQuery(input);
    unlinkSync(join(dir, "b.md"));
    expect(rank()).toEqual([]);
    expect(embedded.filter(text => text === input.query)).toHaveLength(1);
  } finally {
    index.stopEmbeddings();
    await cleanupTmpDir(dir);
  }
});

it("checks pending files between batches and revisits earlier names and provenance before finishing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-note-batches-"));
  const write = (name: string, body: string) => writeFileSync(join(dir, name), body);
  let signature = "before";
  const seen: string[] = [];
  let batch = 0;
  try {
    for (let i = 0; i < 96; i++) write(`n${String(i).padStart(2, "0")}.md`, `body-${i}`);
    const index = new MemoryRetrievalIndex({
      dbPath: join(dir, "index.db"), memoryDir: dir, ensureDir: () => {},
      normalizer: createTextNormalizer(DEFAULT_TEXT_NORMALIZER_ID),
      isNoteFilename: (name) => name.endsWith(".md"),
      admissionSignature: () => signature,
      readNote: (filename) => signature === "after" && filename === "n95.md" ? null : {
        filename, title: filename, body: readFileSync(join(dir, filename), "utf8"),
        pinned: false, derived: false, updatedAt: "2026-01-01",
      },
      embeddings: {
        isEnabled: () => true,
        load: async () => ({
          id: "batches", dimensions: 2, minSimilarity: 0.9,
          embed: async (texts) => {
            seen.push(...texts);
            batch++;
            if (batch === 1) write("n32.md", "changed ahead");
            if (batch === 2) signature = "after";
            if (batch === 3) {
              write("a.md", "late addition");
              write("n00.md", "changed behind");
            }
            return texts.map(() => Float32Array.of(1, 0));
          },
        }),
      },
    });
    await index.startBackfill();
    expect(seen).not.toContain("n32.md\nbody-32");
    expect(seen).not.toContain("n95.md\nbody-95");
    expect(seen).toContain("n32.md\nchanged ahead");
    expect(seen).toContain("a.md\nlate addition");
    expect(seen).toContain("n00.md\nchanged behind");
    expect(seen).toHaveLength(97);
  } finally {
    await cleanupTmpDir(dir);
  }
});
