import { describe, expect, it } from "vitest";
import type { ContainerBackend } from "../../shared/container-platform.js";
import {
  _assertNoPosixGrantUnderDenyForTest, _assertPosixDenyOutcomesForTest, _enclosingFinderForTest, _keySetCoversForTest, _rankingPathKeysForTest, atOrUnder, pathCoverage, rankPosixContainerRows,
  type PosixPolicyLookups,
} from "../mxc-posix.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, type PolicyFloorRow, type PolicyGrantRow, type PolicyModel } from "../policy-model.js";
import {
  oracleAssertDenyOutcomes, oracleAssertNoGrantUnderDeny, oracleAtOrUnder, oracleNearestEnclosing, oracleRankPosixContainerRows,
} from "./support/mxc-posix-ranking-oracle.js";

// The ranking computes each path's key once and looks coverage up from a path's own prefixes. It must decide exactly as
// the ranking that compared every pair did: the oracle is that ranking, kept verbatim. Both run over the same generated
// layouts, case-folding and not, for Seatbelt and Bubblewrap, and must give byte-identical grants or the same refusal.

const NFC = "Café";
const NFD = "Café";
const HOME = "/Users/me";

/** A simulated volume: folders, files, and links resolved by prefix. */
const folders = [
  "/", "/Users", HOME, `${HOME}/Library`, `${HOME}/Library/Keychains`, `${HOME}/Library/Application Support`,
  `${HOME}/work`, `${HOME}/work/a`, `${HOME}/work/a/b`, `${HOME}/work/a/b/c`, `${HOME}/work/ab`, `${HOME}/work/A`,
  `${HOME}/work/${NFC}`, `${HOME}/work/${NFD}`, `${HOME}/work/İx`, `${HOME}/work/.git`, `${HOME}/work/.git/hooks`,
  `${HOME}/work/.ave`, `${HOME}/.ave`, `${HOME}/.ave/plugins`, `${HOME}/.ave/plugins/kit`, `${HOME}/.ssh`,
  "/private", "/private/tmp", "/private/tmp/run", "/private/tmp/run/stage", "/private/tmp/crowd", "/private/var",
  "/private/tmp/crowd/lane-3/kit", "/opt", "/opt/app", "/opt/app/Contents", "/proc", "/dev", "/run", "/usr", "/usr/bin",
];
const files = [`${HOME}/.gitconfig`, `${HOME}/work/a/file.txt`, `${HOME}/.ssh/id`, "/usr/bin/sh"];
// A crowded folder beside the work: 450 entries exceed the 400-grant limit once a carve opens them.
const crowd = Array.from({ length: 450 }, (_, index) => `/private/tmp/crowd/lane-${index}`);
const links: readonly (readonly [string, string])[] = [["/tmp", "/private/tmp"], [`${HOME}/work/link`, `${HOME}/work/a`], ["/var", "/private/var"]];
const entries = new Set([...folders, ...files, ...crowd]);
const childrenOf = new Map<string, string[]>();
for (const entry of [...entries, ...links.map(([from]) => from)]) {
  if (entry === "/") continue;
  const parent = entry.slice(0, entry.lastIndexOf("/")) || "/";
  childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), entry.slice(entry.lastIndexOf("/") + 1)]);
}

/** A layout over the volume: `crowded` shows all of the crowded folder, else 30; `unreadable` cannot be listed. */
function lookups(foldsCase: boolean, crowded: boolean, unreadable?: string): PosixPolicyLookups {
  const fold = (path: string) => foldsCase ? path.normalize("NFC").toLowerCase() : path;
  const byKey = new Map([...entries].map(path => [fold(path), path]));
  const canonical = (path: string): string => {
    for (const [from, to] of links) {
      if (path === from || path.startsWith(`${from}/`)) return canonical(to + path.slice(from.length));
    }
    return byKey.get(fold(path)) ?? path;
  };
  return {
    home: HOME, foldsCase,
    exists: path => byKey.has(fold(path)) || links.some(([from]) => from === path),
    canonical,
    children: (path, limit) => {
      if (path === unreadable) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      const names = childrenOf.get(path) ?? [];
      return (path === "/private/tmp/crowd" && !crowded ? names.slice(0, 30) : names).slice(0, limit);
    },
    readable: path => !path.endsWith("/.ssh"),
    directoryIdentity: path => folders.includes(path) ? { device: 1n, inode: BigInt(folders.indexOf(path) + 10) } : undefined,
  };
}

