import fs, { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { closedPlacesRemain, heldLinuxFileDenies, placesBeyondLinuxLimit } from "../linux-saved-file-denies.js";
import { posixPolicyLookups } from "../mxc-posix.js";
import { policyFloorRow } from "../policy-model.js";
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

it.runIf(process.platform !== "win32")("holds hundreds of places, and says which rule needs more mounts than a start can bear", async () => {
  for (let index = 0; index < 700; index += 1) writeFileSync(join(project, "a", `${index}.pem`), "");
  const many = await held("Read(**/*.pem)");
  expect(many.rows).toHaveLength(700);
  // The folder above them is held in its place too.
  expect(many).toMatchObject({ unheld: [], mounts: 701 });
  for (let index = 700; index < 1000; index += 1) writeFileSync(join(project, "a", `${index}.pem`), "");
  expect(await held("Read(**/*.pem)")).toMatchObject({ rows: [], unheld: ["Read(**/*.pem)"] });
  const denies = isolatedFileDenies(savedFileDenies(project, [{ pattern: "Read(**/*.pem)", action: "deny" }]));
  expect(await placesBeyondLinuxLimit(denies, project, posixPolicyLookups(project, false))).toBe(1000);
  expect(await placesBeyondLinuxLimit(isolatedFileDenies(savedFileDenies(project, [{ pattern: "Read(a/**)", action: "deny" }])), project, posixPolicyLookups(project, false))).toBeUndefined();
});

it.runIf(process.platform !== "win32")("finds what a command added, moved or renamed since the last look-up", async () => {
  // Older than the span in which a change could carry the same time.
  await new Promise(resolve => setTimeout(resolve, 80));
  const look = async () => closed(await held("Read(**/key.txt)"));
  expect(await look()).toEqual(["a/b/key.txt", "a/key.txt", "app/[id]/key.txt"]);
  mkdirSync(join(project, "a/b/new"));
  writeFileSync(join(project, "a/b/new/key.txt"), "");
  expect(await look()).toContain("a/b/new/key.txt");
  renameSync(join(project, "a/open.md"), join(project, "app/key.txt"));
  // A program can set a folder's time of change back, but not the one the disk keeps itself.
  utimesSync(join(project, "app"), new Date(0), new Date(0));
  expect(await look()).toContain("app/key.txt");
  renameSync(join(project, "a/b"), join(project, "c"));
  expect(await look()).toEqual(["a/key.txt", "app/[id]/key.txt", "app/key.txt", "c/key.txt", "c/new/key.txt"]);
});

it.runIf(process.platform !== "win32")("reads no folder again for the next start, which has a home of its own", async () => {
  const look = (home: string) => {
    mkdirSync(join(project, "..", home), { recursive: true });
    const own = realpathSync(join(project, "..", home));
    homes.push(own);
    return held("Read(**/key.txt)", { own: [own], allowWrite: [project, own] });
  };
  const homes: string[] = [];
  await new Promise(resolve => setTimeout(resolve, 80));
  const reads = vi.spyOn(fs, "readdirSync");
  syncBuiltinESMExports();
  try {
    expect(closed(await look(`${basename(project)}-home-1`))).toHaveLength(3);
    expect(reads.mock.calls.length).toBeGreaterThan(0);
    reads.mockClear();
    expect(closed(await look(`${basename(project)}-home-2`))).toHaveLength(3);
    expect(reads).not.toHaveBeenCalled();
    // After a change, only the folder that changed.
    writeFileSync(join(project, "a/b/more.txt"), "");
    await look(`${basename(project)}-home-3`);
    expect(reads.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(`${project}/`))).toEqual([join(project, "a/b")]);
  } finally {
    reads.mockRestore();
    syncBuiltinESMExports();
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  }
});

it("refuses the start with the file's name when a closed file was deleted since the rules were ranked", () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "closed-gone-")));
  try {
    const [file, absent] = [join(folder, "key.txt"), join(folder, "never.txt")];
    writeFileSync(file, "");
    const remain = closedPlacesRemain([file, absent].map(path => policyFloorRow(path, "denied", "user-deny", true)));
    expect(remain).not.toThrow();
    rmSync(file);
    expect(remain).toThrow(t("sandboxPolicy.closedFileGone", { path: file }));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("closes a folder it may not list as a whole", async () => {
  chmodSync(join(project, "a/b"), 0);
  try { expect(closed(await held("Read(**/key.txt)"))).toContain("a/b"); } finally { chmodSync(join(project, "a/b"), 0o700); }
});

it.runIf(process.platform !== "win32")("takes back what lies inside a closed folder, and keeps the run's own folders", async () => {
  const own = join(project, "a", "b");
  const result = await held("Read(a/**)", { allowRead: [project, join(project, "a", "open.md")], own: [own] });
  expect(result.allowRead).toEqual([project, own]);
  expect(closed(result)).toEqual(["a"]);
  expect((await held("Edit(**)")).allowWrite).toEqual([]);
});
