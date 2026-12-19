#!/usr/bin/env node
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import dns from "node:dns";
import { accessSync, constants, createReadStream, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import Module, { register, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { delimiter, join, resolve } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { repositoryIdentity } from "./lib/repository-identity.mjs";
import { requireStableReleaseVersion } from "./release-profile.mjs";

// Git for Windows maps "/dev/null" to NUL itself and rejects os.devNull as a config path.
const GIT_NULL_CONFIG = "/dev/null";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCHEMA_PATH = "schemas/plugin-host-protocol/5/protocol.schema.json";
const WORKFLOW_PATH = ".github/workflows/build-installers.yml";
const DRAFT_BODY_PATH = ".github/release-bodies/public-unsigned.md";
const BASE_PATHS = Object.freeze(["package.json", WORKFLOW_PATH, SCHEMA_PATH, DRAFT_BODY_PATH]);
const SKIPPED = "SKIPPED(dry-run)";
// The planner can read local Git objects even after general process execution is blocked.
const readLocalGit = childProcess.execFileSync.bind(childProcess);

function resolveGit(path) {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = resolve(dir, name);
    if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    return realpathSync(candidate);
  }
  fail("Cannot find an executable Git on PATH for offline release reads");
}

function openReleaseBase() {
  const env = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot,
    GIT_TRACE2: "0",
    GIT_TRACE2_EVENT: "0",
    GIT_TRACE2_PERF: "0",
    GIT_TRACE: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = resolveGit(env.PATH);
  const version = readLocalGit(git, ["--version"], { encoding: "utf8", env }).trim();
  // Git 2.45 introduced the documented no-lazy-fetch control.
  const match = /^git version (\d+)\.(\d+)\.\d+(?:\.windows\.\d+)?(?: \([^\r\n]+\))?$/u.exec(version);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  if (!match || major < 2 || (major === 2 && minor < 45)) {
    fail(`Offline release reads require Git 2.45 or newer with GIT_NO_LAZY_FETCH support (found ${JSON.stringify(version)})`);
  }
  const read = (args) => readLocalGit(git, ["--no-replace-objects", "--no-lazy-fetch", "-C", ROOT, ...args], {
    encoding: "utf8", env,
  });
  const baseSha = read(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  if (!/^[0-9a-f]{40}$/u.test(baseSha)) fail("Invalid release base commit SHA");

  return {
    baseSha,
    readBase(path) {
      if (!BASE_PATHS.includes(path)) fail(`Unsupported release base path ${JSON.stringify(path)}`);
      return read(["cat-file", "blob", `${baseSha}:${path}`]);
    },
  };
}

function blocked(effect) {
  throw new Error(`[rehearse-release-cut] offline tripwire blocked ${effect}`);
}

function rejectSdk(specifier) {
  if (/^(?:aws-sdk|@aws-sdk\/[^/]+)(?:\/|$)/u.test(specifier)) {
    throw new Error("[rehearse-release-cut] offline tripwire blocked AWS SDK import");
  }
}

export function installOfflineTripwires() {
  globalThis.fetch = () => blocked("fetch");
  for (const [name, client] of [["http", http], ["https", https]]) {
    client.request = () => blocked(`${name}.request`);
    client.get = () => blocked(`${name}.get`);
  }
  http2.connect = () => blocked("http2.connect");
  net.Socket.prototype.connect = () => blocked("socket.connect");
  tls.connect = () => blocked("tls.connect");
  for (const client of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const method of Object.keys(client).filter((name) => /^(?:lookup|resolve|reverse)/u.test(name))) {
      if (typeof client[method] === "function") client[method] = () => blocked(`dns.${method}`);
    }
  }
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    childProcess[method] = () => blocked(`child_process.${method}`);
  }
  syncBuiltinESMExports();
  const load = Module._load;
  Module._load = function (specifier, ...args) {
    rejectSdk(specifier);
    return load.call(this, specifier, ...args);
  };
  if (Module.registerHooks) {
    Module.registerHooks({
      resolve(specifier, context, next) {
        rejectSdk(specifier);
        return next(specifier, context);
      },
    });
    return;
  }
  const hook = `export function resolve(specifier, context, next) {
    (${rejectSdk.toString()})(specifier);
    return next(specifier, context);
  }`;
  register(`data:text/javascript,${encodeURIComponent(hook)}`);
}

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = argv.slice(index, index + 2);
    if (!["--version", "--profile", "--dir", "--receipt", "--collisions"].includes(flag) ||
        !value || value.startsWith("--") || Object.hasOwn(options, flag)) {
      fail(`Invalid or duplicate option ${JSON.stringify(flag)}`);
    }
    options[flag] = value;
  }
  if (!options["--version"] || !options["--profile"]) {
    fail("Expected --version X.Y.Z --profile public/unsigned [--dir staging] [--receipt file] [--collisions file]");
  }
  return options;
}

