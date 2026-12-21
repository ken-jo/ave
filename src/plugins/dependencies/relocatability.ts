/**
 * Relocatability by header parsing, never by running anything. The host sets no loader environment for a sealed dependency, so
 * every shared library must resolve from the binary's own location:
 * - Windows: a DLL the archive ships must sit beside the executable that loads it (the loader searches the application folder).
 * - Linux: every ELF run path is `$ORIGIN`-relative; without one, only the system loader set may be needed.
 * - macOS: every Mach-O load name is `@loader_path`, `@rpath`, `@executable_path` or a system path, and every LC_RPATH is
 *   `@loader_path` or `@executable_path` relative.
 */
import { posix } from "node:path";
import type { PluginDependencyPlatform } from "../public-contract.js";
import { FileRange, inspectBinary } from "./file-range.js";
import type { DependencyTree, DependencyTreeEntry } from "./archive.js";
import { PluginDependencyError } from "./errors.js";

/** glibc and musl loader set: present on every Linux system and resolved by the loader without a run path. */
const LINUX_SYSTEM_LIBRARIES: ReadonlySet<string> = new Set([
  "libc.so.6", "libm.so.6", "libdl.so.2", "libpthread.so.0", "librt.so.1", "libresolv.so.2", "libutil.so.1", "libanl.so.1",
  "ld-linux-x86-64.so.2", "ld-linux-aarch64.so.1", "linux-vdso.so.1", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1",
  "ld-musl-x86_64.so.1", "ld-musl-aarch64.so.1",
]);
const MACHO_SYSTEM_PREFIXES = ["/usr/lib/", "/System/"];
const MACHO_RELATIVE_PREFIXES = ["@loader_path/", "@rpath/", "@executable_path/"];
const MACHO_RPATH_PREFIXES = ["@loader_path", "@executable_path"];

export interface RelocatabilityProblem {
  file: string;
  entry: string;
  why: string;
}

type Binary = Buffer | FileRange;

function range(data: Binary, at: number, size: number): Buffer {
  return data instanceof FileRange ? data.read(at, size) : data.subarray(at, at + size);
}

