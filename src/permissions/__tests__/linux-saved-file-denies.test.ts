import fs, { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
const closed = (result: Awaited<ReturnType<typeof held>>) => [...new Set(result.rows.map(row => (row as { path: string }).path.slice(project.length + 1)))].sort();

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

it.runIf(process.platform !== "win32")("leaves the target of a link open that only the pattern finds, and closes it by its own rule or the link's own name", async () => {
  symlinkSync("a/key.txt", join(project, "link.txt"));
  const two = (...rules: string[]) => held("", { denies: isolatedFileDenies(savedFileDenies(project, rules.map(pattern => ({ pattern, action: "deny" as const })))) });
  expect(closed(await two("Read(*.txt)"))).toEqual([]);
  expect(closed(await two("Read(*.txt)", "Read(a/key.txt)"))).toEqual(["a/key.txt"]);
  expect(closed(await two("Read(*.txt)", "Edit(a/*.txt)"))).toEqual(["a/key.txt"]);
  expect(closed(await two("Read(link.txt)"))).toEqual(["a/key.txt"]);
  // A linked folder on the way to the pattern is the folder itself.
  symlinkSync("a", join(project, "way"));
  expect(closed(await two("Read(way/*.txt)"))).toEqual(["a/key.txt"]);
});

it.runIf(process.platform !== "win32")("closes a name that is kept in another form than the rule spells it", async () => {
  const kept = "décor/été.txt".normalize("NFD");
  mkdirSync(join(project, "décor".normalize("NFD")));
  writeFileSync(join(project, kept), "");
  for (const rule of ["Read(décor/été.txt)", "Read(décor/ét*)", "Edit(**/été.txt)"].map(each => each.normalize("NFC")))
    expect(closed(await held(rule)).map(path => path.normalize("NFD")), rule).toContain(kept);
});

// Only Linux keeps both forms of a name apart, and its container is where this counts.
it.runIf(process.platform !== "win32")("finds the other form along the path alone, also beyond the write folders and for a link", async () => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "ave-linux-form-"))), folder = "비밀".normalize("NFD");
  try {
    mkdirSync(join(outside, folder));
    writeFileSync(join(outside, folder, "a.txt"), "");
    symlinkSync(join(project, "a/key.txt"), join(project, "été".normalize("NFD")));
    await new Promise(resolve => setTimeout(resolve, 80));
    const reads = vi.spyOn(fs, "readdirSync");
    syncBuiltinESMExports();
    const paths = async (rule: string) => (await held(rule.normalize("NFC"))).rows.map(row => (row as { path: string }).path.normalize("NFD"));
    try {
      expect(await paths(`Read(${outside}/비밀/a.txt)`)).toContain(join(outside, folder, "a.txt").normalize("NFD"));
      expect(reads.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(project))).toEqual([]);
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await paths(`Read(${outside}/비밀/*.txt)`)).toContain(join(outside, folder, "a.txt").normalize("NFD"));
    expect(await paths("Read(été)")).toContain(join(project, "a/key.txt"));
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

it.runIf(process.platform !== "win32")("closes every folder that can be written under an edit rule on a folder above, and not the run's own", async () => {
  const other = realpathSync(mkdtempSync(join(tmpdir(), "ave-linux-other-"))), own = realpathSync(mkdtempSync(join(tmpdir(), "ave-linux-own-")));
  try {
    for (const rule of ["Edit(/**)", "Edit(/)", "Edit(/*)", `Edit(${realpathSync(tmpdir())}/**)`]) {
      const result = await held(rule, { own: [own], allowWrite: [project, other, own], allowRead: [] });
      expect(result, rule).toMatchObject({ rows: [], unheld: [], mounts: 0, allowWrite: [own], allowRead: [project, other] });
    }
    // Only one of the folders: what lies in the other can still be written.
    expect(await held(`Edit(${other}/**)`, { own: [own], allowWrite: [project, other, own], allowRead: [] })).toMatchObject({ rows: [], allowWrite: [project, own], allowRead: [other] });
  } finally { for (const folder of [other, own]) rmSync(folder, { recursive: true, force: true }); }
});

it.runIf(process.platform !== "win32")("opens the run's own file alone under a read rule on a folder above, and leaves the container its own devices", async () => {
  const helper = join(project, "app/helper"), beside = join(project, "app/beside");
  for (const file of [helper, beside]) writeFileSync(file, "");
  const result = await held(`Read(${project}/**)`, { own: [helper], allowRead: [project, beside], allowWrite: [project] });
  expect(result).toMatchObject({ allowRead: [helper], allowWrite: [] });
  expect(result.rows).toEqual([expect.objectContaining({ path: project, reason: "read-boundary" })]);
  for (const rule of ["Read(/dev/**)", "Read(/dev/null)", "Edit(/dev/**)"]) expect((await held(rule)).rows, rule).toEqual([]);
  // A granted folder there is this computer's own.
  const shared = "/dev/shm/project";
  const inShared = (rule: string, over = {}) => held("", { denies: isolatedFileDenies(savedFileDenies(shared, [{ pattern: rule, action: "deny" }])), allowRead: [], allowWrite: [shared],
    lookups: { ...posixPolicyLookups(project, false), canonical: path => path }, ...over });
  for (const [rule, path] of [["Read(.env)", ".env"], ["Edit(.env)", ".env"], ["Read(private/**)", "private"]] as const) {
    expect((await inShared(rule)).rows, rule).toEqual([expect.objectContaining({ path: `${shared}/${path}` })]);
  }
  expect((await inShared("Read(.env)", { allowRead: [shared], allowWrite: [] })).rows).toHaveLength(1);
  // Nothing but the top level is asked by such a pattern.
  const top = (await held("Read(/*)", { allowRead: [], allowWrite: [] })).rows.map(row => (row as { path: string }).path);
  expect(top).toEqual((await held("Read(/)", { allowRead: [], allowWrite: [] })).rows.map(row => (row as { path: string }).path));
  for (const path of top) expect(path.lastIndexOf("/"), path).toBe(path.startsWith("/private/") ? 8 : 0);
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

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("reads a pattern below a folder kept in the other form like one below a folder spelled as it is", async () => {
  // As a Linux disk leaves the rule: its own form of the name leads nowhere there.
  const below = async (name: string, rest: string) => closed(await held("", { denies: [{ rule: "Read(x)", access: "read", path: `${project}/${name.normalize("NFC")}${rest}`, pattern: true }] }));
  symlinkSync("a", join(project, "링크".normalize("NFD")));
  expect(await below("링크", "/*.txt")).toContain("a/key.txt");
  const shut = join(project, "비밀".normalize("NFD"), "shut");
  mkdirSync(shut, { recursive: true });
  chmodSync(shut, 0o000);
  try { expect((await below("비밀", "/**/*.txt")).map(path => path.normalize("NFC"))).toContain("비밀/shut"); } finally { chmodSync(shut, 0o755); }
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
