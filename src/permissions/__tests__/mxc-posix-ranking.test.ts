import { readFileSync } from "node:fs";
import type { ContainerBackend } from "../../shared/container-platform.js";
import { describe, expect, it } from "vitest";
import {
  _assertPosixDenyOutcomesForTest, _rankPosixContainerRowsForTest,
  PosixContainerPolicyError, rankPosixContainerRows, type PosixPolicyLookups, type PosixPolicyRefusal,
} from "../mxc-posix.js";
import { posixExecutableReadRoot } from "../../shared/posix-executable-read-root.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, type PolicyFloorRow, type PolicyGrantRow } from "../policy-model.js";
import { buildSeatbeltShellProfile, rankSeatbeltPolicy } from "../seatbelt-profile.js";

const lookups: PosixPolicyLookups = {
  home: "/users/example", foldsCase: false,
  children: () => [],
  exists: (path) => !path.includes("/missing"),
  readable: () => true,
  directoryIdentity: (path) => path.includes("/missing") ? undefined : { device: 1n, inode: 2n },
  canonical: (path) => path.replace(/^\/tmp(?=\/|$)/u, "/private/tmp"),
};

const read = (path: string) => policyGrantRow(path, "ro", "launch-grant", true);
const write = (path: string) => policyGrantRow(path, "rw", "launch-grant", true);
const pierce = (path: string) => policyGrantRow(path, "ro", "floor-pierce", true);
const deny = (path: string, reason: Exclude<PolicyFloorRow["reason"], "protected-name"> = "read-boundary") =>
  policyFloorRow(path, "denied", reason, true);
const protect = (path: string) => policyFloorRow(path, "ro", "protected-name", true);
const model = (floors: PolicyFloorRow[], ...launchGrants: PolicyGrantRow[]) =>
  buildPolicyModel({ floors, launchGrants, userGrants: [], extensionManifests: [] });

