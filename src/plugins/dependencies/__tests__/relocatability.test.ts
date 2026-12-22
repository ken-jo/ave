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

function pe64(imports: string[], delayed: string[] = []): Buffer {
  const normalSize = 20 * (imports.length + 1);
  const delaySize = 32 * (delayed.length + 1);
  const size = normalSize + delaySize + [...imports, ...delayed].reduce((total, name) => total + name.length + 1, 0);
  const out = Buffer.alloc(0x200 + size);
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
  out.writeUInt32LE(normalSize, directories + 12);
  out.writeUInt32LE(0x1000 + normalSize, directories + 13 * 8);
  out.writeUInt32LE(delaySize, directories + 13 * 8 + 4);
  const section = optional + optionalSize;
  out.writeUInt32LE(size, section + 8);
  out.writeUInt32LE(0x1000, section + 12);
  out.writeUInt32LE(size, section + 16);
  out.writeUInt32LE(0x200, section + 20);
  let nameRva = 0x1000 + normalSize + delaySize;
  function writeName(name: string, at: number) {
    out.writeUInt32LE(nameRva, at);
    out.write(`${name}\0`, 0x200 + (nameRva - 0x1000), "latin1");
    nameRva += name.length + 1;
  }
  imports.forEach((name, index) => { writeName(name, 0x200 + index * 20 + 12); });
  delayed.forEach((name, index) => { writeName(name, 0x200 + normalSize + index * 32 + 4); });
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

function fatMachO(slice: Buffer, count: number): Buffer {
  const header = Buffer.alloc(8 + 20 * count);
  header.writeUInt32BE(0xcafebabe);
  header.writeUInt32BE(count, 4);
  for (let i = 0; i < count; i += 1) {
    header.writeUInt32BE(0x0100000c, 8 + i * 20);
    header.writeUInt32BE(header.length + i * slice.length, 16 + i * 20);
    header.writeUInt32BE(slice.length, 20 + i * 20);
  }
  return Buffer.concat([header, ...Array<Buffer>(count).fill(slice)]);
}

describe("Mach-O", () => {
  it("inspects every slice at the architecture limit and rejects a count overlapping a class version", () => {
    const slice = machO64({ dylibs: ["@rpath/a"] });
    expect(parseMachO(fatMachO(slice, 16))).toEqual(Array(16).fill({ dylibs: ["@rpath/a"], rpaths: [] }));
    expect(() => parseMachO(fatMachO(slice, 45))).toThrow(/too many Mach-O architectures/);
  });

  it.each([0xcafebabe, 0xcafebabf])("refuses excess architecture records for magic %i", (magic) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(magic);
    header.writeUInt32BE(17, 4);
    expect(() => parseMachO(header)).toThrow(/too many Mach-O architectures/);
  });

  it("limits the load command count", () => {
    const many = machO64({ dylibs: Array<string>(16385).fill("@rpath/a") });
    expect(() => assertRelocatable("tool", tree({ tool: many }), "darwin-arm64", { tool: "tool" })).toThrow(/too many Mach-O/);
  });

  it("limits combined load text across fat slices", () => {
    const slice = machO64({
      dylibs: Array<string>(5).fill(`@rpath/${"a".repeat(60000)}`),
      rpaths: Array<string>(5).fill(`@loader_path/${"b".repeat(60000)}`),
    });
    expect(() => parseMachO(fatMachO(slice, 2))).toThrow(/Mach-O.*text/);
  });

  it("bounds diagnostics across load names and run paths", () => {
    const tool = machO64({ dylibs: ["/a", "/b"], rpaths: ["/c", "/d", "/e", "/f"] });
    expect(relocatabilityProblems(tree({ tool }), "darwin-arm64", { tool: "tool" })).toHaveLength(5);
  });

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

  it.each([45, 65])("recognizes a class file with major version %i", (major) => {
    const klass = Buffer.from("cafebabe000000000005070002010001410700040100106a6176612f6c616e672f4f626a6563740021000100030000000000000000", "hex");
    klass.writeUInt16BE(major, 6);
    expect(parseMachO(klass)).toBeNull();
  });
});

describe("PE", () => {
  it("shares the descriptor limit between normal and delayed imports", () => {
    const tool = pe64(Array<string>(16384).fill("a.dll"), ["late.dll"]);
    expect(() => assertRelocatable("tool", tree({ tool }), "win32-x64", { tool: "tool" })).toThrow(/too many PE/);
  });

  it("shares the text limit between normal and delayed imports", () => {
    const names = Array<string>(9).fill("a".repeat(60000));
    expect(() => parsePeImports(pe64(names, names))).toThrow(/PE.*text/);
  });

  it("visits repeated and cyclic imports once and checks delayed dependencies", () => {
    const t = tree({
      tool: pe64(["a.dll", "A.dll"], ["a.dll"]),
      "a.dll": pe64(["a.dll"], ["missing.dll"]),
      "lib/missing.dll": pe64([]),
    });
    expect(relocatabilityProblems(t, "win32-x64", { tool: "tool" })).toEqual([
      expect.objectContaining({ file: "a.dll", entry: "import missing.dll" }),
    ]);
  });

  it("bounds diagnostics across import descriptors", () => {
    const t = tree({ tool: pe64(Array<string>(10).fill("a.dll")), "lib/a.dll": pe64([]) });
    expect(relocatabilityProblems(t, "win32-x64", { tool: "tool" })).toHaveLength(5);
  });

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
