import { win32 } from "node:path";
import type * as Ffi from "koffi";
import { describe, expect, it, vi } from "vitest";
import { treeDigest } from "../../marketplace/resolve/tree-digest.js";
import { PluginDependencyError } from "../../plugins/dependencies/errors.js";
import { dependencySealKey } from "../../plugins/dependencies/declaration.js";
import { isAveHomeReadReallowed } from "../ave-home-read-boundary.js";
import { inspectMxcSealedDependency } from "../mxc-supervisor-dependency.js";
import { resolveDependencyCommand, WindowsDependencyWorker } from "../sealed-dependency-worker.js";

const ordinary = vi.hoisted(() => vi.fn((): object | undefined => ({})));
vi.mock("../managed-python-worker.js", () => ({ ordinaryManagedRuntimePathFacts: ordinary }));
const reviewExecutable = vi.hoisted(() => vi.fn());
vi.mock("../../plugins/dependencies/host.js", () => ({ pluginDependencyStore: () => ({ reviewExecutable }) }));
vi.mock("../../shared/ave-home.js", () => ({ aveHome: () => "C:\\home", AVE_HOME_RUNTIME_DIRECTORY: "runtime" }));
const artifact = { archive: "zip" as const, url: "https://example.org/tool.zip", size: 4, sha256: "a".repeat(64),
  executables: { tool: "bin/tool.exe" } };
const declaration = { id: "tool", license: "MIT", sourceUrl: artifact.url, artifacts: { "win32-x64": artifact } };
const sealKey = dependencySealKey(artifact);
const root = win32.join("C:\\home\\runtime\\plugin-deps\\sample\\tool", sealKey);
const image = win32.join(root, "bin", "tool.exe");
const dll = win32.join(root, "bin", "codec.DLL");
const digest = treeDigest([{ path: "bin/tool.exe", executable: true, data: Buffer.from("image") },
  { path: "bin/codec.DLL", executable: false, data: Buffer.from("codec") }]);
const record = { archiveSha256: artifact.sha256, dependencyId: "tool", sealKey, platform: "win32-x64", executables: artifact.executables, treeDigest: digest };

describe.runIf(process.platform === "win32" && process.arch === "x64")("sealed dependency worker", () => {
  const manifest = { runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } };
  const command = { dependency: "tool", executable: "tool" };

  it("selects the sealed command and carries its host binding", async () => {
    reviewExecutable.mockResolvedValueOnce({ root, path: image, record });
    const selected = await resolveDependencyCommand("sample", manifest, command);
    expect(selected.pin.image).toBe(image);
    expect(selected).toBeInstanceOf(WindowsDependencyWorker);
  });

  it.each(["../tool", "/bin/tool", "C:\\tool.exe", "bin/tool.exe", "unknown"])("rejects executable %s", async executable => {
    await expect(resolveDependencyCommand("sample", manifest, { ...command, executable })).rejects.toThrow(/declared worker executable/);
  });

  it("rejects undeclared dependencies and propagates missing or invalid seals", async () => {
    await expect(resolveDependencyCommand("sample", manifest, { ...command, dependency: "other" })).rejects.toThrow(/Undeclared/);
    reviewExecutable.mockRejectedValueOnce(new PluginDependencyError("dependency-not-ready", root));
    await expect(resolveDependencyCommand("sample", manifest, command)).rejects.toThrow(/not sealed or could not be verified/);
    reviewExecutable.mockRejectedValueOnce(new PluginDependencyError("dependency-seal-mismatch", image));
    await expect(resolveDependencyCommand("sample", manifest, command)).rejects.toMatchObject({
      code: "dependency-seal-mismatch", message: "The installed worker dependency does not match its seal.",
    });
  });

  it("binds the declared executable to the calling plugin and the verified receipt", async () => {
    reviewExecutable.mockResolvedValueOnce({ root, path: image, record });
    const worker = await WindowsDependencyWorker.resolve("sample", declaration, "tool");
    expect(reviewExecutable).toHaveBeenCalledWith("sample", "tool", sealKey, "tool");
    expect(worker.pin).toEqual({ root, image, treeDigest: digest, executables: ["bin/tool.exe"] });
    expect(() => worker.assertBound("other", image)).toThrow();
    expect(() => worker.assertBound("sample", dll)).toThrow();
    const segments = ["runtime", "plugin-deps", "sample", "tool", sealKey];
    expect(isAveHomeReadReallowed(segments, "win32", worker)).toBe(true);
    expect(isAveHomeReadReallowed(segments.with(2, "other"), "win32", worker)).toBe(false);
    expect(isAveHomeReadReallowed(segments.with(4, "b".repeat(64)), "win32", worker)).toBe(false);
  });

  it.each([{ treeDigest: undefined }, { archiveSha256: "b".repeat(64) }, { executables: { tool: "other.exe" } }])(
    "refuses to bind a generation with an incomplete or mismatched receipt %j", async change => {
      reviewExecutable.mockResolvedValueOnce({ root, path: image, record: { ...record, ...change } });
      await expect(resolveDependencyCommand("sample", manifest, command)).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
    });

  it("refuses a redirected image chain before reading the seal", async () => {
    ordinary.mockReturnValueOnce(undefined);
    reviewExecutable.mockClear();
    await expect(WindowsDependencyWorker.resolve("sample", declaration, "tool")).rejects.toThrow();
    expect(reviewExecutable).not.toHaveBeenCalled();
  });

  it.each([root.replace("sample", "other"), root.replace("plugin-deps", ".staging"), win32.dirname(root)])(
    "refuses a root outside the exact seal at %s", async candidate => {
      reviewExecutable.mockResolvedValueOnce({ root: candidate, path: image.replace(root, candidate), record });
      await expect(WindowsDependencyWorker.resolve("sample", declaration, "tool")).rejects.toThrow();
    });
});

