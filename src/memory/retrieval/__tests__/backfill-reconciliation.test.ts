import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { MemoryRetrievalIndex } from "../memory-retrieval-index.js";
import { createTextNormalizer, DEFAULT_TEXT_NORMALIZER_ID } from "../text-normalizer.js";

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