class Bytes {
  constructor(readonly data: Binary, readonly little: boolean) {}
  u16(at: number): number {
    const bytes = range(this.data, at, 2);
    return this.little ? bytes.readUInt16LE(0) : bytes.readUInt16BE(0);
  }
  u32(at: number): number {
    const bytes = range(this.data, at, 4);
    return this.little ? bytes.readUInt32LE(0) : bytes.readUInt32BE(0);
  }
  u64(at: number): number {
    const bytes = range(this.data, at, 8);
    const value = this.little ? bytes.readBigUInt64LE(0) : bytes.readBigUInt64BE(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("header value too large");
    return Number(value);
  }
  cstring(at: number, end = this.data.length): string {
    if (at < 0 || at >= end) throw new RangeError("string outside the file");
    // An import name or loader path must fit within one header window.
    const bytes = range(this.data, at, Math.min(end - at, this.data.length - at, 65536));
    const stop = bytes.indexOf(0);
    if (stop < 0) throw new RangeError("unterminated string");
    return bytes.toString("utf8", 0, stop);
  }
}

// ── ELF ─────────────────────────────────────────────────────────────

interface ElfDynamic { needed: string[]; runPaths: string[] }

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_RPATH = 15;
const DT_RUNPATH = 29;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;

function isElf(data: Binary): boolean {
  return data.length >= 52 && range(data, 0, 4).readUInt32BE() === 0x7f454c46;
}

/** Null for a static ELF (no dynamic section). */
export function parseElfDynamic(data: Binary): ElfDynamic | null {
  const ident = range(data, 0, 6);
  const is64 = ident[4] === 2;
  if (ident[4] !== 1 && !is64) throw new RangeError("unknown ELF class");
  if (ident[5] !== 1 && ident[5] !== 2) throw new RangeError("unknown ELF data encoding");
  const b = new Bytes(data, ident[5] === 1);
  const word = (at: number) => (is64 ? b.u64(at) : b.u32(at));
  const phoff = is64 ? b.u64(32) : b.u32(28);
  const phentsize = b.u16(is64 ? 54 : 42);
  const phnum = b.u16(is64 ? 56 : 44);
  const loads: Array<{ vaddr: number; offset: number; filesz: number }> = [];
  let dynamic: { offset: number; size: number } | null = null;
  for (let i = 0; i < phnum; i += 1) {
    const at = phoff + i * phentsize;
    const type = b.u32(at);
    const offset = is64 ? b.u64(at + 8) : b.u32(at + 4);
    const vaddr = is64 ? b.u64(at + 16) : b.u32(at + 8);
    const filesz = is64 ? b.u64(at + 32) : b.u32(at + 16);
    if (type === PT_LOAD) loads.push({ vaddr, offset, filesz });
    if (type === PT_DYNAMIC) dynamic = { offset, size: filesz };
  }
  if (dynamic === null) return null;
  const entrySize = is64 ? 16 : 8;
  const raw: Array<{ tag: number; value: number }> = [];
  let strtab: number | null = null;
  for (let at = dynamic.offset; at + entrySize <= dynamic.offset + dynamic.size; at += entrySize) {
    const tag = word(at);
    const value = word(at + entrySize / 2);
    if (tag === DT_NULL) break;
    if (tag === DT_STRTAB) strtab = value;
    raw.push({ tag, value });
  }
  const needsStrings = raw.some((entry) => entry.tag === DT_NEEDED || entry.tag === DT_RPATH || entry.tag === DT_RUNPATH);
  if (!needsStrings) return { needed: [], runPaths: [] };
  if (strtab === null) throw new RangeError("dynamic section names strings but has no DT_STRTAB");
  const strtabAddress = strtab;
  const segment = loads.find((load) => strtabAddress >= load.vaddr && strtabAddress < load.vaddr + load.filesz);
  if (!segment) throw new RangeError("DT_STRTAB is outside every loaded segment");
  const strtabOffset = segment.offset + (strtab - segment.vaddr);
  const result: ElfDynamic = { needed: [], runPaths: [] };
  for (const entry of raw) {
    if (entry.tag === DT_NEEDED) result.needed.push(b.cstring(strtabOffset + entry.value));
    if (entry.tag === DT_RPATH || entry.tag === DT_RUNPATH) result.runPaths.push(...b.cstring(strtabOffset + entry.value).split(":"));
  }
  return result;
}

function originRelative(component: string): boolean {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the dynamic loader's literal ${ORIGIN} token, not a template
  return component === "$ORIGIN" || component === "${ORIGIN}" || component.startsWith("$ORIGIN/") || component.startsWith("${ORIGIN}/");
}

function elfProblems(tree: DependencyTree, executables: ReadonlySet<string>): RelocatabilityProblem[] {
  const problems: RelocatabilityProblem[] = [];
  for (const entry of tree.entries.values()) {
    if (entry.kind !== "file") continue;
    let dynamic: ElfDynamic | null;
    try {
      dynamic = inspectBinary(entry.data, (data) => isElf(data) ? parseElfDynamic(data) : null);
    } catch (error) {
      problems.push({ file: entry.path, entry: "ELF header", why: `cannot be parsed (${(error as Error).message})` });
      continue;
    }
    if (dynamic === null) continue;
    const runPaths = dynamic.runPaths.filter((component) => component.length > 0);
    for (const component of runPaths) {
      if (!originRelative(component)) problems.push({ file: entry.path, entry: `run path ${component}`, why: "is not $ORIGIN-relative" });
    }
    for (const needed of dynamic.needed) {
      if (LINUX_SYSTEM_LIBRARIES.has(needed)) continue;
      if (runPaths.length === 0) {
        problems.push({ file: entry.path, entry: `DT_NEEDED ${needed}`, why: "is outside the system loader set and the file has no $ORIGIN run path" });
        continue;
      }
      // A declared executable must find each non-system library under one of its own $ORIGIN run paths.
      if (!executables.has(entry.path)) continue;
      const dir = posix.dirname(entry.path);
      const found = runPaths.filter(originRelative).some((component) => {
        const relative = component.replace(/^\$\{?ORIGIN\}?/u, ".");
        const candidate = posix.normalize(posix.join(dir, relative, needed));
        return !candidate.startsWith("../") && tree.entries.has(candidate);
      });
      if (!found) problems.push({ file: entry.path, entry: `DT_NEEDED ${needed}`, why: "is not under any of its $ORIGIN run paths" });
    }
  }
  return problems;
}

// ── Mach-O ──────────────────────────────────────────────────────────

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MAX_FAT_ARCHES = 16;
const LC_REQ_DYLD = 0x80000000;
const DYLIB_COMMANDS: ReadonlySet<number> = new Set([
  0x0c, // LC_LOAD_DYLIB
  (0x18 | LC_REQ_DYLD) >>> 0, // LC_LOAD_WEAK_DYLIB
  (0x1f | LC_REQ_DYLD) >>> 0, // LC_REEXPORT_DYLIB
  0x20, // LC_LAZY_LOAD_DYLIB
  (0x23 | LC_REQ_DYLD) >>> 0, // LC_LOAD_UPWARD_DYLIB
]);
const LC_RPATH = (0x1c | LC_REQ_DYLD) >>> 0;

interface MachLoad { dylibs: string[]; rpaths: string[] }

/** Null when the bytes are not a Mach-O file (thin or fat). */
export function parseMachO(data: Binary): MachLoad[] | null {
  if (data.length < 8) return null;
  const be = range(data, 0, 4).readUInt32BE();
  if (be === FAT_MAGIC || be === FAT_MAGIC_64) {
    const count = range(data, 4, 4).readUInt32BE();
    // Java class files share the fat magic; their "count" is a version number far above any real arch count.
    if (count === 0 || count > MAX_FAT_ARCHES) return null;
    const b = new Bytes(data, false);
    const size = be === FAT_MAGIC_64 ? 32 : 20;
    const slices: MachLoad[] = [];
    for (let i = 0; i < count; i += 1) {
      const at = 8 + i * size;
      const offset = be === FAT_MAGIC_64 ? b.u64(at + 8) : b.u32(at + 8);
      const length = be === FAT_MAGIC_64 ? b.u64(at + 16) : b.u32(at + 12);
      if (offset + length > data.length) throw new RangeError("fat slice outside the file");
      const slice = parseThinMachO(data instanceof FileRange ? data.slice(offset, length) : data.subarray(offset, offset + length));
      if (slice === null) throw new RangeError("fat slice is not a Mach-O image");
      slices.push(slice);
    }
    return slices;
  }
  const thin = parseThinMachO(data);
  return thin === null ? null : [thin];
}

function parseThinMachO(data: Binary): MachLoad | null {
  if (data.length < 28) return null;
  const le = range(data, 0, 4).readUInt32LE();
  const little = le === MH_MAGIC || le === MH_MAGIC_64;
  const bigMagic = range(data, 0, 4).readUInt32BE();
  if (!little && bigMagic !== MH_MAGIC && bigMagic !== MH_MAGIC_64) return null;
  const b = new Bytes(data, little);
  const is64 = b.u32(0) === MH_MAGIC_64;
  const ncmds = b.u32(16);
  let at = is64 ? 32 : 28;
  const load: MachLoad = { dylibs: [], rpaths: [] };
  for (let i = 0; i < ncmds; i += 1) {
    const cmd = b.u32(at);
    const cmdsize = b.u32(at + 4);
    if (cmdsize < 8 || at + cmdsize > data.length) throw new RangeError("load command outside the file");
    if (DYLIB_COMMANDS.has(cmd)) load.dylibs.push(b.cstring(at + b.u32(at + 8), at + cmdsize));
    if (cmd === LC_RPATH) load.rpaths.push(b.cstring(at + b.u32(at + 8), at + cmdsize));
    at += cmdsize;
  }
  return load;
}

function machOProblems(tree: DependencyTree): RelocatabilityProblem[] {
  const problems: RelocatabilityProblem[] = [];
  for (const entry of tree.entries.values()) {
    if (entry.kind !== "file") continue;
    let loads: MachLoad[] | null;
    try {
      loads = inspectBinary(entry.data, parseMachO);
    } catch (error) {
      problems.push({ file: entry.path, entry: "Mach-O header", why: `cannot be parsed (${(error as Error).message})` });
      continue;
    }
    for (const load of loads ?? []) {
      for (const name of load.dylibs) {
        if (MACHO_RELATIVE_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
        if (MACHO_SYSTEM_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
        problems.push({ file: entry.path, entry: `LC_LOAD_DYLIB ${name}`, why: "is neither loader-relative nor a system path" });
      }
      for (const rpath of load.rpaths) {
        if (MACHO_RPATH_PREFIXES.some((prefix) => rpath === prefix || rpath.startsWith(`${prefix}/`))) continue;
        problems.push({ file: entry.path, entry: `LC_RPATH ${rpath}`, why: "is not @loader_path or @executable_path relative" });
      }
    }
  }
  return problems;
}

// ── PE ──────────────────────────────────────────────────────────────

/** Imported DLL names (normal and delay-load), or null when the bytes are not a PE image. */
export function parsePeImports(data: Binary): string[] | null {
  if (data.length < 64 || range(data, 0, 2).readUInt16BE() !== 0x4d5a) return null;
  const b = new Bytes(data, true);
  const pe = b.u32(0x3c);
  if (pe + 24 > data.length || b.u32(pe) !== 0x00004550) return null;
  const sections = b.u16(pe + 6);
  const optionalSize = b.u16(pe + 20);
  const optional = pe + 24;
  const magic = b.u16(optional);
  if (magic !== 0x10b && magic !== 0x20b) throw new RangeError("unknown PE optional header");
  const directories = optional + (magic === 0x20b ? 112 : 96);
  const directoryCount = b.u32(directories - 4);
  const table = optional + optionalSize;
  const toOffset = (rva: number): number => {
    for (let i = 0; i < sections; i += 1) {
      const at = table + i * 40;
      const virtualSize = b.u32(at + 8);
      const virtualAddress = b.u32(at + 12);
      const rawSize = b.u32(at + 16);
      const rawPointer = b.u32(at + 20);
      if (rva >= virtualAddress && rva < virtualAddress + Math.max(virtualSize, rawSize)) return rawPointer + (rva - virtualAddress);
    }
    throw new RangeError(`RVA ${rva} is outside every section`);
  };
  const names: string[] = [];
  if (directoryCount > 1) {
    const rva = b.u32(directories + 8);
    if (rva !== 0) {
      for (let at = toOffset(rva); ; at += 20) {
        const nameRva = b.u32(at + 12);
        if (nameRva === 0 && b.u32(at) === 0) break;
        names.push(b.cstring(toOffset(nameRva)));
      }
    }
  }
  if (directoryCount > 13) {
    const rva = b.u32(directories + 13 * 8);
    if (rva !== 0) {
      for (let at = toOffset(rva); ; at += 32) {
        const nameRva = b.u32(at + 4);
        if (nameRva === 0) break;
        names.push(b.cstring(toOffset(nameRva)));
      }
    }
  }
  return names;
}

function peProblems(tree: DependencyTree, executables: readonly string[]): RelocatabilityProblem[] {
  const problems: RelocatabilityProblem[] = [];
  const dllsByName = new Map<string, string[]>();
  for (const entry of tree.entries.values()) {
    if (entry.kind !== "file") continue;
    const name = posix.basename(entry.path).toLowerCase();
    dllsByName.set(name, [...(dllsByName.get(name) ?? []), entry.path]);
  }
  for (const executable of executables) {
    const appDir = posix.dirname(executable);
    const seen = new Set<string>();
    const queue = [executable];
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      if (seen.has(file)) continue;
      seen.add(file);
      const entry = tree.entries.get(file) as Extract<DependencyTreeEntry, { kind: "file" }> | undefined;
      if (entry === undefined) continue;
      let imports: string[] | null;
      try {
        imports = inspectBinary(entry.data, parsePeImports);
      } catch (error) {
        problems.push({ file, entry: "PE header", why: `cannot be parsed (${(error as Error).message})` });
        continue;
      }
      for (const imported of imports ?? []) {
        const shipped = dllsByName.get(imported.toLowerCase());
        if (shipped === undefined) continue;
        const beside = shipped.find((candidate) => posix.dirname(candidate) === appDir);
        if (beside === undefined) {
          problems.push({ file, entry: `import ${imported}`, why: `ships at ${shipped[0]}, not beside ${executable}` });
          continue;
        }
        queue.push(beside);
      }
    }
  }
  return problems;
}

/** Every problem for the platform's binary format; empty when the artifact is relocatable. */
export function relocatabilityProblems(
  tree: DependencyTree,
  platform: PluginDependencyPlatform,
  executables: Readonly<Record<string, string>>,
): RelocatabilityProblem[] {
  const declared = Object.values(executables);
  if (platform.startsWith("win32-")) return peProblems(tree, declared);
  if (platform.startsWith("linux-")) return elfProblems(tree, new Set(declared));
  return machOProblems(tree);
}

export function assertRelocatable(
  dependencyId: string,
  tree: DependencyTree,
  platform: PluginDependencyPlatform,
  executables: Readonly<Record<string, string>>,
): void {
  const problems = relocatabilityProblems(tree, platform, executables);
  if (problems.length === 0) return;
  const listed = problems.slice(0, 5).map((problem) => `${problem.file}: ${problem.entry} ${problem.why}`).join("; ");
  throw new PluginDependencyError(
    "dependency-not-relocatable",
    `dependency "${dependencyId}" for ${platform}: ${listed}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}`,
  );
}
