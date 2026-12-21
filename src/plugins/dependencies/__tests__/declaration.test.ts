import { describe, expect, it } from "vitest";
import type { PluginDependencyArtifact, PluginRuntimeDependencyDeclaration } from "../../public-contract.js";
import {
  currentDependencyPlatform,
  declaredRuntimeDependencies,
  dependencyOriginChanges,
  dependencyOriginFingerprint,
  dependencySealKey,
  runtimeDependenciesProblem,
  selectDependencyArtifact,
} from "../declaration.js";

const SHA = "a".repeat(64);

function artifact(overrides: Partial<PluginDependencyArtifact> = {}): PluginDependencyArtifact {
  return { url: "https://github.com/owner/repo/releases/download/v1/ffmpeg.zip", sha256: SHA, size: 10, archive: "zip", stripComponents: 1, executables: { ffmpeg: "bin/ffmpeg" }, ...overrides };
}

function declaration(overrides: Partial<PluginRuntimeDependencyDeclaration> = {}): PluginRuntimeDependencyDeclaration {
  return { id: "ffmpeg", license: "LGPL-2.1-or-later", sourceUrl: "https://github.com/owner/repo", artifacts: { "linux-x64": artifact() }, ...overrides };
}

describe("runtimeDependenciesProblem", () => {
  it("accepts a valid declaration with a supporting minAppVersion", () => {
    expect(runtimeDependenciesProblem([declaration()], "0.17.0")).toBeNull();
    expect(runtimeDependenciesProblem(undefined, undefined)).toBeNull();
  });

  it("requires the first supporting release", () => {
    expect(runtimeDependenciesProblem([declaration()], "0.16.0")).toMatch(/requires.minAppVersion "0.17.0"/);
    expect(runtimeDependenciesProblem([declaration()], undefined)).toMatch(/requires.minAppVersion/);
  });

  it.each([
    ["an unknown key", [{ ...declaration(), extra: 1 }], /extra is not a known key/],
    ["a bad id", [declaration({ id: "FFmpeg" })], /id must match/],
    ["a duplicate id", [declaration(), declaration()], /declared twice/],
    ["an http url", [declaration({ artifacts: { "linux-x64": artifact({ url: "http://example.com/a.zip" }) } })], /must use https/],
    ["url credentials", [declaration({ artifacts: { "linux-x64": artifact({ url: "https://u:p@example.com/a.zip" }) } })], /credentials/],
    ["an upper-case sha256", [declaration({ artifacts: { "linux-x64": artifact({ sha256: "A".repeat(64) }) } })], /sha256/],
    ["a zero size", [declaration({ artifacts: { "linux-x64": artifact({ size: 0 }) } })], /size/],
    ["an unknown archive", [declaration({ artifacts: { "linux-x64": artifact({ archive: "rar" as never }) } })], /archive/],
    ["an unknown platform", [declaration({ artifacts: { "linux-riscv64": artifact() } as never })], /linux-riscv64 is not one of/],
    ["a traversing executable", [declaration({ artifacts: { "linux-x64": artifact({ executables: { ffmpeg: "../ffmpeg" } }) } })], /not a portable relative file path/],
    ["an absolute executable", [declaration({ artifacts: { "linux-x64": artifact({ executables: { ffmpeg: "/usr/bin/ffmpeg" } }) } })], /not a portable relative file path/],
    ["stripComponents on a file", [declaration({ artifacts: { "linux-x64": artifact({ archive: "file", stripComponents: 1 }) } })], /does not apply to a file/],
    ["two executables for a file", [declaration({ artifacts: { "linux-x64": artifact({ archive: "file", stripComponents: undefined, executables: { a: "a", b: "b" } }) } })], /exactly one/],
    ["no platform", [declaration({ artifacts: {} })], /at least one platform/],
  ])("refuses %s", (_label, value, pattern) => {
    expect(runtimeDependenciesProblem(value, "0.17.0")).toMatch(pattern);
  });

  it("throws the typed error from the strict reader", () => {
    expect(() => declaredRuntimeDependencies({ runtimeDependencies: [declaration({ id: "" })], requires: { minAppVersion: "0.17.0" } }))
      .toThrow(/dependency-declaration-invalid/);
  });
});

describe("seal key", () => {
  it("covers the whole artifact entry, not only the archive digest", () => {
    const base = dependencySealKey(artifact());
    expect(dependencySealKey(artifact())).toBe(base);
    expect(dependencySealKey(artifact({ stripComponents: 0 }))).not.toBe(base);
    expect(dependencySealKey(artifact({ executables: { ffmpeg: "bin/ffmpeg", ffprobe: "bin/ffprobe" } }))).not.toBe(base);
    expect(dependencySealKey(artifact({ url: "https://mirror.example.com/ffmpeg.zip" }))).not.toBe(base);
  });

  it("treats an absent stripComponents as zero", () => {
    expect(dependencySealKey(artifact({ stripComponents: undefined }))).toBe(dependencySealKey(artifact({ stripComponents: 0 })));
  });
});

describe("platform selection", () => {
  it("names the running OS and architecture", () => {
    expect(currentDependencyPlatform("linux", "x64")).toBe("linux-x64");
    expect(currentDependencyPlatform("freebsd", "x64")).toBeNull();
  });

  it("fails a required dependency without an artifact and leaves an optional one unavailable", () => {
    expect(() => selectDependencyArtifact(declaration(), "win32-arm64")).toThrow(/dependency-platform-unsupported/);
    expect(selectDependencyArtifact(declaration({ optional: true }), "win32-arm64")).toMatchObject({ kind: "unsupported" });
    expect(selectDependencyArtifact(declaration(), "linux-x64")).toMatchObject({ kind: "artifact", selected: { origin: "github.com" } });
  });
});

describe("origin fingerprint", () => {
  const installed = dependencyOriginFingerprint([declaration()], "linux-x64");

  it("is the declared url host per dependency", () => {
    expect(installed).toEqual({ ffmpeg: "github.com" });
  });

  it("ignores a same-host digest, size or path change", () => {
    const next = dependencyOriginFingerprint([declaration({ artifacts: { "linux-x64": artifact({ sha256: "b".repeat(64), size: 11, url: "https://github.com/owner/repo/releases/download/v2/ffmpeg.zip" }) } })], "linux-x64");
    expect(dependencyOriginChanges(installed, next)).toEqual([]);
  });

  it("reports a host change, and a new dependency on a new host, but not a removal", () => {
    const moved = dependencyOriginFingerprint([declaration({ artifacts: { "linux-x64": artifact({ url: "https://cdn.example.com/ffmpeg.zip" }) } })], "linux-x64");
    expect(dependencyOriginChanges(installed, moved)).toEqual([{ dependencyId: "ffmpeg", before: "github.com", after: "cdn.example.com" }]);
    const added = { ...installed, whisper: "models.example.org" };
    expect(dependencyOriginChanges(installed, added)).toEqual([{ dependencyId: "whisper", before: null, after: "models.example.org" }]);
    expect(dependencyOriginChanges(installed, { ...installed, sox: "github.com" })).toEqual([]);
    expect(dependencyOriginChanges(added, installed)).toEqual([]);
  });
});