/** Every path a generated row may name: present, missing, aliased, case and normalization variants, nested and siblings. */
const pool = [
  ...folders.filter(path => path !== "/"), ...files, crowd[0] as string, crowd[449] as string, "/", "~", "~/work", "~/work/a", "~/.ave",
  `${HOME}/WORK`, `${HOME}/work/a/B`, `${HOME}/work/missing`, `${HOME}/work/a/missing/deeper`, `${HOME}/work/link`,
  `${HOME}/work/link/b`, "/tmp", "/tmp/run", "/tmp/run/stage", "/TMP/run", "/var", "/private/var/missing",
  `${HOME}/work/${NFD}/x`, `${HOME}/work/i̇x`, `${HOME}/Library/keychains`,
];

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const floorReasons = ["secrets", "ave-home", "read-boundary", "user-deny", "required-write-deny"] as const;

function generatedModel(random: () => number): PolicyModel {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const floors: PolicyFloorRow[] = [];
  const launchGrants: PolicyGrantRow[] = [];
  // A carve: a broad read, a deny inside it, and a grant inside the deny, so the folders between are opened entry by entry.
  if (random() < 0.4) {
    // A deny inside the crowded folder makes the carve enumerate it, past the grant limit.
    const deny = pick(["/private/tmp", "/private", HOME, `${HOME}/.ave`, `${HOME}/work`, "/tmp", "/private/tmp/crowd/lane-3"]);
    launchGrants.push(policyGrantRow(pick(["/", "~", "/private"]), "ro", "launch-grant", true));
    floors.push(policyFloorRow(deny, "denied", pick(["read-boundary", "ave-home", "user-deny"] as const), true));
    const inside = pool.filter(path => path.startsWith(`${deny}/`));
    if (inside.length > 0) launchGrants.push(policyGrantRow(pick(inside), random() < 0.5 ? "rw" : "ro", "launch-grant", true));
  }
  const count = 1 + Math.floor(random() * 9);
  for (let index = 0; index < count; index += 1) {
    const path = pick(pool);
    const kind = random();
    if (kind < 0.25) launchGrants.push(policyGrantRow(path, "ro", "launch-grant", true));
    else if (kind < 0.45) launchGrants.push(policyGrantRow(path, "rw", "launch-grant", true));
    else if (kind < 0.52) launchGrants.push(policyGrantRow(path, "ro", "floor-pierce", true));
    else if (kind < 0.62) floors.push(policyFloorRow(path, "ro", "protected-name", true));
    else {
      const reason = pick(floorReasons);
      floors.push(reason === "required-write-deny" ? policyFloorRow(path, "ro", reason, true) : policyFloorRow(path, "denied", reason, true));
    }
  }
  return buildPolicyModel({ floors, launchGrants, userGrants: [], extensionManifests: [] });
}

type Rank = typeof rankPosixContainerRows;

/** A ranking's whole outcome as text: its grants with every field in order, or its refusal, and the write roots it showed. */
function outcome(rank: Rank, model: PolicyModel, backend: ContainerBackend, layout: PosixPolicyLookups): string {
  const inspected: (readonly string[])[] = [];
  let result: unknown;
  try {
    result = { grants: rank(model, backend, layout, roots => inspected.push([...roots])) };
  } catch (error) {
    const { name, message } = error as Error;
    result = { refused: { name, message, code: (error as { code?: unknown }).code } };
  }
  return JSON.stringify({ result, inspected }, (_key, value: unknown) => typeof value === "bigint" ? `${value}n` : value);
}

