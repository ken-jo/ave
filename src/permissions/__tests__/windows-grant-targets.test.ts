import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { win32 } from "node:path";
import * as facts from "../../shared/windows-path-facts.js";
import { expandWindowsGrantPath, pinWindowsGrantTargets, windowsGrantBase } from "../windows-grant-targets.js";

const locality = vi.hoisted(() => ({ refused: undefined as string | undefined }));
vi.mock("../../shared/local-path-io.js", async original => ({
  ...await original<typeof import("../../shared/local-path-io.js")>(),
  routeLocality: (path: string) => path === locality.refused ? "refused" : "local",
}));
vi.mock("node:os", async original => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

const SYMLINK = 0xa000000c;

type Row = Partial<Omit<facts.WindowsPathFacts, "ancestors">>;

/** Pin rows for a small drive: every component exists unless `disk` says otherwise. */
function serve(disk: Record<string, Row>) {
  const component = (path: string) => ({
    canonical: `\\\\?\\${path}`, exists: true as boolean | null, volumeSerial: "1", fileId: path, volumeSerialNumber: "1", fileIndex: null,
    directory: true, changeTime: "1", attributes: 16, reparseTag: 0, reparseTarget: null, ...disk[path],
  });
  const pin = (path: string): facts.WindowsPathFacts => {
    const ancestors = [component(win32.parse(path).root)];
    for (let at = path.indexOf("\\", 3); at !== -1; at = path.indexOf("\\", at + 1)) ancestors.push(component(path.slice(0, at)));
    // The native walk opens nothing below a link or a missing component.
    let below: boolean | null | undefined;
    const walk = (row: ReturnType<typeof component>) => {
      const seen = below === undefined ? row : { ...row, exists: below, canonical: null };
      if (below === undefined && (row.exists !== true || row.reparseTag !== 0)) below = row.exists === true ? null : false;
      return seen;
    };
    const walked = ancestors.map(walk);
    return { ...walk(component(path)), ancestors: walked };
  };
  return vi.spyOn(facts, "pinWindowsPaths").mockImplementation(paths => paths.map(pin));
}

const link = (reparseTarget: string | null): Row => ({ attributes: 0x410, reparseTag: SYMLINK, reparseTarget });
const resolveGrants = (paths: string[], allowMissing = true, validatePath: (path: string) => void = () => {}) =>
  pinWindowsGrantTargets(paths, { allowMissing, validatePath }).map(row => row.canonical);

beforeEach(() => { locality.refused = undefined; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("Windows grant targets", () => {
  it("follows absolute and relative links and keeps the order of the grants", () => {
    serve({ "C:\\work\\out": link("D:\\store"), "C:\\work\\near": link("sub\\real") });
    expect(resolveGrants(["C:\\work\\out\\cache\\a", "C:\\work\\plain", "C:\\work\\near\\b"]))
      .toEqual(["D:\\store\\cache\\a", "C:\\work\\plain", "C:\\work\\sub\\real\\b"]);
  });

  it("checks a link target as it is written, before `..` can hide a part of it", () => {
    const pin = serve({ "C:\\work\\out": link("D:\\dotted.\\..\\store"), "C:\\work\\near": link("spaced \\..\\real") });
    const refuse = (path: string) => { if (/[. ]\\/.test(path.replaceAll("\\..", ""))) throw new Error(`refused ${path}`); };
    expect(() => resolveGrants(["C:\\work\\out"], true, refuse)).toThrow("refused D:\\dotted.\\..\\store");
    expect(() => resolveGrants(["C:\\work\\near"], true, refuse)).toThrow("refused C:\\work\\spaced \\..\\real");
    expect(pin.mock.calls.map(([paths]) => paths)).toEqual([["C:\\work\\out"], ["C:\\work\\near"]]);
  });

  it("refuses a link that leads to a path not proven local", () => {
    const pin = serve({ "C:\\work\\out": link("Z:\\share") });
    locality.refused = "Z:\\share";
    expect(() => resolveGrants(["C:\\work\\out"])).toThrow("names no proven local path: Z:\\share");
    expect(pin).toHaveBeenCalledOnce();
  });

  it("refuses a link without a readable target, an unknown reparse point and a link circle", () => {
    serve({
      "C:\\work\\blind": link(null),
      "C:\\work\\cloud": { attributes: 0x410, reparseTag: 0xa0000999 },
      "C:\\work\\one": link("C:\\work\\two"), "C:\\work\\two": link("C:\\work\\one"),
    });
    expect(() => resolveGrants(["C:\\work\\blind"])).toThrow("link target is unproven: C:\\work\\blind");
    expect(() => resolveGrants(["C:\\work\\cloud"])).toThrow("identity is unproven (reparse point refused): C:\\work\\cloud");
    expect(() => resolveGrants(["C:\\work\\one"])).toThrow("link resolution limit");
  });

  it("names a missing path from its last existing parent only where missing grants are allowed", () => {
    serve({ "C:\\work": { canonical: "\\\\?\\C:\\Work" }, "C:\\work\\new": { exists: false, canonical: null } });
    expect(resolveGrants(["C:\\work\\new\\leaf"])).toEqual(["C:\\Work\\new\\leaf"]);
    expect(() => resolveGrants(["C:\\work\\new\\leaf"], false)).toThrow("identity is unproven");
    serve({ "C:\\work": { canonical: null }, "C:\\work\\new": { exists: false, canonical: null } });
    expect(() => resolveGrants(["C:\\work\\new"])).toThrow("identity is unproven: C:\\work\\new");
    expect(() => resolveGrants(["C:\\work"])).toThrow("identity is unproven: C:\\work");
  });
});

describe("Windows grant expansion", () => {
  it("expands profile references and finds the fixed folder of a pattern", () => {
    vi.mocked(homedir).mockReturnValue("C:\\Users\\alice");
    vi.stubEnv("USERPROFILE", "C:\\Users\\alice");
    const grant = expandWindowsGrantPath("%USERPROFILE%/cache/*.log");
    expect(grant.entry).toBe("C:\\Users\\alice\\cache\\*.log");
    expect(windowsGrantBase(grant)).toBe("C:\\Users\\alice\\cache\\");
    expect(windowsGrantBase(expandWindowsGrantPath("~/tools"))).toBe("C:\\Users\\alice\\tools");
    expect(windowsGrantBase(expandWindowsGrantPath({ path: "c:/data/x", literal: true }))).toBe("C:\\data\\x");
  });

  it("refuses a reference that stays unexpanded or brings glob characters", () => {
    vi.mocked(homedir).mockReturnValue("C:\\Users\\[alice]");
    vi.stubEnv("USERPROFILE", "C:\\Users\\[alice]");
    expect(() => expandWindowsGrantPath("C:\\%UNSET_GRANT_NAME%\\x")).toThrow("percent sign after expansion");
    expect(() => expandWindowsGrantPath("%USERPROFILE%\\x")).toThrow("USERPROFILE value contains glob characters");
    expect(() => expandWindowsGrantPath("~\\x")).toThrow("USERPROFILE value contains glob characters");
    vi.mocked(homedir).mockReturnValue("C:\\Users\\alice");
    vi.stubEnv("USERPROFILE", "C:\\Users\\alice");
    expect(() => expandWindowsGrantPath("C:\\*\\%USERPROFILE%\\x")).toThrow("before a profile reference");
  });
});
