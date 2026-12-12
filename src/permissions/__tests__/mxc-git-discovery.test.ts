import { win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as localIo from "../../shared/local-path-io.js";
import * as pathFacts from "../../shared/windows-path-facts.js";
import { gitDiscoveryParentRefused, measureMxcGitMarkers } from "../mxc-git-discovery.js";

const PARENT = "D:\\fixture";
const PROJECT = win32.join(PARENT, "project");
const MARKER = win32.join(PARENT, ".git");
const SCOPE = { project: PROJECT, cwd: PROJECT, vacantWriteDenies: [], independentWriteDenies: [] };

function mockDiscovery(entries: ReadonlyMap<string, boolean>) {
  vi.spyOn(localIo, "admitLocalRoute").mockImplementation(path => ({
    physical: path, followedLink: false, verdict: {} as localIo.LocalPathVerdict,
  }));
  const facts = new Map<string, ReturnType<typeof pathFacts.pinWindowsPaths>[number]>();
  const factFor = (path: string): ReturnType<typeof pathFacts.pinWindowsPaths>[number] => {
    const known = facts.get(path);
    if (known !== undefined) return known;
    const parent = win32.dirname(path);
    const ancestors = parent === path ? [] : [...factFor(parent).ancestors, factFor(parent)];
    const exists = !path.includes(".git") || entries.has(path);
    const row = { exists, canonical: exists ? path : null, volumeSerial: exists ? "1" : null,
      fileId: exists ? String(facts.size + 1) : null, volumeSerialNumber: exists ? "1" : null,
      fileIndex: exists ? String(facts.size + 1) : null, changeTime: exists ? "1" : null,
      attributes: 0, reparseTag: 0, directory: exists && (entries.get(path) ?? true), reparseTarget: null, ancestors };
    facts.set(path, row);
    return row;
  };
  const pin = (paths: readonly string[]) => paths.map(factFor);
  return { pin, spy: vi.spyOn(pathFacts, "pinWindowsPaths").mockImplementation(pin) };
}

describe("contained repository marker validity", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("refuses when opening the candidate HEAD is denied", () => {
    mockDiscovery(new Map([[MARKER, true], [win32.join(MARKER, "HEAD"), false]]));
    const open = vi.spyOn(localIo.localFs, "open").mockImplementation(() => {
      throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    });
    expect(() => measureMxcGitMarkers(SCOPE)).toThrow(gitDiscoveryParentRefused(MARKER).message);
    expect(open).toHaveBeenCalledOnce();
  });

  it("refuses when the directory identity changes during the validity recheck", () => {
    const { pin, spy } = mockDiscovery(new Map([[MARKER, true]]));
    let probes = 0;
    spy.mockImplementation(paths => {
      const rows = pin(paths);
      if (!paths.includes(win32.join(MARKER, "HEAD")) || ++probes === 1) return rows;
      return rows.map(row => ({ ...row, ancestors: row.ancestors.map(ancestor =>
        ancestor.canonical === MARKER ? { ...ancestor, fileId: "replacement" } : ancestor) }));
    });
    expect(() => measureMxcGitMarkers(SCOPE)).toThrow(gitDiscoveryParentRefused(MARKER).message);
    expect(probes).toBe(2);
  });

  it("continues discovery past a proven stray to a higher marker", () => {
    const higherMarker = win32.join(win32.dirname(PARENT), ".git");
    mockDiscovery(new Map([[MARKER, true], [higherMarker, false]]));
    const result = measureMxcGitMarkers(SCOPE);
    expect(result.strays.map(stray => stray.path)).toEqual([MARKER]);
    expect(result.markers).toContainEqual(expect.objectContaining({ path: higherMarker, vacant: false }));
    expect(result.markers.map(marker => marker.path)).not.toContain(MARKER);
  });

  it.for([
    { label: "gitfile", entries: [[MARKER, false]] as const },
    { label: "commondir", entries: [[MARKER, true], [win32.join(MARKER, "commondir"), false]] as const },
    { label: "gitdir", entries: [[MARKER, true], [win32.join(MARKER, "gitdir"), false]] as const },
  ])("retains a $label for existing-marker policy", ({ entries }) => {
    mockDiscovery(new Map<string, boolean>(entries));
    const result = measureMxcGitMarkers(SCOPE);
    expect(result.strays).toEqual([]);
    expect(result.markers).toContainEqual(expect.objectContaining({ path: MARKER, vacant: false }));
  });
});