describe("POSIX container ranking with path keys computed once", () => {
  it("decides atOrUnder exactly as the comparison of keys on every call did", () => {
    const paths = [...pool, ...folders, "", "//", "//a", "/a/", "a", "a/b", `${HOME}/work/a/`, "/İ", "/i̇"];
    let covered = 0;
    for (const foldsCase of [false, true]) {
      const coverage = pathCoverage(foldsCase);
      for (const path of paths) {
        for (const root of paths) {
          const expected = oracleAtOrUnder(path, root, foldsCase);
          expect(atOrUnder(path, root, foldsCase), `${path} under ${root}`).toBe(expected);
          expect(coverage(path, root), `${path} under ${root}`).toBe(expected);
          if (expected) covered += 1;
        }
      }
    }
    expect(covered).toBeGreaterThan(500);
  });

  it("finds coverage and the nearest enclosing candidate as a scan of every candidate did, ties and order included", () => {
    // Candidates that tie: case and normalization variants of one folder, the same spelling twice, and a root.
    const candidates = [
      `${HOME}/work/a`, `${HOME}/work/A`, `${HOME}/WORK/a`, `${HOME}/work/a`, `${HOME}/work/${NFC}`, `${HOME}/work/${NFD}`,
      `${HOME}/work`, `${HOME}/Work`, "/", "/private/tmp", "/Private/Tmp", `${HOME}/work/\u0130x`, `${HOME}/work/i\u0307x`, "",
      // Two different keys, one inside the other, spelled at the same length: decomposed letters spell the outer one
      // longer than its key, a dotted capital I spells the inner one shorter than its key. The first listed must win.
      "/e\u0301e\u0301", "/\u00e9\u00e9/\u0130",
    ];
    const paths = [...pool, ...candidates, `${HOME}/work/a/b/c`, `${HOME}/WORK/A/B`, `${HOME}/work/${NFD}/x`, "//", "a/b", "/\u00e9\u00e9/\u0130/z"];
    const random = mulberry32(0x7e57);
    for (const foldsCase of [false, true]) {
      const keys = _rankingPathKeysForTest(foldsCase);
      for (let round = 0; round < 300; round += 1) {
        const list = candidates.filter(() => random() < 0.5).sort(() => random() - 0.5);
        const find = _enclosingFinderForTest(list, keys);
        const keySet = new Set(list.map(keys));
        for (const path of paths) {
          expect(find(path), `${path} in ${JSON.stringify(list)}`).toBe(oracleNearestEnclosing(path, list, foldsCase));
          const key = keys(path);
          expect(_keySetCoversForTest(key, keySet, false)).toBe(list.some(root => oracleAtOrUnder(path, root, foldsCase)));
          expect(_keySetCoversForTest(key, keySet, true)).toBe(list.some(root => keys(root) !== key && oracleAtOrUnder(path, root, foldsCase)));
        }
      }
    }
  });

  it.each([
    ["seatbelt", false], ["seatbelt", true], ["bubblewrap", false], ["bubblewrap", true],
  ] as const)("ranks %s rows identically (folds case: %s)", (backend, foldsCase) => {
    const random = mulberry32(backend === "seatbelt" ? 0x5eed : 0xb0b0);
    const tally = new Map<string, number>();
    let granted = 0;
    let carved = 0;
    let limited = 0;
    for (let index = 0; index < 1_500; index += 1) {
      const model = generatedModel(random);
      const unreadable = random() < 0.1 ? ["/", "/private", "/private/tmp", HOME, "/private/tmp/crowd"][Math.floor(random() * 5)] : undefined;
      const layout = lookups(foldsCase, random() < 0.5, unreadable);
      const expected = outcome(oracleRankPosixContainerRows, model, backend, layout);
      expect(outcome(rankPosixContainerRows, model, backend, layout), JSON.stringify(model.rows)).toBe(expected);
      const parsed = JSON.parse(expected) as { result: { grants?: { chainFolders: string[]; carvedReadLimitedAt?: string[] }; refused?: { code: string } } };
      if (parsed.result.grants?.carvedReadLimitedAt !== undefined) limited += 1;
      const label = parsed.result.refused?.code ?? "granted";
      tally.set(label, (tally.get(label) ?? 0) + 1);
      if (parsed.result.grants !== undefined) granted += 1;
      if ((parsed.result.grants?.chainFolders.length ?? 0) > 1) carved += 1;
    }
    // The fixture reaches both outcomes: most layouts are granted, a carve happens on Seatbelt, and refusals occur.
    expect(granted, JSON.stringify([...tally])).toBeGreaterThan(600);
    expect(tally.size, JSON.stringify([...tally])).toBeGreaterThan(1);
    if (backend === "seatbelt") {
      expect(carved, JSON.stringify([...tally])).toBeGreaterThan(50);
      expect(limited, JSON.stringify([...tally])).toBeGreaterThan(5);
      expect(tally.get("chain-unreadable"), JSON.stringify([...tally])).toBeGreaterThan(0);
    }
  });

  // Neither refusal is reachable from rankPosixContainerRows; the generated layouts above never produce one. The carve
  // takes every read deny that strictly covers a grant out of the denies it keeps, a grant equal to a read deny is dropped
  // before ranking, and the carve adds no entry under a deny it keeps; Bubblewrap does not run the deny-wins check. The
  // two checks are the ranking's guards against its own defects, so they are pinned here directly against the oracle.
  const refusal = (check: () => void): string => {
    try {
      check();
      return "passed";
    } catch (error) {
      return JSON.stringify({ name: (error as Error).name, code: (error as { code?: unknown }).code, message: (error as Error).message });
    }
  };

  it("refuses a grant nested under a kept deny as the old check did, naming the same first deny", () => {
    const cases: readonly (readonly [readonly string[], readonly string[]])[] = [
      [["/w/a/b"], ["/w/a"]], [["/w/a"], ["/w/a"]], [["/w/ab"], ["/w/a"]], [["/w/a"], ["/w/a/b"]], [["/x"], ["/"]],
      [["/"], ["/"]], [["/W/A/b"], ["/w/a"]], [[`/w/${NFD}/x`], [`/w/${NFC}`]], [["/w/i\u0307x/y"], ["/w/\u0130x"]],
      [["/w/a/b/c", "/w/z"], ["/w/z/q", "/w", "/w/a"]], [["/w/a/b"], ["/w/a/b/c", "/W/A", "/w/a"]], [[], ["/w"]], [["/w"], []],
    ];
    const outcomes = new Set<string>();
    for (const foldsCase of [false, true]) {
      const keys = _rankingPathKeysForTest(foldsCase);
      for (const [grants, denied] of cases) {
        const expected = refusal(() => oracleAssertNoGrantUnderDeny(grants, denied, foldsCase));
        expect(refusal(() => _assertNoPosixGrantUnderDenyForTest(grants, denied, keys)), JSON.stringify([grants, denied, foldsCase])).toBe(expected);
        outcomes.add(expected === "passed" ? expected : JSON.parse(expected).code);
      }
    }
    expect([...outcomes].sort()).toEqual(["nested-grant-under-deny", "passed"]);
    expect(() => _assertNoPosixGrantUnderDenyForTest(["/w/a/b"], ["/w/z", "/w", "/w/a"], _rankingPathKeysForTest(false)))
      .toThrow(expect.objectContaining({ code: "nested-grant-under-deny", message: "Container grant /w/a/b is nested under deny /w" }));
  });

  it("refuses a deny left without an outcome as the old check did", () => {
    const cases = [
      { rows: ["/work/private"], floor: [], result: { readwrite: [], readonly: ["/work"], denied: [] } },
      { rows: ["/work/private"], floor: [], result: { readwrite: [], readonly: ["/work"], denied: ["/work/private"] } },
      { rows: ["/work/private/reopened/secret"], floor: [], result: { readwrite: [], readonly: ["/work", "/work/private/reopened"], denied: ["/work/private"] } },
      { rows: [], floor: ["/work/.git"], result: { readwrite: ["/work"], readonly: [], denied: [] } },
      { rows: [], floor: ["/work/.git"], result: { readwrite: ["/work"], readonly: ["/work/.git"], denied: [] } },
      { rows: ["/Work/Private"], floor: [], result: { readwrite: [], readonly: ["/work"], denied: ["/work/private"] } },
      { rows: ["/elsewhere"], floor: [], result: { readwrite: [], readonly: ["/work"], denied: [] } },
    ] as const;
    const outcomes = new Set<string>();
    for (const foldsCase of [false, true]) {
      for (const rule of ["deny-wins", "most-specific"] as const) {
        for (const { rows, floor, result } of cases) {
          const expected = refusal(() => oracleAssertDenyOutcomes(rows, floor, result, foldsCase, rule));
          expect(refusal(() => _assertPosixDenyOutcomesForTest(rows, floor, result, foldsCase, rule)), JSON.stringify([rows, floor, foldsCase, rule]))
            .toBe(expected);
          outcomes.add(expected === "passed" ? expected : JSON.parse(expected).code);
        }
      }
    }
    expect([...outcomes].sort()).toEqual(["deny-without-outcome", "passed"]);
  });
});
