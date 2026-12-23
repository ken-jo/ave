import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toForwardSlashes } from "../sandbox-path-spelling.js";
import { expandGlobPattern, literalReadings } from "../windows-glob-walk.js";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

let root: string;
let realFs: typeof import("node:fs");

beforeEach(async () => {
  realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  root = toForwardSlashes(mkdtempSync(join(realpathSync.native(tmpdir()), "ave-glob-walk-")));
});
afterEach(() => {
  vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);
  rmSync(root, { recursive: true, force: true });
});

function file(...parts: string[]) {
  const path = join(root, ...parts);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  return toForwardSlashes(path);
}
const expand = (pattern: string, anchor?: string) => expandGlobPattern(pattern, { anchor }).map(toForwardSlashes).sort();

describe("Windows glob walk", () => {
  it("matches below a folder whose own name holds brackets and refuses another anchor", () => {
    const key = file("data[1]", "sub", "a.key");
    file("data1", "sub", "a.key");
    expect(expand(`${root}/data[1]/**/*.key`, `${root}/data[1]`)).toEqual([key]);
    expect(() => expand(`${root}/data[1]/*.key`, `${root}/data[2]`)).toThrow("does not lie beneath the anchor");
    expect(expand("/*/*.key")).toEqual([]);
  });

  it("keeps the other matches when one folder cannot be listed", () => {
    const key = file("open", "a.key");
    file("closed", "b.key");
    vi.mocked(readdirSync).mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
      if (toForwardSlashes(dir) === `${root}/closed`) throw Object.assign(new Error("Unreadable"), { code: "EACCES" });
      return realFs.readdirSync(dir, opts);
    }) as typeof readdirSync);
    expect(expand(`${root}/**/*.key`)).toEqual([key]);
  });

  it("does not go through a linked folder, also when the listing gives no types", () => {
    const key = file("tree", "dir", "a.key");
    file("zone", "b.key");
    symlinkSync(join(root, "zone"), join(root, "tree", "link"), "junction");
    expect(expand(`${root}/tree/**/*.key`)).toEqual([key]);
    vi.mocked(readdirSync).mockImplementation(((dir: string, opts: { withFileTypes: true }) => {
      const no = () => false;
      return [...realFs.readdirSync(dir, opts).map(entry => entry.name), "vanished"].map(name => ({
        name, isFile: no, isDirectory: no, isSymbolicLink: no, isFIFO: no, isSocket: no, isCharacterDevice: no, isBlockDevice: no,
      }));
    }) as unknown as typeof readdirSync);
    expect(expand(`${root}/tree/**/*.key`)).toEqual([key]);
  });
});

describe("literal readings of a pattern", () => {
  const readings = (spelling: string, kind: "allow" | "deny") => literalReadings(spelling, kind, { isPattern: path => /[*?[\]]/.test(path) })
    .map(reading => reading.glob ? { ...reading, anchor: toForwardSlashes(reading.anchor), path: toForwardSlashes(reading.path) } : { ...reading, path: toForwardSlashes(reading.path) });

  it("reads an existing name with brackets as that name, for the whole path or as the start of a pattern", () => {
    file("app[1]", "src[2]", "a");
    const whole = `${root}/app[1]/src[2]`;
    expect(readings(whole, "allow")).toEqual([
      { glob: false, path: whole },
      { glob: true, anchor: `${root}/app[1]`, path: whole },
    ]);
    expect(readings(`${root}/app[1]/*.key`, "deny")).toEqual([
      { glob: true, anchor: `${root}/app[1]`, path: `${root}/app[1]/*.key` },
    ]);
    expect(readings(`${root}/absent[1]/*.key`, "deny")).toEqual([]);
    expect(readings(`${root}/plain`, "deny")).toEqual([]);
  });

  it("does not let an allow follow a link that carries the name, while a deny still covers it", () => {
    mkdirSync(join(root, "zone"));
    symlinkSync(join(root, "zone"), join(root, "app[1]"), "junction");
    expect(readings(`${root}/app[1]`, "allow")).toEqual([]);
    expect(readings(`${root}/app[1]`, "deny")).toHaveLength(1);
    mkdirSync(join(root, "real[1]"));
    symlinkSync(join(root, "zone"), join(root, "real[1]", "sub"), "junction");
    expect(readings(`${root}/real[1]/sub/*.key`, "allow")).toEqual([]);
    expect(readings(`${root}/real[1]/sub/*.key`, "deny")).toHaveLength(1);
  });
});
