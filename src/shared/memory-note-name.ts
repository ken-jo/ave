/**
 * The one name rule for memory notes (owner decision 2026-12-21), shared by the memory store (which files it reads as notes) and the
 * home content trust gate (which files carry provenance): every `*.md` in the store except the `MEMORY.md` index, dot names and any
 * letter case included. A file the store reads is therefore always either admitted or held out, never ungated.
 */
export function isMemoryNoteFilename(name: string): boolean {
  const folded = name.toLowerCase();
  return folded.endsWith(".md") && folded !== "memory.md";
}
