import { describe, expect, it } from "vitest";
import type { DependencyTree, DependencyTreeEntry } from "../archive.js";
import { assertRelocatable, parseElfDynamic, parseMachO, parsePeImports, relocatabilityProblems } from "../relocatability.js";

// Tiny synthetic headers: just the structures the parser reads, never a runnable binary.

function elf64(input: { needed?: string[]; runpath?: string }): Buffer {
  const strings = ["", ...(input.needed ?? []), ...(input.runpath === undefined ? [] : [input.runpath])];
  const offsets: number[] = [];
  let strtab = Buffer.alloc(0);
  for (const value of strings) {
    offsets.push(strtab.length);
    strtab = Buffer.concat([strtab, Buffer.from(`${value}\0`, "utf8")]);
  }
  const strOff = 64 + 2 * 56;
  const dynOff = Math.ceil((strOff + strtab.length) / 8) * 8;
  const dyn: Array<[number, number]> = [];
  for (let index = 0; index < (input.needed ?? []).length; index += 1) dyn.push([1, offsets[index + 1]]);
  if (input.runpath !== undefined) dyn.push([29, offsets[strings.length - 1]]);
  dyn.push([5, strOff], [0, 0]);
  const total = dynOff + dyn.length * 16;
  const out = Buffer.alloc(total);
  out.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  out.writeBigUInt64LE(64n, 32);
  out.writeUInt16LE(56, 54);
  out.writeUInt16LE(2, 56);
  // PT_LOAD covering the file, then PT_DYNAMIC.
  out.writeUInt32LE(1, 64);
  out.writeBigUInt64LE(0n, 64 + 8);
  out.writeBigUInt64LE(0n, 64 + 16);
  out.writeBigUInt64LE(BigInt(total), 64 + 32);
  out.writeUInt32LE(2, 120);
  out.writeBigUInt64LE(BigInt(dynOff), 120 + 8);
  out.writeBigUInt64LE(BigInt(dynOff), 120 + 16);
  out.writeBigUInt64LE(BigInt(dyn.length * 16), 120 + 32);
  strtab.copy(out, strOff);
  dyn.forEach(([tag, value], index) => {
    out.writeBigUInt64LE(BigInt(tag), dynOff + index * 16);
    out.writeBigUInt64LE(BigInt(value), dynOff + index * 16 + 8);
  });
  return out;
}

function machO64(input: { dylibs?: string[]; rpaths?: string[] }): Buffer {
  const commands: Buffer[] = [];
  for (const name of input.dylibs ?? []) {
    const size = Math.ceil((24 + name.length + 1) / 8) * 8;
    const cmd = Buffer.alloc(size);
    cmd.writeUInt32LE(0x0c, 0);
    cmd.writeUInt32LE(size, 4);
    cmd.writeUInt32LE(24, 8);
    cmd.write(name, 24, "utf8");
    commands.push(cmd);
  }
  for (const path of input.rpaths ?? []) {
    const size = Math.ceil((12 + path.length + 1) / 8) * 8;
    const cmd = Buffer.alloc(size);
    cmd.writeUInt32LE(0x8000001c, 0);
    cmd.writeUInt32LE(size, 4);
    cmd.writeUInt32LE(12, 8);
    cmd.write(path, 12, "utf8");
    commands.push(cmd);
  }
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(commands.length, 16);
  header.writeUInt32LE(commands.reduce((sum, cmd) => sum + cmd.length, 0), 20);
  return Buffer.concat([header, ...commands]);
}