describe("POSIX container filesystem ranking", () => {
  it("refuses an unmeasured backend rule", () => {
    const rank = () => rankPosixContainerRows(model([]), "unknown-backend" as ContainerBackend, lookups);
    expect(rank).toThrow(PosixContainerPolicyError);
    expect(rank).toThrow(expect.objectContaining({ code: "backend-unmeasured" }));
  });

  it.each(["constructor", "toString", "__proto__"])("refuses inherited backend name %s", (backend) => {
    expect(() => rankPosixContainerRows(model([], read("/work")), backend as ContainerBackend, lookups))
      .toThrow(expect.objectContaining({ code: "backend-unmeasured" }));
  });

  it.each([
    ["~/work/**", "pattern-row"],
    ["/work/.git/[h]ooks", "pattern-row"],
    ["work/relative", "relative-row"],
  ] as const satisfies readonly (readonly [string, PosixPolicyRefusal])[])("refuses unrepresentable spelling %s", (path, code) => {
    expect(() => rankPosixContainerRows(model([policyFloorRow(path, "ro", "protected-name", false)]), "seatbelt", lookups)).toThrow(expect.objectContaining({ code }));
  });

  it("expands home, canonicalizes paths, drops missing grants and introduces no roots", () => {
    expect(rankPosixContainerRows(model([], read("~/work"), write("/tmp/work/"), read("/missing")), "seatbelt", lookups))
      .toMatchObject({ readwrite: ["/private/tmp/work"], readonly: ["/users/example/work"], denied: [] });
  });

  it("propagates a canonicalization failure", () => {
    const error = new Error("Cannot inspect the path");
    expect(() => rankPosixContainerRows(model([], read("/work")), "seatbelt", {
      ...lookups, canonical: () => { throw error; },
    })).toThrow(error);
  });

  it("reads a macOS app bundle's whole Contents for its executable, and only the executable's folder otherwise", () => {
    expect(posixExecutableReadRoot("/Applications/Ave.app/Contents/MacOS/Ave", "darwin")).toBe("/Applications/Ave.app/Contents");
    expect(posixExecutableReadRoot("/work/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", "darwin"))
      .toBe("/work/node_modules/electron/dist/Electron.app/Contents");
    expect(posixExecutableReadRoot("/opt/ave/runtime", "darwin")).toBe("/opt/ave");
    expect(posixExecutableReadRoot("/work/Contents/MacOS/tool", "darwin")).toBe("/work/Contents/MacOS");
    expect(posixExecutableReadRoot("/work/Ave.app/Contents/MacOS/Ave", "linux")).toBe("/work/Ave.app/Contents/MacOS");
  });

  it("keeps a bundle's Contents readable under a crowded carved folder, and a user deny over the bundle still drops it", () => {
    // A deny under /private/tmp carves it; its many siblings exceed the grant limit, so all of them are withheld.
    const crowded: PosixPolicyLookups = { ...lookups, canonical: (path) => path, children: (folder) => folder === "/private/tmp"
      ? Array.from({ length: 450 }, (_, index) => `lane-${index}`) : [] };
    const bundle = "/private/tmp/w1/node_modules/electron/dist/Electron.app";
    const frameworks = `${bundle}/Contents/Frameworks/Electron Framework.framework/Electron Framework`;
    const rank = (runtime: string, ...floors: PolicyFloorRow[]) => rankPosixContainerRows(
      model([deny("/private/tmp/ave-state/plugins"), ...floors], read("/"), read(runtime), read("/private/tmp/ave-state/plugins/Kit")), "seatbelt", crowded);
    const readable = (rows: readonly string[]) => rows.some(row => frameworks.startsWith(`${row}/`));
    // Control: the executable's folder alone leaves the frameworks beside it to the carve, which withheld them.
    const macos = rank(posixExecutableReadRoot(`${bundle}/Contents/MacOS/Electron`, "linux"));
    expect(macos.carvedReadLimitedAt).toContain("/private/tmp");
    expect(readable(macos.readonly)).toBe(false);
    expect(readable(rank(posixExecutableReadRoot(`${bundle}/Contents/MacOS/Electron`, "darwin")).readonly)).toBe(true);
    expect(readable(rank(`${bundle}/Contents`, deny(bundle, "user-deny")).readonly)).toBe(false);
  });

  it("renders the read deny strictly inside the runtime bundle grant, where no write is allowed", () => {
    const runtime = posixExecutableReadRoot("/work/Ave.app/Contents/MacOS/Ave", "darwin");
    const blocked = `${runtime}/Frameworks/Private`;
    const policy = model([deny(blocked, "user-deny")], read(runtime));
    const grants = rankSeatbeltPolicy(policy, lookups);
    const rules = buildSeatbeltShellProfile({ model: policy, grants, lookups, unixSocketRoots: [], proxyPort: 12345 }).split("\n");
    const allowRule = rules.indexOf(`(allow file-read* (subpath "${runtime}"))`);
    const denyRule = rules.findIndex((rule) => rule.startsWith("(deny ") && rule.includes(`(subpath "${blocked}")`)
      && rule.includes(" file-read* "));
    expect(rules.filter((rule) => rule.startsWith("(allow ") && rule.includes("file-write*") && !rule.includes("/dev/null"))).toEqual([]);
    expect(allowRule).toBeGreaterThanOrEqual(0);
    expect(denyRule).toBeGreaterThan(allowRule);
  });

  it("uses path segments and folds aliases only on a case-folding volume", () => {
    const policy = model([deny("/private/tmp/A", "user-deny")], read("/tmp/a/child"), read("/tmp/AB"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups).readonly).toEqual(["/private/tmp/a/child", "/private/tmp/AB"]);
    expect(rankPosixContainerRows(policy, "seatbelt", { ...lookups, foldsCase: true }).readonly).toEqual(["/private/tmp/AB"]);
  });

  it("drops floored reads and keeps a read opened by a host pierce", () => {
    const policy = model([deny("/work/secret", "secrets")],
      read("/work/secret/private"), read("/work/secret/allowed/leaf"), pierce("/work/secret/allowed"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups))
      .toMatchObject({ readwrite: [], readonly: ["/work/secret/allowed/leaf"], denied: [] });
  });

  it("does not keep write access beneath a read-only floor pierce", () => {
    const policy = model([deny("/sealed", "secrets")], write("/sealed/history"), pierce("/sealed/history"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups))
      .toMatchObject({ readwrite: [], readonly: ["/sealed/history"], denied: [] });
  });

  it("keeps a precisely pierced floor read-only under a wider write grant", () => {
    const policy = model([deny("/work/sealed", "secrets")],
      write("/work"), read("/work/sealed"), pierce("/work/sealed"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups))
      .toMatchObject({ readwrite: ["/work"], readonly: ["/work/sealed"], denied: [] });
  });

  it("allows a pierce and a wider grant when the pierce names the secret floor exactly", () => {
    const policy = model([deny("/work/secret", "secrets")], read("/work"), read("/work/secret"), pierce("/work/secret"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups).denied).toEqual([]);
  });

  it("refuses a pierce beneath a user deny after canonicalization", () => {
    const policy = model([deny("/private/tmp/secret", "user-deny")], pierce("/tmp/secret/allowed"));
    expect(() => rankPosixContainerRows(policy, "seatbelt", lookups))
      .toThrow(expect.objectContaining({ code: "user-deny-covers-pierce" }));
  });

  it("keeps the write floor readable whether present or absent and retains enclosing read denies", () => {
    const policy = model([
      protect("/work/.git/hooks"), protect("/work/missing/hooks"),
      protect("/work/blocked/control"), deny("/work/blocked"),
      protect("/elsewhere"), protect("/read-only/control"),
    ], write("/work"), write("/work/.git/hooks/file"), read("/read-only"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups)).toMatchObject({
      readwrite: ["/work"],
      readonly: ["/read-only", "/work/.git/hooks/file", "/work/.git/hooks", "/work/missing/hooks"],
      denied: ["/work/blocked"],
    });
  });

  it("demotes a grant wholly beneath the write floor", () => {
    const policy = model([protect("/work/control")], write("/work/control/new"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups))
      .toMatchObject({ readwrite: [], readonly: ["/work/control/new"], denied: [] });
  });

  it("drops a grant equal to a read deny and omits unreached denies", () => {
    const policy = model([deny("/work/private"), deny("/elsewhere", "ave-home")], read("/work/private"));
    expect(rankPosixContainerRows(policy, "seatbelt", lookups))
      .toMatchObject({ readwrite: [], readonly: [], denied: [] });
  });

  it("opens a narrower grant without emitting its enclosing deny", () => {
    const policy = model([deny("/work/private", "ave-home")], read("/work"), read("/work/private/allowed"));
    expect(rankPosixContainerRows(policy, "seatbelt", {
      ...lookups, children: (path) => path === "/work" ? ["private", "public"] : [],
    })).toMatchObject({ readwrite: [], readonly: ["/work/private/allowed", "/work/public"], denied: [] });
  });

  it("keeps a carved Library child readable with a nested deny in the deny block", () => {
    const home = lookups.home;
    const library = `${home}/Library`;
    const keychains = `${library}/Keychains`;
    const ave = `${home}/.ave`;
    const children = (path: string) => path === home ? ["Library", ".ave"] : [];
    const ranked = rankPosixContainerRows(model([deny(ave, "ave-home"), deny(keychains, "secrets")],
      read(home), read(`${ave}/open`)), "seatbelt", { ...lookups, children });
    expect(ranked.readonly).toContain(library);
    expect(ranked.denied).toContain(keychains);
  });

  it("carves broad reads and writes around private roots and resolves aliases before granting children", () => {
    const home = "/private/tmp/home";
    const ave = `${home}/.ave`;
    const folders: Record<string, string[]> = {
      "/": ["bin", "dev", "tmp", "dangling", "private", "work"],
      "/private": ["tmp", "var"],
      "/private/tmp": ["home", "alias", "notes"],
      [home]: [".ave", ".ssh", "Documents", "public.txt"],
    };
    const policy = model([
      deny(ave, "ave-home"), deny(`${home}/.ssh`, "secrets"),
      deny(`${ave}/sessions`, "secrets"), deny("/work/blocked", "user-deny"),
      protect("/work/.git/hooks"),
    ], read("/"), write(home), write("/work"), write(`${ave}/sandbox/own`),
    read(`${ave}/plugin`), read(`${ave}/sessions/access`), pierce(`${ave}/sessions/access`));
    const result = rankPosixContainerRows(policy, "seatbelt", {
      ...lookups,
      children: (path) => {
        if (path === ave || path.startsWith(`${ave}/`)) throw new Error("Do not enumerate the denied subtree");
        return folders[path] ?? [];
      },
      canonical: (path) => {
        if (path === "/dangling") throw Object.assign(new Error("Dangling link"), { code: "ENOENT" });
        if (path === "/private/tmp/alias") return home;
        return lookups.canonical(path);
      },
    });
    expect(result).toMatchObject({
      readwrite: ["/work", `${ave}/sandbox/own`, `${home}/Documents`, `${home}/public.txt`],
      readonly: [
        `${ave}/plugin`, `${ave}/sessions/access`, "/bin", "/private/var", "/private/tmp/notes",
        "/work/.git/hooks",
      ],
      denied: ["/work/blocked"],
    });
  });

  // A plugin's install root under the Ave home is a read grant and also the folder above its data write root. It sits
  // wholly inside the carved home deny, so it stays a grant of its own: no carve of its children, and no carve budget
  // spent above it (a large home or temp folder) can take its code away.
  it.each([3, 401])("keeps a read grant inside a carved deny whole when another grant sits beneath it (%i entries above)", (count) => {
    const ave = "/users/example/.ave";
    const plugin = `${ave}/plugins/p`;
    const result = rankPosixContainerRows(model([deny(ave, "ave-home")], read("/"), read(plugin), write(`${plugin}/data`)), "seatbelt", {
      ...lookups,
      children: (path) => {
        if (path === plugin || path.startsWith(`${plugin}/`)) throw new Error("Do not enumerate a folder that is a grant");
        return path === "/" ? Array.from({ length: count }, (_, index) => `entry-${index}`) : [];
      },
    });
    expect(result.readwrite).toEqual([`${plugin}/data`]);
    expect(result.readonly).toContain(plugin);
    expect(result.ungrantedDenies).toEqual([ave]);
  });

  it("does not enumerate the folders between a kept grant and a deeper grant beneath it", () => {
    const ave = "/users/example/.ave";
    const plugin = `${ave}/plugins/p`;
    const result = rankPosixContainerRows(model([deny(ave, "ave-home")], read("/"), read(plugin), write(`${plugin}/a/b/data`)), "seatbelt", {
      ...lookups,
      children: (path) => {
        if (path === plugin || path.startsWith(`${plugin}/`)) throw new Error(`Do not enumerate ${path}: a kept grant covers it`);
        return [];
      },
    });
    expect(result.readwrite).toEqual([`${plugin}/a/b/data`]);
    expect(result.readonly).toContain(plugin);
    expect(result.readonly.filter(row => row.startsWith(`${plugin}/`))).toEqual([]);
  });

  it.each([401, 2001])("withholds the whole folder that exceeds the carve budget with %i entries", (count) => {
    const result = rankPosixContainerRows(model([], read("/"), write("/work")), "seatbelt", {
      ...lookups, children: () => Array.from({ length: count }, (_, index) => `entry-${index}`),
    });
    expect(result).toMatchObject({ readwrite: ["/work"], readonly: [], denied: [], carvedReadLimitedAt: ["/"] });
  });

  it("refuses 401 distinct admitted leaves and names the first grant over the cap", () => {
    const leaves = Array.from({ length: 401 }, (_, index) => read(`/admitted/leaf-${index}`));
    expect(() => rankPosixContainerRows(model([], ...leaves), "seatbelt", lookups))
      .toThrow(expect.objectContaining({ code: "grant-limit-exceeded", message: expect.stringContaining("/admitted/leaf-400") }));
  });

  it("counts required read-only floor rows and deduplicates them against admitted grants", () => {
    const floor = "/work/control";
    const leaves = Array.from({ length: 399 }, (_, index) => read(`/admitted/leaf-${index}`));
    const full = rankPosixContainerRows(model([protect(floor)], write("/work"), ...leaves.slice(1), read(floor)), "seatbelt", lookups);
    expect(full.readonly).toHaveLength(399);
    expect(full.readwrite).toEqual(["/work"]);
    expect(() => rankPosixContainerRows(model([protect(floor)], write("/work"), ...leaves), "seatbelt", lookups))
      .toThrow(expect.objectContaining({ code: "grant-limit-exceeded", message: expect.stringContaining(floor) }));
  });

  it("uses the last grant slot when a retained deny already enforces a write floor", () => {
    const leaves = Array.from({ length: 398 }, (_, index) => read(`/admitted/leaf-${index}`));
    const policy = model([protect("/work/blocked/control"), deny("/work/blocked")], read("/"), write("/work"), ...leaves);
    const result = rankPosixContainerRows(policy, "seatbelt", {
      ...lookups, children: () => ["public"],
    });
    expect(result.readonly).toHaveLength(399);
    expect(result.readonly).toContain("/public");
    expect(result.denied).toEqual(["/work/blocked"]);
    expect(result.carvedReadLimitedAt).toBeUndefined();
  });

  it("refuses an unreadable chain by name", () => {
    const policy = model([deny("/work/private", "ave-home")], read("/work"), read("/work/private/open"));
    expect(() => rankPosixContainerRows(policy, "seatbelt", {
      ...lookups, children: () => { throw new Error("Cannot enumerate directory"); },
    })).toThrow(expect.objectContaining({ code: "chain-unreadable", message: expect.stringContaining("/work") }));
  });

  it("keeps both rows when the backend gives precedence to the most specific rule", () => {
    const policy = model([deny("/work/private")], read("/work"), write("/work/private/allowed"));
    expect(_rankPosixContainerRowsForTest(policy, "most-specific", lookups)).toMatchObject({
      readwrite: ["/work/private/allowed"], readonly: ["/work"], denied: ["/work/private"],
    });
  });

  it("keeps an inner deny when a nearer grant outranks its ancestor deny", () => {
    const outer = "/work/private";
    const inner = "/work/private/reopened/secret";
    const policy = model([deny(inner), deny(outer), deny(`${inner}/nested`)],
      read("/work"), read("/work/private/reopened"));
    const ranked = rankPosixContainerRows(policy, "bubblewrap", lookups);
    expect(ranked).toMatchObject({ readonly: ["/work", "/work/private/reopened"], denied: [inner, outer] });
  });

  it("gives an equal-path deny precedence for bubblewrap", () => {
    const ranked = rankPosixContainerRows(model([deny("/work/private")], read("/work"), write("/work/private")), "bubblewrap", lookups);
    expect(ranked).toMatchObject({ readwrite: [], readonly: ["/work"], denied: ["/work/private"] });
  });

  it("opens only readable root children outside the private mounts", () => {
    const rootLookups = {
      ...lookups,
      children: () => ["bin", "dev", "proc", "root", "run", "system-link", "sys", "tmp", "usr"],
      canonical: (path: string) => ({ "/bin": "/usr/bin", "/system-link": "/run/host" })[path] ?? path,
      readable: (path: string) => path !== "/root",
    };
    const ranked = rankPosixContainerRows(model([], read("/")), "bubblewrap", rootLookups);
    expect(ranked.readonly).toEqual(["/sys", "/tmp", "/usr"]);
  });

  it("rejects a writable root even when a deny also names it", () => {
    expect(() => rankPosixContainerRows(model([deny("/")], write("/")), "bubblewrap", lookups))
      .toThrow(expect.objectContaining({ code: "root-write-grant" }));
  });

  it("pins each existing folder between a write grant and a protected row", () => {
    const pins = ["/work/.git", "/work/.ave/nested", "/work/.ave"];
    const ranked = rankPosixContainerRows(model([
      protect("/work/.git/hooks"), deny("/work/.ave/nested/hooks"),
      protect("/work/direct"), deny("/views/upper/lower"),
    ], write("/work"), read("/views")), "bubblewrap", lookups);
    expect(ranked.pins).toEqual(pins);
    expect(ranked.readwrite).toEqual(["/work", ...pins]);
    expect(ranked.readonly).toContain("/work/.git/hooks");
    expect(ranked.denied).toContain("/work/.ave/nested/hooks");
  });

  it("pins each existing folder between nested write roots", () => {
    const ranked = rankPosixContainerRows(model([protect("/repo/packages/app/.vscode")],
      write("/repo"), write("/repo/packages/app/nested/inner"), write("/repo/packages/app")), "bubblewrap", lookups);
    expect(ranked.pins).toEqual(["/repo/packages/app/nested", "/repo/packages"]);
    expect(ranked.readwrite).toEqual(expect.arrayContaining(["/repo", "/repo/packages/app", "/repo/packages/app/nested/inner"]));
    const separate = rankPosixContainerRows(model([], write("/repo"), write("/other/deep")), "bubblewrap", lookups);
    expect(separate.pins).toEqual([]);
  });

  it("keeps and pins a write floor inside a write grant below a read deny", () => {
    const ranked = rankPosixContainerRows(model([
      deny("/work/private"), protect("/work/private/open/.git/hooks"),
    ], read("/work"), write("/work/private/open")), "bubblewrap", lookups);
    expect(ranked.pins).toEqual(["/work/private/open/.git"]);
    expect(ranked.readonly).toContain("/work/private/open/.git/hooks");
    expect(ranked.denied).toEqual(["/work/private"]);
  });

  it("pins missing parents and projects absent protected rows as writable-grant masks", () => {
    const missing = "/work/missing/deep/control";
    const ranked = rankPosixContainerRows(model([
      protect(missing), deny("/views/missing/secret"), protect("/work/view/missing/control"),
    ], write("/work"), read("/views"), read("/work/view")), "bubblewrap", lookups);
    expect(ranked.readonly).toEqual(["/views", "/work/view"]);
    expect(ranked.denied).toEqual([missing]);
    expect(ranked.readwrite).toEqual(["/work", "/work/missing/deep", "/work/missing"]);
    expect(ranked.placeholders).toEqual([{
      path: missing, ancestor: "/work", device: 1n, inode: 2n, parents: ["/work/missing", "/work/missing/deep"],
    }]);
  });

  it("counts a pin against the container row limit", () => {
    const leaves = Array.from({ length: 398 }, (_, index) => read(`/read/leaf-${index}`));
    const path = "/work/.git/hooks";
    const noPin = { ...lookups, directoryIdentity: () => undefined };
    const policy = model([protect(path)], write("/work"), ...leaves);
    expect(rankPosixContainerRows(policy, "bubblewrap", noPin).pins).toEqual([]);
    expect(() => rankPosixContainerRows(policy, "bubblewrap", lookups))
      .toThrow(expect.objectContaining({ code: "grant-limit-exceeded" }));
  });

  it("preserves the Seatbelt lists for a carved read", () => {
    const policy = model([deny("/work/private", "ave-home")], read("/work"), write("/work/private/allowed"));
    const { readwrite, readonly, denied } = rankPosixContainerRows(policy, "seatbelt", {
      ...lookups, children: (path) => path === "/work" ? ["private", "public"] : [],
    });
    expect(`${JSON.stringify({ readwrite, readonly, denied }, null, 2)}\n`)
      .toBe(readFileSync(new URL("./fixtures/seatbelt-ranked-filesystem.json", import.meta.url), "utf8"));
  });

  it("refuses an effective deny lost beneath a nearer grant", () => {
    expect(() => _assertPosixDenyOutcomesForTest(["/work/private/reopened/secret"], [], {
      readwrite: [], readonly: ["/work", "/work/private/reopened"], denied: ["/work/private"],
    }, lookups.foldsCase, "most-specific")).toThrow(expect.objectContaining({
      code: "deny-without-outcome", message: expect.stringContaining("/work/private/reopened/secret"),
    }));
  });

  it("refuses a deny that a grant reaches without a stamp", () => {
    expect(() => _assertPosixDenyOutcomesForTest(["/work/private"], [],
      { readwrite: [], readonly: ["/work"], denied: [] }, lookups.foldsCase))
      .toThrow(expect.objectContaining({ code: "deny-without-outcome" }));
  });

  it("deduplicates canonical spellings and removes grants and denies shadowed at the same precedence", () => {
    const policy = model([deny("/work/private/"), deny("/work/private/child"), deny("/Work/Private")],
      write("/work"), read("/work/"), write("/Work"), read("/tmp"), read("/private/tmp/"));
    expect(rankPosixContainerRows(policy, "seatbelt", { ...lookups, foldsCase: true })).toMatchObject({
      readwrite: ["/work"], readonly: ["/private/tmp"], denied: ["/work/private"],
    });
  });
});
