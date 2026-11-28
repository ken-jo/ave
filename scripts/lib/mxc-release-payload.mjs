// The containment payload a Windows release-gate record is bound to: the files the container route executes, as the
// package ships them under its resources folder. The probe, the record writer, the post-package check and the boot
// loader all measure it with this module, so a record from one package never matches another.
import { createHash } from "node:crypto";
import { promises as nodeFs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ARCHES = ["x64", "arm64"];
// The packager's per-arch macro, spelled out so it is not read as a template literal.
const ARCH = "$" + "{arch}";
/** Written by the after-pack step beside the launcher; binds the supervisor executable and its DLLs. */
export const SUPERVISOR_RUNTIME_PINS = "supervisor-runtime-pins.json";
const SDK_TREES = ["@microsoft/mxc-sdk", "koffi", `@koromix/koffi-win32-${ARCH}`];
const NATIVE_FILES = [`mxc/${ARCH}/wxc-exec.exe`, `windows-job/${ARCH}/ave-job.exe`, `windows-path-kind/${ARCH}/ave-path-kind.exe`];
const RECORD_FOLDER = "mxc-release-gate/";

function assertArch(arch) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release payload architecture: ${arch}`);
}

/** Single files and whole trees, relative to the resources folder with `/` separators. */
export function mxcReleasePayloadRoots(arch) {
  assertArch(arch);
  return {
    files: ["app.asar", ...NATIVE_FILES.map((file) => file.replace(ARCH, arch)), `mxc/${arch}/${SUPERVISOR_RUNTIME_PINS}`],
    trees: SDK_TREES.map((tree) => `app.asar.unpacked/node_modules/${tree.replace(ARCH, arch)}`),
  };
}

/** The same roots, read from the package configuration: every per-architecture Windows resource except the record itself,
 * and the unpacked SDK and addon trees. */
export function deriveMxcReleasePayloadRoots(build, arch) {
  assertArch(arch);
  const launcher = build.win.extraResources.filter((entry) => entry.to.includes(ARCH) && !entry.to.startsWith(RECORD_FOLDER))
    .map((entry) => entry.to.replace(ARCH, arch));
  const trees = build.asarUnpack
    .map((pattern) => /^node_modules\/(.+)\/\*\*$/u.exec(pattern)?.[1])
    .filter((tree) => tree !== undefined && SDK_TREES.some((name) => name.replace(ARCH, "*") === tree))
    .map((tree) => `app.asar.unpacked/node_modules/${tree.replace("*", arch)}`);
  return { files: ["app.asar", ...launcher, `mxc/${arch}/${SUPERVISOR_RUNTIME_PINS}`], trees };
}

/** Inside Electron the archive must be read as the file it is, not as the folder the patched file system presents. */
function hostFs() {
  const electron = process.versions.electron !== undefined || process.env.ELECTRON_RUN_AS_NODE !== undefined;
  return electron ? createRequire(import.meta.url)("original-fs").promises : nodeFs;
}

async function sha256Of(fs, file) {
  const hash = createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
  return hash.digest("hex");
}

/** Every payload file with its size, in path order. A link, junction or other non-regular entry anywhere in a root refuses. */
async function listPayload(resources, arch, fs) {
  const { files, trees } = mxcReleasePayloadRoots(arch);
  const found = [];
  const visit = async (relative, expectFile) => {
    const entry = await fs.lstat(path.join(resources, ...relative.split("/")));
    if (entry.isSymbolicLink()) throw new Error(`Release payload entry is a link: ${relative}`);
    if (entry.isFile()) { found.push([relative, entry.size]); return; }
    if (expectFile || !entry.isDirectory()) throw new Error(`Release payload entry is not a regular file: ${relative}`);
    for (const name of (await fs.readdir(path.join(resources, ...relative.split("/")))).sort()) await visit(`${relative}/${name}`, false);
  };
  for (const file of files) await visit(file, true);
  for (const tree of trees) await visit(tree, false);
  return found.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** `{ "<relative path>": sha256 }` in path order. */
export async function measureMxcReleasePayload(resources, arch, fs = hostFs()) {
  const manifest = {};
  for (const [relative] of await listPayload(resources, arch, fs)) manifest[relative] = await sha256Of(fs, path.join(resources, ...relative.split("/")));
  return manifest;
}

const MAX_ASAR_HEADER_BYTES = 64 << 20;

async function readExactly(handle, length) {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, null);
    if (bytesRead === 0) throw new Error("Truncated archive header");
    filled += bytesRead;
  }
  return buffer;
}

/** sha256 of the archive's header JSON, the value an archive integrity check is computed over. The header names every
 * archived file with its offset, size and per-file integrity hash. */
async function asarHeaderSha256(fs, file) {
  const handle = await fs.open(file, "r");
  try {
    const prefix = await readExactly(handle, 8);
    const headerSize = prefix.readUInt32LE(4);
    if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > MAX_ASAR_HEADER_BYTES) throw new Error("Not an archive header");
    const header = await readExactly(handle, headerSize);
    const length = header.readUInt32LE(4);
    if (header.readUInt32LE(0) + 4 !== headerSize || 8 + length > headerSize) throw new Error("Not an archive header");
    return createHash("sha256").update(header.subarray(8, 8 + length)).digest("hex");
  } finally { await handle.close(); }
}

/** The boot-time identity of the payload: each file's size and the `app.asar` header digest. It reads no payload bytes
 * beyond that header; full hashing stays with the post-package and installer checks. */
export async function measureMxcReleasePayloadIdentity(resources, arch, fs = hostFs()) {
  const sizes = Object.fromEntries(await listPayload(resources, arch, fs));
  return { asarHeaderSha256: await asarHeaderSha256(fs, path.join(resources, "app.asar")), sizes };
}

/** Exact equality: the same header digest and the same paths, each with the same size. */
export function sameMxcReleasePayloadIdentity(left, right) {
  const keys = Object.keys(left.sizes);
  return left.asarHeaderSha256 === right.asarHeaderSha256 && keys.length === Object.keys(right.sizes).length
    && keys.every((key) => Object.hasOwn(right.sizes, key) && right.sizes[key] === left.sizes[key]);
}

/** Exact equality: the same paths, each with the same digest. */
/** The digest that keys a record artifact to one payload: sha256 over the manifest entries in path order. */
export function mxcReleasePayloadSha256(payload) {
  const entries = Object.entries(payload).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function sameMxcReleasePayload(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && right[key] === left[key]);
}