function pe64(imports: string[]): Buffer {
  const out = Buffer.alloc(0x400);
  out.write("MZ", 0, "latin1");
  const pe = 0x40;
  out.writeUInt32LE(pe, 0x3c);
  out.writeUInt32LE(0x00004550, pe);
  out.writeUInt16LE(1, pe + 6);
  const optional = pe + 24;
  const optionalSize = 112 + 16 * 8;
  out.writeUInt16LE(optionalSize, pe + 20);
  out.writeUInt16LE(0x20b, optional);
  out.writeUInt32LE(16, optional + 108);
  const directories = optional + 112;
  out.writeUInt32LE(0x1000, directories + 8);
  out.writeUInt32LE(20 * (imports.length + 1), directories + 12);
  const section = optional + optionalSize;
  out.writeUInt32LE(0x200, section + 8);
  out.writeUInt32LE(0x1000, section + 12);
  out.writeUInt32LE(0x200, section + 16);
  out.writeUInt32LE(0x200, section + 20);
  let nameRva = 0x1000 + 20 * (imports.length + 1);
  imports.forEach((name, index) => {
    out.writeUInt32LE(nameRva, 0x200 + index * 20 + 12);
    out.write(`${name}\0`, 0x200 + (nameRva - 0x1000), "latin1");
    nameRva += name.length + 1;
  });
  return out;
}

function tree(files: Record<string, Buffer>, links: Record<string, string> = {}): DependencyTree {
  const entries = new Map<string, DependencyTreeEntry>();
  for (const [path, data] of Object.entries(files)) entries.set(path, { kind: "file", path, data });
  for (const [path, target] of Object.entries(links)) entries.set(path, { kind: "symlink", path, target });
  return { entries };
}

describe("ELF", () => {
  it("parses DT_NEEDED and DT_RUNPATH", () => {
    const dynamic = parseElfDynamic(elf64({ needed: ["libavcodec.so.61", "libc.so.6"], runpath: "$ORIGIN/../lib" }));
    if (!dynamic) throw new Error("missing dynamic table");
    expect(Array.from(dynamic.needed)).toEqual(["libavcodec.so.61", "libc.so.6"]);
    expect(dynamic.runPaths).toEqual(["$ORIGIN/../lib"]);
  });

  it("checks imports through the end of a long table and bounds the reported failures", () => {
    const binary = elf64({ needed: ["libc.so.6", "missing.so"] });
    const start = Number(binary.readBigUInt64LE(128));
    const count = 10000;
    const expanded = Buffer.concat([binary.subarray(0, start), Buffer.alloc(count * 16), binary.subarray(start + 16)]);
    expanded.fill(binary.subarray(start, start + 16), start, start + count * 16);
    expanded.writeBigUInt64LE(BigInt(expanded.length - start), 152);
    const t = tree({ tool: expanded });
    const inspect = () => relocatabilityProblems(t, "linux-x64", { tool: "tool" });
    expect(inspect()).toEqual([expect.objectContaining({ entry: "DT_NEEDED missing.so" })]);
    expanded.fill(binary.subarray(start + 16, start + 32), start, start + count * 16);
    expect(inspect().length).toBeLessThanOrEqual(5);
  });

  it("bounds the run path components retained for import lookup", () => {
    const runpath = Array.from({ length: 1025 }, (_, i) => `$ORIGIN/lib${i}`).join(":");
    expect(() => parseElfDynamic(elf64({ runpath }))).toThrow(/too many ELF run paths/);
  });

  it("accepts an executable whose $ORIGIN run path reaches its shipped library", () => {
    const t = tree({ "bin/ffmpeg": elf64({ needed: ["libavcodec.so.61", "libc.so.6"], runpath: "$ORIGIN/../lib" }) }, { "lib/libavcodec.so.61": "libavcodec.so.61.19.100" });
    expect(relocatabilityProblems(t, "linux-x64", { ffmpeg: "bin/ffmpeg" })).toEqual([]);
  });

  it("refuses an absolute run path and a shipped library without any run path", () => {
    const t = tree({
      "bin/ffmpeg": elf64({ needed: ["libavcodec.so.61"], runpath: "/opt/ffmpeg/lib" }),
      "lib/libavcodec.so.61": elf64({ needed: ["libswresample.so.5"] }),
    });
    const problems = relocatabilityProblems(t, "linux-x64", { ffmpeg: "bin/ffmpeg" });
    expect(problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "bin/ffmpeg", entry: "run path /opt/ffmpeg/lib" }),
      expect.objectContaining({ file: "lib/libavcodec.so.61", entry: "DT_NEEDED libswresample.so.5" }),
    ]));
    expect(() => assertRelocatable("ffmpeg", t, "linux-x64", { ffmpeg: "bin/ffmpeg" })).toThrow(/dependency-not-relocatable/);
  });

  it("refuses a needed library the executable's run path does not reach", () => {
    const t = tree({ "bin/ffmpeg": elf64({ needed: ["libavcodec.so.61"], runpath: "$ORIGIN/../lib" }) });
    expect(relocatabilityProblems(t, "linux-x64", { ffmpeg: "bin/ffmpeg" })).toEqual([
      expect.objectContaining({ entry: "DT_NEEDED libavcodec.so.61", why: "is not under any of its $ORIGIN run paths" }),
    ]);
  });

  it("accepts a binary that needs only the system loader set", () => {
    const t = tree({ "ffmpeg": elf64({ needed: ["libc.so.6", "libm.so.6"] }) });
    expect(relocatabilityProblems(t, "linux-arm64", { ffmpeg: "ffmpeg" })).toEqual([]);
  });
});

