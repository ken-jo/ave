import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { heldLinuxFileDenies } from "../linux-saved-file-denies.js";
import { posixPolicyLookups } from "../mxc-posix.js";
import { isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "ave-linux-denies-")));
  for (const name of ["a/key.txt", "a/b/key.txt", "a/open.md", "app/[id]/key.txt"]) {
    mkdirSync(join(project, name, ".."), { recursive: true });
    writeFileSync(join(project, name), "");
  }
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const held = (rule: string, over: Partial<Parameters<typeof heldLinuxFileDenies>[0]> = {}) => heldLinuxFileDenies({
  denies: isolatedFileDenies(savedFileDenies(project, [{ pattern: rule, action: "deny" }])),
  own: [], allowRead: [project], allowWrite: [project], floorPierces: [], lookups: posixPolicyLookups(project, false), signal: new AbortController().signal, ...over,
});
const closed = (result: Awaited<ReturnType<typeof held>>) => result.rows.map(row => (row as { path: string }).path.slice(project.length + 1)).sort();

it.runIf(process.platform !== "win32")("looks a pattern up as real paths, brackets in names included", async () => {
  expect(closed(await held("Read(**/key.txt)"))).toEqual(["a/b/key.txt", "a/key.txt", "app/[id]/key.txt"]);
  expect(closed(await held("Edit(a/*.txt)"))).toEqual(["a/key.txt"]);
  expect(closed(await held("Read(none.txt)"))).toEqual(["none.txt"]);
});

it.runIf(process.platform !== "win32")("closes a whole project by its first entries, however much it holds", async () => {
  for (let index = 0; index < 300; index += 1) writeFileSync(join(project, "a", `${index}.txt`), "");
  const result = await held("Read(**/*)");
  expect(closed(result)).toEqual(["a", "app"]);
  expect(result.unheld).toEqual([]);
});

it.runIf(process.platform !== "win32")("says which rule finds more than a start can mask", async () => {
  for (let index = 0; index < 300; index += 1) writeFileSync(join(project, "a", `${index}.txt`), "");
  expect(await held("Read(**/*.txt)")).toMatchObject({ rows: [], unheld: ["Read(**/*.txt)"] });
});

it.runIf(process.platform !== "win32")("takes back what lies inside a closed folder, and keeps the run's own folders", async () => {
  const own = join(project, "a", "b");
  const result = await held("Read(a/**)", { allowRead: [project, join(project, "a", "open.md")], own: [own] });
  expect(result.allowRead).toEqual([project, own]);
  expect(closed(result)).toEqual(["a"]);
  expect((await held("Edit(**)")).allowWrite).toEqual([]);
});
