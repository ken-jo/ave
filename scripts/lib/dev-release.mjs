import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { put } from "./r2-objects.mjs";

export const DEV_PREFIX = "dev/";
const LATEST_KEY = `${DEV_PREFIX}latest`;
const RETAIN_BUILDS = 7;
const TAG = "[dev-release]";
const SHA = /^[0-9a-f]{40}$/u;
const DATE = /^[0-9]{8}$/u;
const CORE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const DEV_VERSION = /^(\d+\.\d+\.\d+)-dev\.([0-9]{8})\.g([0-9a-f]{10})$/u;

export function devBuild({ version, date, sha, run }) {
  if (!CORE.test(version) || !DATE.test(date) || !SHA.test(sha) || !Number.isSafeInteger(run) || run < 1) {
    throw new Error(`${TAG} expected a stable base version, UTC date, full source SHA and run number`);
  }
  const shortSha = sha.slice(0, 10);
  return { sha, version: `${version}-dev.${date}.g${shortSha}`, prefix: `${DEV_PREFIX}${date}-${shortSha}/`, run };
}

export function devVersionCore(version) {
  const core = DEV_VERSION.exec(version)?.[1];
  if (!core || !CORE.test(core)) throw new Error(`${TAG} invalid dev version`);
  return core;
}

function withPointerFile(use) {
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "ave-dev-release-"));
  try {
    return use(join(directory, "latest.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function readDevLatest(aws, bucket) {
  return withPointerFile((file) => {
    const result = aws(["get-object", "--bucket", bucket, "--key", LATEST_KEY, file]);
    if (result.status !== 0 && /\((?:NoSuchKey|404)\)/u.test(result.stderr)) return undefined;
    if (result.status !== 0) throw new Error(`${TAG} could not read the dev pointer`);
    const pointer = JSON.parse(readFileSync(file, "utf8"));
    const [, core, date] = DEV_VERSION.exec(pointer.version) ?? [];
    const expected = devBuild({ version: core, date, sha: pointer.sha, run: pointer.run });
    if (pointer.version !== expected.version || pointer.prefix !== expected.prefix) {
      throw new Error(`${TAG} invalid dev pointer`);
    }
    return expected;
  });
}

export function shouldPublishDevBuild(build, latest) {
  if (latest?.prefix === build.prefix && latest.sha !== build.sha) {
    throw new Error(`${TAG} different source SHAs resolved to the same dev build prefix`);
  }
  return latest === undefined || (build.sha !== latest.sha && build.run > latest.run);
}

export function writeDevLatest(aws, bucket, build) {
  withPointerFile((file) => {
    writeFileSync(file, `${JSON.stringify(build)}\n`);
    put(aws, bucket, { key: LATEST_KEY, contentType: "application/json", cacheControl: "no-store" }, file, TAG);
  });
}

// Only direct children of a build directory belong to retention. The pointer,
// sibling channels, and keys containing path traversal never match.
export function devRetentionKeys(objects, latestPrefix) {
  const builds = new Map();
  for (const { Key: key, LastModified: lastModified } of objects) {
    const prefix = /^(dev\/[0-9]{8}-[0-9a-f]{10}\/)[A-Za-z0-9][A-Za-z0-9._-]*$/u.exec(key)?.[1];
    if (!prefix || prefix === latestPrefix) continue;
    const build = builds.get(prefix) ?? { keys: [], modified: "" };
    build.keys.push(key);
    if (lastModified > build.modified) build.modified = lastModified;
    builds.set(prefix, build);
  }
  return [...builds.entries()]
    .sort(([prefixA, a], [prefixB, b]) => b.modified.localeCompare(a.modified) || prefixB.localeCompare(prefixA))
    .slice(RETAIN_BUILDS - 1)
    .flatMap(([, build]) => build.keys);
}

export function pruneDevBuilds(aws, bucket, latest) {
  if (!latest) return;
  // AWS CLI paginates the listing. Each deletion names an exact, validated key.
  const listed = aws(["list-objects-v2", "--bucket", bucket, "--prefix", DEV_PREFIX]);
  if (listed.status !== 0) throw new Error(`${TAG} could not list dev builds`);
  const keys = devRetentionKeys(JSON.parse(listed.stdout).Contents ?? [], latest.prefix);
  for (const key of keys) {
    const deleted = aws(["delete-object", "--bucket", bucket, "--key", key]);
    if (deleted.status !== 0) throw new Error(`${TAG} could not delete ${key}`);
  }
  console.log(`${TAG} pruned ${keys.length} dev objects`);
}
