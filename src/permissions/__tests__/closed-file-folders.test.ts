import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foldersOfClosedFiles } from "../closed-file-folders.js";
import { withSlashes } from "../kept-pattern-look-up.js";
import { isolatedFileDenies, savedFileDenies } from "../rules/scoped-rule-matcher.js";

describe("the files that saved rules close now", () => {
  let project = "";
  const at = (file: string) => withSlashes(join(project, file)).toLowerCase();
  const put = (file: string) => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), "made up");
  };
  const look = async (...rules: string[]) => {
    const denies = isolatedFileDenies(savedFileDenies(project, rules.map(pattern => ({ pattern, action: "deny" as const }))));
    return foldersOfClosedFiles(denies, [project], new AbortController().signal);
  };
  const closedBy = async (...rules: string[]) => [...new Set((await look(...rules)).closed.map(({ path }) => path.toLowerCase()))].sort();
  beforeEach(() => { project = realpathSync.native(mkdtempSync(join(tmpdir(), "closed-"))); });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it("finds them by a pattern and by a name, with the folders above them", async () => {
    for (const file of ["a/b/one.closed", "a/open.txt", "c/two.closed", "d/named.txt"]) put(file);
    expect(await closedBy("Read(**/*.closed)", "Edit(d/named.txt)")).toEqual(["a/b/one.closed", "c/two.closed", "d/named.txt"].map(at));
    const held = await look("Read(**/*.closed)", "Edit(d/named.txt)");
    expect([...new Set(held.folders.map(path => path.toLowerCase()))].sort()).toEqual(["a", "a/b", "c"].map(at));
    expect(held.heldBy(join(project, "a"))?.rule).toBe("Read(**/*.closed)");
    expect(held.heldBy(join(project, "d"))?.rule).toBe("Edit(d/named.txt)");
    expect(held.heldBy(join(project, "a", "open.txt"))).toBeUndefined();
  });

  it("finds a file that came after the last look", async () => {
    put("a/one.closed");
    expect(await closedBy("Read(**/*.closed)")).toEqual([at("a/one.closed")]);
    put("a/two.closed");
    expect(await closedBy("Read(**/*.closed)")).toEqual(["a/one.closed", "a/two.closed"].map(at));
  });

  it("does not go through a link to a folder", async () => {
    put("a/one.closed");
    symlinkSync(join(project, "a"), join(project, "link"), "junction");
    expect(await closedBy("Read(**/*.closed)")).toEqual([at("a/one.closed")]);
  });

  it.runIf(process.platform === "win32")("finds a name in another case", async () => {
    put("A/One.CLOSED");
    expect(await closedBy("Read(**/*.closed)")).toEqual([at("a/one.closed")]);
    expect((await look("Read(a/one.closed)")).heldBy(join(project, "A"))?.rule).toBe("Read(a/one.closed)");
  });
});
