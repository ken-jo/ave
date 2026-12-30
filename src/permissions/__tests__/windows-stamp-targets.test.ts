import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { win32 } from "node:path";
import * as facts from "../../shared/windows-path-facts.js";
import * as nativeHost from "../../shared/windows-native-host.js";
import { checkedWindowsGrantPaths, expandWindowsGrantRequests, pinWindowsGrantRequests, windowsPinnedPaths, windowsRuntimeGrants } from "../windows-stamp-targets.js";

const execute = vi.hoisted(() => vi.fn<(_file: string, args: string[], options: { maxBuffer: number }) => Buffer>());
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), execFileSync: execute,
}));
vi.mock("node:path", async original => {
  const paths = await original<typeof import("node:path")>();
  return { ...paths, isAbsolute: paths.win32.isAbsolute };
});
vi.mock("../../main/windows-paths/path-kind-launcher.js", async original => ({
  ...await original<typeof import("../../main/windows-paths/path-kind-launcher.js")>(),
  withWindowsPathKindHelper: <T>(launch: (file: string) => T) => launch("C:\\helper.exe"),
}));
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

// Set per test: other hosts guard this entry point before each test.
beforeEach(() => { vi.spyOn(nativeHost, "runWindowsNative").mockImplementation(read => read()); });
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

function pinRow(path: string, changed = false) {
  const serial = "0x0000000000000001";
  const component = (canonical: string) => ({
    canonical: `\\\\?\\${canonical}`, exists: true, volumeSerial: serial, fileId: `0x${"1".repeat(32)}`,
    volumeSerialNumber: serial, fileIndex: serial, fileSystemName: "NTFS", changeTime: serial,
    attributes: 16, reparseTag: 0, reparseTarget: null, directory: true,
  });
  const ancestors = [component(path.slice(0, 3))];
  for (let i = 3; i < path.length; i++) {
    if (path[i] === "\\") ancestors.push(component(path.slice(0, i)));
  }
  const leaf = component(path);
  if (changed) leaf.fileId = `0x${"2".repeat(32)}`;
  return { ...leaf, ancestors };
}

function servePins(changed?: (batch: number, path: string) => boolean, canonical = (path: string) => path) {
  execute.mockReset().mockImplementation((_file, [mode, ...paths], { maxBuffer }) => {
    expect(mode).toBe("--pin");
    expect(maxBuffer).toBe(8 * 1024 * 1024);
    const rows = paths.map(path => pinRow(canonical(path), changed?.(execute.mock.calls.length, path)));
    const reply = Buffer.from(`${JSON.stringify(rows)}\n`);
    if (reply.length > maxBuffer) throw Object.assign(new Error("Reply too large"), { code: "ENOBUFS", syscall: "spawnSync", stdout: reply });
    return reply;
  });
}

function readGrants(paths: readonly string[]) {
  return pinWindowsGrantRequests(expandWindowsGrantRequests({ allowRead: [...paths] })).allowRead ?? [];
}

it("shares exact spellings in one ordinary batch while checking each grant's own identity", () => {
  const paths = ["C:\\grants\\one", "C:\\grants\\One", "C:\\grants\\two"] as const;
  servePins();
  const grants = readGrants(paths);
  const ownership = readGrants([paths[2], paths[0]]);
  servePins();
  expect(checkedWindowsGrantPaths([...grants, ...ownership])).toEqual([...paths, paths[2], paths[0]]);
  expect(execute.mock.calls.map(([, args]) => args)).toEqual([["--pin", ...paths]]);
  servePins(() => true);
  const other = readGrants([paths[0]]);
  servePins();
  expect(() => checkedWindowsGrantPaths([...grants, ...other])).toThrow("identity changed: C:\\grants\\one");
  expect(execute).toHaveBeenCalledOnce();
});

it("checks deep grant and ownership paths together when the shared reply fits", () => {
  const paths = Array.from({ length: 37 }, (_, i) => `C:\\${"a\\".repeat(200)}root${i}`);
  servePins();
  const entries = [...readGrants(paths), ...readGrants(paths)];
  servePins();
  expect(checkedWindowsGrantPaths(entries)).toEqual([...paths, ...paths]);
  expect(execute.mock.calls.map(([, args]) => args)).toEqual([["--pin", ...paths]]);
});

it("rereads both halves in order when long canonical prefixes overflow a batch of short aliases", () => {
  const paths = Array.from({ length: 20 }, (_, i) => `C:\\${"LONGDI~1\\".repeat(60)}leaf${i}`);
  const expand = (path: string) => path.replaceAll("LONGDI~1", "d".repeat(240));
  servePins(batch => batch === 1, expand);
  const rows = facts.pinWindowsPaths(paths, { batch: true });
  expect(rows.map(row => row.canonical?.slice(4))).toEqual(paths.map(expand));
  expect(rows.every(row => row.fileId === pinRow("C:\\").fileId)).toBe(true);
  expect(execute.mock.calls.map(([, args]) => args.slice(1))).toEqual([paths, paths.slice(0, 10), paths.slice(10)]);
});

it("refuses a changed grant in the second half of a split read", () => {
  const paths = Array.from({ length: 20 }, (_, i) => `C:\\${"shortdir\\".repeat(60)}leaf${i}`);
  servePins();
  const entries = readGrants(paths);
  const target = paths[19];
  servePins((batch, path) => batch === 3 && path === target, path => path.replaceAll("shortdir", "d".repeat(240)));
  expect(() => checkedWindowsGrantPaths(entries)).toThrow(`identity changed: ${target}`);
  expect(execute).toHaveBeenCalledTimes(3);
});

it("preserves the transport refusal for a single oversized pin reply", () => {
  servePins();
  const path = `C:\\${"a\\".repeat(2500)}leaf`;
  expect(() => facts.pinWindowsPaths([path], { batch: true })).toThrow(expect.objectContaining({ code: "ENOBUFS" }));
  expect(execute).toHaveBeenCalledOnce();
});