function parseVersion(version) {
  return requireStableReleaseVersion(version, "release version").split(".").map(BigInt);
}

function versionPatch(path, original, replacements) {
  const lines = original.trimEnd().split("\n");
  const changes = new Map();
  for (const [before, after] of replacements) {
    const index = lines.indexOf(before);
    if (index === -1 || lines.lastIndexOf(before) !== index) fail(`Cannot locate version field in ${path}`);
    changes.set(index, after);
  }
  const start = Math.max(0, Math.min(...changes.keys()) - 2);
  const end = Math.min(lines.length, Math.max(...changes.keys()) + 3);
  const range = `${start + 1},${end - start}`;
  const hunk = lines.slice(start, end).flatMap((line, offset) => {
    const changed = changes.get(start + offset);
    return changed === undefined ? [` ${line}`] : [`-${line}`, `+${changed}`];
  });
  return [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -${range} +${range} @@`, ...hunk, "",
  ].join("\n");
}

function planVersionBump(baseSha, packageText, current, candidate, schemaText) {
  const base = parseVersion(current);
  const difference = parseVersion(candidate).map((part, index) => part - base[index]).find((part) => part !== 0n);
  if (difference === undefined || difference < 0n) {
    fail(`Candidate version ${candidate} must be greater than ${current}`);
  }
  const { $id: id, description } = JSON.parse(schemaText);
  const suffix = `/v${current}/protocol.schema.json`;
  const generatedVersion = ` from Ave ${current};`;
  if (typeof id !== "string" || !id.endsWith(suffix) ||
      typeof description !== "string" || description.split(generatedVersion).length !== 2) {
    fail("Protocol schema does not match the current package version");
  }
  const candidateId = `${id.slice(0, -suffix.length)}/v${candidate}/protocol.schema.json`;
  const candidateDescription = description.replace(generatedVersion, ` from Ave ${candidate};`);
  const field = (name, value) => `  "${name}": ${JSON.stringify(value)},`;
  const patch = versionPatch("package.json", packageText, [[field("version", current), field("version", candidate)]]) +
    versionPatch(SCHEMA_PATH, schemaText, [
      [field("$id", id), field("$id", candidateId)],
      [field("description", description), field("description", candidateDescription)],
    ]);
  return {
    patch,
    receipt: { baseSha, current, candidate, patchSha256: createHash("sha256").update(patch).digest("hex") },
  };
}

function verifyReceipt(expected, input) {
  if (!input || Object.keys(input).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => input[key] !== value)) {
    fail("Version patch receipt mismatch");
  }
}

function collisionStatus(repository, tag, observations) {
  const requests = [
    { observation: "tagRef", method: "GET", path: `/repos/${repository}/git/ref/tags/${tag}` },
    { observation: "releaseByTag", method: "GET", path: `/repos/${repository}/releases/tags/${tag}` },
  ];
  if (observations === undefined) {
    return { tag, requests, status: "unchecked", draftVisibility: "inconclusive", reason: "Offline; no remote observations supplied" };
  }
  if (observations?.tag !== tag || observations.repository !== repository) {
    fail(`Collision observations must identify ${tag} in ${repository}`);
  }
  for (const { observation: kind } of requests) {
    const status = observations[kind];
    if (status === 200) fail(`Release collision for ${tag} (${kind})`);
    if (status !== 404) fail(`Collision observation for ${tag} (${kind}) is inconclusive: ${JSON.stringify(status)}`);
  }
  return {
    tag, requests, status: "inconclusive", tagRef: observations.tagRef, releaseByTag: observations.releaseByTag,
    draftVisibility: "inconclusive",
    reason: "Both exact lookups returned 404. The read-only lookup can omit an untagged draft.",
  };
}

function readChecksums(text, files) {
  const hashes = new Map();
  for (const line of text.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n")) {
    const match = /^([a-fA-F0-9]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/u.exec(line);
    if (!match || !files.includes(match[2]) || hashes.has(match[2])) fail(`Invalid checksum manifest entry: ${JSON.stringify(line)}`);
    hashes.set(match[2], match[1].toLowerCase());
  }
  for (const name of files) {
    if (!hashes.has(name)) fail(`Checksum manifest is missing ${name}`);
  }
  return hashes;
}

async function hashAsset(path) {
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  let size = 0;
  for await (const bytes of createReadStream(path)) {
    sha256.update(bytes);
    sha512.update(bytes);
    size += bytes.length;
  }
  return { size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64") };
}

function verifyFeed(name, feed, rule, version, digests) {
  if (feed?.version !== version || feed.path !== rule.primary || !Array.isArray(feed.files)) {
    fail(`Invalid update metadata in ${name} for ${version}`);
  }
  const seen = new Set();
  for (const entry of feed.files) {
    const url = entry?.url;
    const digest = digests.get(url);
    if (!rule.updates.includes(url) || seen.has(url)) fail(`Unexpected or duplicate update reference in ${name}: ${JSON.stringify(url)}`);
    if (entry.sha512 !== digest.sha512 || (entry.size !== undefined && entry.size !== digest.size)) {
      fail(`Update checksum or size mismatch in ${name} for ${url}`);
    }
    seen.add(url);
  }
  if (seen.size !== rule.updates.length) fail(`Missing update references in ${name}`);
  if (feed.sha512 !== digests.get(rule.primary).sha512) {
    fail(`Compatibility update checksum mismatch in ${name}`);
  }
}

function verifyMacFeedFloor(feed, expectedFloor) {
  if (!feed || typeof feed !== "object" || Array.isArray(feed)) fail("latest-mac.yml must be a YAML mapping");
  const floors = Object.keys(feed).filter((key) => key.replace(/[\s_-]/gu, "").toLowerCase() === "minimumsystemversion");
  if (floors.length !== 1 || floors[0] !== "minimumSystemVersion") {
    fail("latest-mac.yml must contain one minimumSystemVersion field");
  }
  if (feed.minimumSystemVersion !== expectedFloor) {
    fail(`latest-mac.yml minimumSystemVersion must equal ${expectedFloor}`);
  }
}

async function verifyStaging(dir, inventory, version, parseYaml) {
  if (!lstatSync(dir).isDirectory()) fail("Staging must be a real directory");
  const entries = readdirSync(dir, { withFileTypes: true });
  const names = new Set(entries.filter((entry) => entry.isFile()).map(({ name }) => name));
  const expected = new Set([...inventory.files, inventory.checksums]);
  const missing = [...expected].filter((name) => !names.has(name));
  const unexpected = entries.filter((entry) => !entry.isFile() || !expected.has(entry.name)).map(({ name }) => name);
  if (missing.length || unexpected.length) {
    fail(`Staging inventory mismatch (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"})`);
  }

  const checksums = readChecksums(readFileSync(join(dir, inventory.checksums), "utf8"), inventory.files);
  const digests = new Map();
  const feeds = new Map();
  for (const name of inventory.files) {
    const path = join(dir, name);
    // The exact feed bytes validated here are also passed to the upload planner.
    let digest;
    if (Object.hasOwn(inventory.feeds, name)) {
      const bytes = readFileSync(path);
      feeds.set(name, bytes.toString("utf8"));
      digest = { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    } else {
      digest = await hashAsset(path);
    }
    if (digest.size === 0 || digest.sha256 !== checksums.get(name)) fail(`Empty asset or SHA-256 checksum mismatch for ${name}`);
    digests.set(name, digest);
  }
  for (const [name, text] of feeds) {
    verifyFeed(name, parseYaml(text), inventory.feeds[name], version, digests);
  }
  return {
    readFeed: (name) => feeds.get(name),
    assets: inventory.files.map((name) => {
      const { size, sha256 } = digests.get(name);
      return { name, size, sha256 };
    }),
  };
}

function externalWrites(inventory) {
  const skip = (effect, guard) => ({ effect, status: SKIPPED, guard });
  return [
    skip("Push version branch, open and merge version PR", "Patch printed to stdout; Git access limited to local object reads"),
    skip(`Create and push annotated tag ${inventory.tag}`, "Virtual tag string only; child processes blocked"),
    skip("Upload matrix artifacts, write run status or summaries, save shared caches", "No workflow or build execution"),
    skip("Builder publication, signing and notarization", "No builder or signer invoked; planned build flags are --publish never --skip-code-sign"),
    skip("Create or modify release draft and attach the listed assets", "Local draft request only; real publisher requires a protected tag push and successful profile and build jobs"),
    skip("Publish draft or change latest release status", "Manual promotion requires the real draft and operator action"),
    ...inventory.r2.operations.map((operation) => ({
      ...skip(`R2 ${operation.action} ${operation.key}`, "Uses pure upload planner only; no credential lookup, object-store client or live uploader"),
      ...operation,
    })),
    skip("Rewrite staged macOS updater feed", "Transformed bytes are included in the plan; the staging directory is read-only"),
    skip("Advance dev pointer or prune dev objects", "Stable profile has no dev plan or maintenance entrypoint"),
    skip("Probe or roll back the release channel", "Independent operations have no rehearsal entrypoint"),
  ];
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const [{ releaseInventory }, { parse }] = await Promise.all([import("./lib/release-inventory.mjs"), import("yaml")]);
  const { baseSha, readBase } = openReleaseBase();
  const packageText = readBase("package.json");
  const packageJson = JSON.parse(packageText);
  const version = options["--version"];
  const profile = options["--profile"];
  const workflow = parse(readBase(WORKFLOW_PATH));
  const input = { packageJson, workflow, version, profile };
  const { macFeed: plannedMacFeed, ...inventory } = releaseInventory(input);
  const bump = planVersionBump(baseSha, packageText, packageJson.version, version, readBase(SCHEMA_PATH));
  const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
  if (options["--receipt"]) verifyReceipt(bump.receipt, readJson(options["--receipt"]));
  const repository = repositoryIdentity(packageJson).slug;
  const collisions = collisionStatus(repository, inventory.tag, options["--collisions"] ? readJson(options["--collisions"]) : undefined);
  const parseFeed = (text) => parse(text, { uniqueKeys: true });
  const staged = options["--dir"] ? await verifyStaging(options["--dir"], inventory, version, parseFeed) : undefined;
  const release = staged ? releaseInventory({ ...input, readFeed: staged.readFeed }) : inventory;
  if (staged) {
    // The unstaged plan uses the publisher's floor mapping with synthetic feed bytes.
    verifyMacFeedFloor(parseFeed(release.macFeed), parseFeed(plannedMacFeed).minimumSystemVersion);
  }
  const draft = {
    repository,
    tag: release.tag,
    draft: true,
    target: { baseSha, patchSha256: bump.receipt.patchSha256 },
    body: readBase(DRAFT_BODY_PATH),
    assets: staged?.assets ?? release.files.map((name) => ({ name })),
  };
  console.log(JSON.stringify({
    profile, bump, tag: release.tag, collisions, inventory: release, draft,
    externalWrites: externalWrites(release),
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    installOfflineTripwires();
    await main();
  } catch (error) {
    console.error(`[rehearse-release-cut] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