const listing = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>(), readdirSync: listing }));

describe("sealed dependency verification at launch", () => {
  it.each([
    { scenario: "valid" },
    { scenario: "junction" },
    { scenario: "symlink" },
    { scenario: "untrusted sibling owner", weakAcl: "sibling" },
    { scenario: "writable image at inspection", weakAcl: "initial" },
    { scenario: "writable replacement", weakAcl: "final", replacement: "before", changed: image },
    { scenario: "missing image" },
    { scenario: "writable sibling" },
    { scenario: "linked sibling" },
    { scenario: "changed image", changed: image },
    { scenario: "changed sibling", changed: dll },
    { scenario: "replaced before verification", replacement: "before" },
    { scenario: "replaced during walk", replacement: "during" },
    { scenario: "restored during walk", replacement: "transient" },
    { scenario: "changed replacement before verification", replacement: "before", changed: image },
    { scenario: "changed replacement during walk", replacement: "during", changed: image },
  ])("checks the installed tree for $scenario", ({ scenario, replacement, changed, weakAcl }) => {
    const names = new Map<number, string>();
    const closed: number[] = [];
    const read = new Set<number>();
    let authorized = false;
    let walking = false;
    let tampered = false;
    const open = vi.fn((path: string, _access: number, share: number) => {
      expect(share).toBe(7);
      const id = names.size + 1;
      names.set(id, path.endsWith("C:\\") ? "C:\\" : path);
      return id;
    });
    listing.mockImplementation((dir: string) => {
      expect(authorized).toBe(true);
      walking = true;
      return (dir === root ? ["bin"] : ["tool.exe", "codec.DLL"])
        .filter(name => scenario !== "missing image" || name !== "tool.exe")
        .map(name => ({ name, isDirectory: () => name === "bin" }));
    });
    const calls: Record<string, unknown> = {
      CreateFileW: open, GetDriveTypeW() { return 3; }, CloseHandle(id: number) { closed.push(id); },
      GetFileInformationByHandleEx(id: number, kind: number, out: Buffer) {
        const path = names.get(id);
        if (kind === 18) {
          out.writeUInt32LE(1);
          const replaced = replacement === "before" || (walking ? replacement === "during" : replacement === "transient");
          if (path === image && authorized && replaced) out.writeUInt32LE(2, 8);
        } else if (kind === 1) {
          out.writeUInt32LE(scenario === "linked sibling" && path === dll ? 2 : 1, 16);
        } else if (kind === 9) {
          const link = (scenario === "junction" && path === root) || (scenario === "symlink" && path === dll);
          const fileFlags = scenario === "writable sibling" && path === dll ? 0x80 : 0x81;
          out.writeUInt32LE((path === image || path === dll ? fileFlags : 0x10) | (link ? 0x400 : 0));
        } else return 0;
        return 1;
      },
      GetFinalPathNameByHandleW(id: number, bytes: Buffer, _size: number, flags: number) {
        const volume = flags === 1 ? "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\" : "\\Device\\HarddiskVolume1\\";
        return bytes.write(volume + names.get(id)?.slice(3), 0, "utf16le") / 2;
      },
      ReadFile(id: number, bytes: Buffer, _size: number, count: Buffer) {
        expect(authorized).toBe(true);
        const executable = names.get(id) === image;
        const data = Buffer.from(executable ? "image" : "codec");
        if (tampered && names.get(id) === changed) data[data.length - 1] ^= 1;
        count.writeUInt32LE(read.has(id) ? 0 : data.copy(bytes));
        read.add(id);
        return 1;
      },
    };
    const kernel = { func: (sig: string) => calls[sig.split("__stdcall ")[1].split("(")[0]] } as Ffi.LibraryHandle;
    const pin = { root, image, treeDigest: digest, executables: ["bin/tool.exe"] };
    const verify = () => {
      authorized = false;
      walking = false;
      read.clear();
      const selection = inspectMxcSealedDependency(kernel, pin, handle => {
        const path = names.get(Number(handle));
        const writable = path === image && (weakAcl === "initial" || (authorized && weakAcl === "final"));
        return {
          owner: weakAcl === "sibling" && path === dll ? "other" : "user",
          nullDacl: false,
          aces: writable ? [{ type: 0, flags: 0, mask: 0x2, sid: "other" }] : [],
        };
      }, new Set(["user"]));
      expect(selection.chain.at(-1)?.path).toBe(image);
      expect(read.size).toBe(0);
      authorized = true;
      selection.verifyBeforeLaunch();
    };
    if (scenario === "valid") {
      verify();
      expect([...read].map(id => names.get(id))).toEqual([image, dll]);
    } else if (weakAcl) {
      tampered = !!changed;
      expect(verify).toThrow(expect.objectContaining({ code: "install-acl-weak" }));
      expect(authorized).toBe(weakAcl !== "initial");
      if (weakAcl !== "sibling") expect(read.size).toBe(0);
    } else if (changed || scenario === "missing image" || scenario === "writable sibling" || scenario === "linked sibling") {
      if (changed && !replacement) verify();
      tampered = !!changed;
      expect(verify).toThrow(expect.objectContaining({
        code: "dependency-seal-mismatch", message: "The installed worker dependency does not match its seal.",
      }));
      if (tampered) expect([...read].map(id => names.get(id))).toEqual([image, dll]);
    } else {
      expect(verify).toThrow(expect.objectContaining({ code: "image-path-unverified" }));
    }
    expect(closed).toEqual([...names.keys()]);
  });
});
