import { describe, expect, it } from "vitest";
import { isWindowsPathAtOrUnder } from "../../shared/windows-paths/containment.js";
import { indexMxcPaths } from "../mxc-path-index.js";

describe("ranked path containment", () => {
  it.each([0, 4, 5, 64])("matches a direct scan with %i additional siblings", count => {
    const paths = [
      ...Array.from({ length: count }, (_, index) => `C:\\work\\branch${index}`),
      "C:\\work\\branch", "c:/WORK/branch/", "D:\\", "\\\\host\\share\\dir",
    ];
    const covers = indexMxcPaths(paths);
    for (const child of [
      ...paths, "c:/work/./branch/child", "C:\\work\\branch-other", "C:\\work\\branch1\\..\\branch",
      "D:\\child", "E:\\child", "\\\\HOST\\share\\dir\\child", "\\\\host\\share\\directory",
    ]) {
      const expected = paths.flatMap((parent, index) => isWindowsPathAtOrUnder(child, parent) ? [index] : []);
      const matched: number[] = [];
      expect(covers(child), child).toBe(expected.length > 0);
      covers(child, (_parent, index) => {
        matched.push(index);
        return false;
      });
      expect(matched, child).toEqual(expected);
    }
  });

  it("keeps the original candidate order and considers another ancestor after a carve-out", () => {
    const siblings = Array.from({ length: 12 }, (_, i) => `C:\\work\\other${i}`);
    const paths = ["C:\\work", ...siblings, "C:\\work\\nested", "C:\\work\\nested\\leaf"];
    const covers = indexMxcPaths(paths);
    const visited: string[] = [];
    expect(covers("C:\\work\\nested\\leaf", parent => {
      visited.push(parent);
      return parent === "C:\\work\\nested";
    })).toBe(true);
    expect(visited).toEqual(["C:\\work", "C:\\work\\nested"]);
    expect(covers("C:\\work", (_parent, index) => index !== 0)).toBe(false);
  });
});
