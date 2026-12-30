// Measure the files used by the packaged holder diagnostics.
import { createHash } from "node:crypto";
import { promises as nodeFs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ARCHES = ["x64", "arm64"];
// The packager's per-arch macro, spelled out so it is not read as a template literal.
const ARCH = "$" + "{arch}";
/** Written by the after-pack step beside the launcher; binds the supervisor executable and its DLLs. */
const SUPERVISOR_RUNTIME_PINS = "supervisor-runtime-pins.json";
const SDK_TREES = ["@microsoft/mxc-sdk", "koffi", `@koromix/koffi-win32-${ARCH}`];
const NATIVE_FILES = [
  `mxc/${ARCH}/wxc-exec.exe`,
  `windows-job/${ARCH}/ave-job.exe`,
  `windows-path-kind/${ARCH}/ave-path-kind.exe`,
  `windows-path-kind/${ARCH}/ave-owner-claim.exe`,
  `windows-path-kind/${ARCH}/ave_path_facts.dll`,
];

function assertArch(arch) {
  if (!ARCHES.includes(arch)) throw new Error(`Unsupported release payload architecture: ${arch}`);
}

/** Single files and whole trees, relative to the resources folder with `/` separators. */
export function mxcPackagedPayloadRoots(arch) {
  assertArch(arch);
  return {
    files: ["app.asar", ...NATIVE_FILES.map((file) => file.replace(ARCH, arch)), `mxc/${arch}/${SUPERVISOR_RUNTIME_PINS}`],
    trees: SDK_TREES.map((tree) => `app.asar.unpacked/node_modules/${tree.replace(ARCH, arch)}`),
  };
}

/** The same roots, read from the package configuration: every per-architecture Windows resource and the unpacked SDK and addon trees. */
export function deriveMxcPackagedPayloadRoots(build, arch) {
  assertArch(arch);
  const launcher = build.win.extraResources.filter((entry) => entry.to.includes(ARCH))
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
  const { files, trees } = mxcPackagedPayloadRoots(arch);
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
export async function measureMxcPackagedPayload(resources, arch) {
  const fs = hostFs();
  const manifest = {};
  for (const [relative] of await listPayload(resources, arch, fs)) manifest[relative] = await sha256Of(fs, path.join(resources, ...relative.split("/")));
  return manifest;
}

/** Exact equality of the observed paths and digests. */
export function sameMxcPackagedPayload(left, right) {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && right[key] === left[key]);
}