describe("Mach-O", () => {
  it("parses load names and run paths", () => {
    expect(parseMachO(machO64({ dylibs: ["@rpath/libavcodec.61.dylib"], rpaths: ["@loader_path/../lib"] })))
      .toEqual([{ dylibs: ["@rpath/libavcodec.61.dylib"], rpaths: ["@loader_path/../lib"] }]);
  });

  it("accepts loader-relative and system names", () => {
    const t = tree({ "bin/ffmpeg": machO64({ dylibs: ["@rpath/libavcodec.61.dylib", "/usr/lib/libSystem.B.dylib", "/System/Library/Frameworks/CoreMedia.framework/CoreMedia"], rpaths: ["@loader_path/../lib"] }) });
    expect(relocatabilityProblems(t, "darwin-arm64", { ffmpeg: "bin/ffmpeg" })).toEqual([]);
  });

  it("refuses an absolute install name and an absolute LC_RPATH", () => {
    const t = tree({ "bin/ffmpeg": machO64({ dylibs: ["/opt/homebrew/lib/libavcodec.61.dylib"], rpaths: ["/opt/homebrew/lib"] }) });
    expect(relocatabilityProblems(t, "darwin-arm64", { ffmpeg: "bin/ffmpeg" })).toEqual([
      expect.objectContaining({ entry: "LC_LOAD_DYLIB /opt/homebrew/lib/libavcodec.61.dylib" }),
      expect.objectContaining({ entry: "LC_RPATH /opt/homebrew/lib" }),
    ]);
  });

  it("does not mistake a Java class file for a fat Mach-O", () => {
    const klass = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41, 0, 0, 0, 0]);
    expect(parseMachO(klass)).toBeNull();
  });
});

describe("PE", () => {
  it("parses the import table", () => {
    expect(parsePeImports(pe64(["avcodec-61.dll", "KERNEL32.dll"]))).toEqual(["avcodec-61.dll", "KERNEL32.dll"]);
  });

  it("accepts shipped DLLs beside the executable and system DLLs", () => {
    const t = tree({
      "bin/ffmpeg.exe": pe64(["avcodec-61.dll", "KERNEL32.dll"]),
      "bin/avcodec-61.dll": pe64(["avutil-59.dll"]),
      "bin/avutil-59.dll": pe64(["KERNEL32.dll"]),
    });
    expect(relocatabilityProblems(t, "win32-x64", { ffmpeg: "bin/ffmpeg.exe" })).toEqual([]);
  });

  it("refuses a shipped DLL that is not beside the executable", () => {
    const t = tree({
      "bin/ffmpeg.exe": pe64(["avcodec-61.dll"]),
      "lib/avcodec-61.dll": pe64([]),
    });
    expect(relocatabilityProblems(t, "win32-x64", { ffmpeg: "bin/ffmpeg.exe" })).toEqual([
      expect.objectContaining({ file: "bin/ffmpeg.exe", entry: "import avcodec-61.dll" }),
    ]);
  });
});
