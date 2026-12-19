import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, readSync } from "node:fs";
import { win32 } from "node:path";
import { admitLocalRoute, localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import { matchesWindowsConfigurationFacts } from "../../shared/windows-configuration-handles.js";
import { admitWindowsReparse, pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { stripExtendedPathPrefix } from "../sandbox-path-spelling.js";

export interface ShellExecutableIdentity {
  readonly path: string;
  readonly identity: string;
  readonly sha256?: string;
}

const MAX_HASH_BYTES = 64 * 1024 * 1024;

export function sameShellExecutable(a: ShellExecutableIdentity | undefined, b: ShellExecutableIdentity): boolean {
  return a !== undefined && win32.normalize(a.path).toLowerCase() === win32.normalize(b.path).toLowerCase()
    && a.identity === b.identity && b.sha256 !== undefined && a.sha256 === b.sha256;
}

export function containsExecutableRoot(root: string, path: string): boolean {
  const relative = win32.relative(root, path);
  return relative !== ".." && !relative.startsWith("..\\") && !win32.isAbsolute(relative);
}

/** Bind the existing physical image and digest checks to an explicit local image. */
export function proveLocalShellExecutable(
  path: string, writeRoots: readonly string[], options: { require64Bit?: true } = {},
): ShellExecutableIdentity | undefined {
  return withLocalityDecision(() => {
    const route = admitLocalRoute(path, { rejectDanglingLink: true });
    if (route.followedLink || route.physical === undefined || win32.relative(path, route.physical) !== "") return undefined;
    return proveExecutable(path, route.verdict, writeRoots, options);
  });
}

export function proveExecutable(
  path: string, verdict: ReturnType<typeof admitLocalRoute>["verdict"], writeRoots: readonly string[], options: { require64Bit?: true } = {},
): ShellExecutableIdentity | undefined {
  const fd = localFs.open(verdict, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_HASH_BYTES)) return undefined;
    if (options.require64Bit && !has64BitWindowsImageHeader(fd, before.size)) return undefined;
    const sha256 = hashExecutable(fd, before.size);
    if (sha256 === undefined) return undefined;
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return undefined;

    // Pin the name afresh while the hashed handle is still open.
    const [facts] = pinWindowsPaths([path]);
    if (facts?.exists !== true || facts.directory || facts.canonical === null || facts.volumeSerial === null
        || facts.fileId === null || BigInt(facts.fileId) === 0n || admitWindowsReparse(facts, "grant") !== true
        || !matchesWindowsConfigurationFacts(before, { path, facts, changeTimeRequired: true })) return undefined;
    const target = stripExtendedPathPrefix(facts.canonical);
    if (win32.relative(path, target) !== "" || writeRoots.some(root => containsExecutableRoot(root, target))) return undefined;

    // The matched pathname pin also carries the full-width identity stored in existing rules.
    const identity = `file:${BigInt(facts.volumeSerial)}:${BigInt(facts.fileId)}`;
    return Object.freeze({ path: target, identity, sha256 });
  } finally { closeSync(fd); }
}

function has64BitWindowsImageHeader(fd: number, size: bigint): boolean {
  const dosHeader = Buffer.alloc(64);
  if (readSync(fd, dosHeader, 0, dosHeader.length, 0) !== dosHeader.length || dosHeader.readUInt16LE(0) !== 0x5a4d) return false;
  const offset = dosHeader.readUInt32LE(0x3c);
  const peHeader = Buffer.alloc(26);
  if (offset < dosHeader.length || BigInt(offset + peHeader.length) > size
    || readSync(fd, peHeader, 0, peHeader.length, offset) !== peHeader.length) return false;
  return peHeader.readUInt32LE(0) === 0x00004550 && [0x8664, 0xaa64].includes(peHeader.readUInt16LE(4))
    && peHeader.readUInt16LE(24) === 0x20b;
}

function hashExecutable(fd: number, size: bigint): string | undefined {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  for (;;) {
    const bytes = readSync(fd, buffer, 0, buffer.length, null);
    if (bytes === 0) break;
    total += bytes;
    if (total > MAX_HASH_BYTES) return undefined;
    hash.update(buffer.subarray(0, bytes));
  }
  return size === BigInt(total) ? hash.digest("hex") : undefined;
}
