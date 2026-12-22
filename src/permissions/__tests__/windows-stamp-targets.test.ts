import { afterEach, expect, it, vi } from "vitest";
import { win32 } from "node:path";
import * as facts from "../../shared/windows-path-facts.js";
import { checkedWindowsGrantPaths, expandWindowsGrantRequests, pinWindowsGrantRequests, windowsPinnedPaths, windowsRuntimeGrants } from "../windows-stamp-targets.js";

vi.mock("../../shared/local-path-io.js", async original => ({
  ...await original<typeof import("../../shared/local-path-io.js")>(), routeLocality: () => "local",
}));
vi.mock("../../shared/ave-home-test-guard.js", async original => ({
  ...await original<typeof import("../../shared/ave-home-test-guard.js")>(), checkSandboxStampTargets: vi.fn(),
}));
vi.mock("../windows-fs-policy.js", async original => ({
  ...await original<typeof import("../windows-fs-policy.js")>(), expandWindowsFsPaths: (paths: string[]) => paths,
}));

function directory(path: string): facts.WindowsPathFacts {
  const parent = win32.dirname(path);
  const ancestor = parent === path ? undefined : directory(parent);
  return {
    canonical: path, exists: true, volumeSerial: "1", fileId: path, volumeSerialNumber: "1", fileIndex: null,
    directory: true, changeTime: "1", attributes: 16, reparseTag: 0, reparseTarget: null,
    ancestors: ancestor ? [...ancestor.ancestors, ancestor] : [],
  };
}

afterEach(() => { vi.restoreAllMocks(); });

it("checks every prefix once after expansion and preserves the ordered read and write identities", () => {
  const paths = Array.from({ length: 20 }, (_, index) => `C:\\grants\\root${index}`);
  const pin = vi.spyOn(facts, "pinWindowsPaths").mockImplementation(batch => batch.map(directory));
  const grants = pinWindowsGrantRequests(expandWindowsGrantRequests({ allowRead: paths.slice(0, 12), allowWrite: paths.slice(12) }));
  // Prefix resolution, checks on both sides of expansion, target resolution and target check.
  expect(pin.mock.calls.map(([batch]) => batch)).toEqual([paths, paths, paths, paths, paths]);
  const read = grants.allowRead ?? [], write = grants.allowWrite ?? [];
  expect(read).toHaveLength(12);
  expect(write).toHaveLength(8);
  const entries = [...read, ...write];
  pin.mockClear();
  expect(checkedWindowsGrantPaths(entries)).toEqual(paths);
  expect(pin.mock.calls.map(([batch]) => batch)).toEqual([paths]);
  expect(windowsRuntimeGrants(entries).map(entry => entry.admitted)).toEqual(
    paths.map(fileId => ({ kind: "dir", volumeSerial: "1", fileId })),
  );
});

it("checks the last grant's ancestors again after a wait and rechecks the runtime path on access", async () => {
  const paths = ["C:\\grants\\one", "C:\\grants\\two"];
  const pin = vi.spyOn(facts, "pinWindowsPaths").mockImplementation(batch => batch.map(directory));
  const entries = pinWindowsGrantRequests(expandWindowsGrantRequests({ allowWrite: paths })).allowWrite ?? [];
  const runtime = windowsPinnedPaths(entries);
  expect(checkedWindowsGrantPaths(entries)).toEqual(paths);
  await Promise.resolve();
  pin.mockImplementation(batch => batch.map(path => {
    const row = directory(path);
    return path !== paths[1] ? row : { ...row, ancestors: row.ancestors.map(parent => ({ ...parent, fileId: "changed" })) };
  }));
  expect(() => checkedWindowsGrantPaths(entries)).toThrow("identity changed: C:\\grants\\two");
  expect(runtime[0]).toBe(paths[0]);
  pin.mockImplementation(batch => batch.map(path => ({ ...directory(path), reparseTag: 0xa0000003 })));
  expect(() => runtime[1]).toThrow("identity changed (reparse point)");
});
