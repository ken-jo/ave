import { win32 as winPath } from "node:path";
import { describe, expect, it } from "vitest";
import { foldPath, isWindowsPathAtOrUnder } from "../windows-path-containment.js";

describe("foldPath", () => {
  it.each([
    [String.raw`C:\Work\Repo`, String.raw`c:\work\repo`],
    [String.raw`c:\work\.git`, String.raw`c:\work\.git`],
    [String.raw`C:\work\...`, String.raw`c:\work\...`],
    [String.raw`C:\work\..data\a.`, String.raw`c:\work\..data\a.`],
    [String.raw`C:\work\name `, String.raw`c:\work\name `],
    ["C:\\work\\repo\\", String.raw`c:\work\repo`],
    ["C:\\work\\\\repo\\\\", String.raw`c:\work\repo`],
    [String.raw`C:/Work/repo`, String.raw`c:\work\repo`],
    [String.raw`C:\work/repo`, String.raw`c:\work\repo`],
    [String.raw`C:\work\.\repo`, String.raw`c:\work\repo`],
    [String.raw`C:\work\..\repo`, String.raw`c:\repo`],
    [String.raw`C:\work\repo\..`, String.raw`c:\work`],
    [String.raw`C:\work\repo\.`, String.raw`c:\work\repo`],
    [String.raw`C:\..\work`, String.raw`c:\work`],
    ["C:\\", "c:\\"],
    [String.raw`\\Server\Share\Folder`, String.raw`\\server\share\folder`],
    [String.raw`\\?\C:\Work`, String.raw`\\?\c:\work`],
    [String.raw`Work\Repo`, String.raw`work\repo`],
  ])("folds %j to %j", (path, folded) => {
    expect(foldPath(path)).toBe(folded);
  });

  it("gives every short drive path the form that full normalization gives", () => {
    const parts = ["a", "B.txt", ".", "..", "...", ".x", "x.", "", "a/b", "s:t", "CON"];
    const paths = parts.flatMap(a => parts.flatMap(b => parts.map(c => ["C:", a, b, c].join("\\"))));
    const normalized = (path: string) => {
      const full = winPath.normalize(path).replace(/[\\/]+$/u, "");
      return (full.endsWith(":") ? `${full}\\` : full).toLowerCase();
    };
    expect(paths.filter(path => foldPath(path) !== normalized(path))).toEqual([]);
  });
});

describe("isWindowsPathAtOrUnder", () => {
  it.each([
    [String.raw`C:\Work\repo`, String.raw`c:\work\Repo`, true],
    [String.raw`C:\work\repo\src`, "C:\\work\\repo\\", true],
    [String.raw`C:\work\repository`, String.raw`C:\work\repo`, false],
    [String.raw`C:\work\repo\..\other`, String.raw`C:\work\repo`, false],
    [String.raw`C:\work`, "C:\\", true],
    [String.raw`D:\work`, "C:\\", false],
  ])("places %j at or under %j: %s", (child, parent, inside) => {
    expect(isWindowsPathAtOrUnder(child, parent)).toBe(inside);
  });
});
