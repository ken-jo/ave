import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { MAC_FEED_FILE } from "./lib/release-channel.mjs";
import { releaseInventory } from "./lib/release-inventory.mjs";
import { repositoryIdentity } from "./lib/repository-identity.mjs";
import { appendFailure, failureDetails } from "./published-release-summary.mjs";
import { requireStableReleaseVersion, resolveReleaseProfile } from "./release-profile.mjs";

const REPOSITORY = "ken-jo/ave";
const API = `https://api.github.com/repos/${REPOSITORY}/`;
const BUILD_WORKFLOW = ".github/workflows/build-installers.yml";
const PUBLISHER_JOBS = [
  "Verify the installer source and release profile",
  "Publish GitHub Release assets (atomic)",
  "Publish installers to R2",
  "Verify installer workflow results",
];
const SHA = /^[0-9a-f]{40}$/u;
const BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ASSET_LIMIT = 1024 ** 3;
const METADATA_LIMIT = 4 * 1024 ** 2;
const EVIDENCE = "published-evidence";
const MANIFEST = `${EVIDENCE}/manifest.json`;

const save = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const validId = (id) => Number.isSafeInteger(id) && id > 0;

function tagVersion(tag) {
  assert.equal(typeof tag, "string");
  assert.ok(tag.startsWith("v"), "Expected a stable vX.Y.Z tag");
  return requireStableReleaseVersion(tag.slice(1), "release tag");
}

export function compareVersions(a, b) {
  const right = b.split(".").map(BigInt);
  const delta = a.split(".").map((part, index) => BigInt(part) - right[index]).find((part) => part !== 0n);
  return delta === undefined ? 0 : delta > 0n ? 1 : -1;
}

export function requestIdentity(env, event, input) {
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY);
  assert.equal(event.repository?.full_name, REPOSITORY);
  assert.match(env.GITHUB_SHA ?? "", SHA);
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    assert.equal(env.GITHUB_REF, "refs/heads/main", "Replay must run from main");
    return { tag: input, version: tagVersion(input) };
  }
  assert.equal(env.GITHUB_EVENT_NAME, "release");
  assert.equal(event.action, "published");
  const release = requirePublished(event.release, event.release?.tag_name);
  assert.equal(env.GITHUB_REF, `refs/tags/${release.tag_name}`);
  return { tag: release.tag_name, version: tagVersion(release.tag_name), id: release.id, sha: env.GITHUB_SHA };
}

function requirePublished(release, tag, id) {
  assert.ok(validId(release?.id) && (id === undefined || id === release.id), "Published release ID mismatch");
  assert.equal(release.tag_name, tag, "Published release tag mismatch");
  assert.equal(release.draft, false, "Release is a draft");
  assert.equal(release.prerelease, false, "Release is a prerelease");
  assert.ok(Number.isFinite(Date.parse(release.published_at)), "Release has no publication time");
  return release;
}

class ReadError extends Error {
  constructor(url, status) {
    super(`GET ${url.origin}${url.pathname} returned ${status}`);
    this.transient = status === 404 || status === 429 || status >= 500;
  }
}

function publicAssetURL(tag, name) {
  tagVersion(tag);
  assert.match(name, BASENAME);
  return `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`;
}

export function releaseReader({ token, feedUrl, transport = fetch } = {}) {
  const feed = feedUrl && new URL(feedUrl);
  if (feed) assert.equal(feed.protocol, "https:");
  async function get(href, kind, timeout) {
    let url = new URL(href);
    const headers = { "Cache-Control": "no-cache" };
    assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.hash, "Invalid HTTPS read URL");
    if (kind === "api") {
      assert.ok(url.href.startsWith(API), "Invalid GitHub API URL");
      headers.Accept = "application/vnd.github+json";
      headers["X-GitHub-Api-Version"] = "2022-11-28";
      if (token) headers.Authorization = `Bearer ${token}`;
    } else if (kind === "r2") {
      assert.equal(url.origin, feed?.origin, "Unexpected download origin");
      assert.ok(url.pathname.startsWith(`${feed.pathname}/`) || url.pathname.startsWith("/latest/"), "Unexpected download prefix");
      assert.match(url.pathname.split("/").pop(), BASENAME);
      assert.equal(url.search, "");
    } else {
      const stem = `https://github.com/${REPOSITORY}/releases/download/`;
      assert.ok(url.href.startsWith(stem), "Invalid release asset URL");
      const [tag, name] = url.href.slice(stem.length).split("/");
      assert.equal(url.href, publicAssetURL(tag, name));
    }
    const signal = AbortSignal.timeout(timeout);
    let response = await transport(url, { method: "GET", headers, redirect: "manual", signal });
    if (kind === "asset" && [301, 302, 303, 307, 308].includes(response.status)) {
      const redirect = new URL(response.headers.get("location") ?? "", url);
      assert.equal(redirect.origin, "https://release-assets.githubusercontent.com", "Unexpected release redirect");
      assert.ok(!redirect.username && !redirect.password && !redirect.hash, "Invalid release redirect URL");
      await response.body?.cancel();
      url = redirect;
      response = await transport(url, { method: "GET", redirect: "error", signal });
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new ReadError(url, response.status);
    }
    return response;
  }

  return Object.freeze({
    async api(path, timeout = 20_000) {
      const response = await get(new URL(path, API), "api", timeout);
      const { bytes } = await readBytes(response, METADATA_LIMIT);
      return JSON.parse(bytes.toString("utf8"));
    },
    asset: (url) => get(url, "asset", 180_000),
    r2: (url, timeout = 180_000) => get(url, "r2", timeout),
  });
}

export async function readBytes(response, limit, { path, keepBytes = true } = {}) {
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  const chunks = [];
  let size = 0;
  const length = response.headers.get("content-length");
  if (length !== null && !(Number(length) <= limit)) {
    await response.body?.cancel();
    throw new Error(`Content-Length exceeds ${limit}`);
  }
  assert.ok(response.body, "Missing response body");
  const bounded = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > limit) return callback(new Error(`Response exceeds ${limit} bytes`));
      sha256.update(chunk);
      sha512.update(chunk);
      if (keepBytes) chunks.push(chunk);
      callback(null, path ? chunk : undefined);
    },
  });
  await pipeline(Readable.fromWeb(response.body), bounded, ...(path ? [createWriteStream(path, { flags: "wx" })] : []));
  return { size, sha256: sha256.digest("hex"), sha512: sha512.digest("base64"), bytes: Buffer.concat(chunks) };
}

export async function resolveTag(reader, request) {
  const path = `releases/tags/${request.tag}`;
  const release = requirePublished(await reader.api(path), request.tag, request.id);
  const ref = await reader.api(`git/ref/tags/${request.tag}`);
  assert.equal(ref.ref, `refs/tags/${request.tag}`);
  assert.equal(ref.object?.type, "tag", "Release must have an annotated tag");
  assert.match(ref.object.sha ?? "", SHA);
  const annotated = await reader.api(`git/tags/${ref.object.sha}`);
  assert.equal(annotated.tag, request.tag);
  assert.equal(annotated.sha, ref.object.sha);
  assert.equal(annotated.object?.type, "commit");
  assert.match(annotated.object.sha ?? "", SHA);
  if (request.sha !== undefined) assert.equal(annotated.object.sha, request.sha, "Tag commit differs from release event SHA");
  return { ...request, sha: annotated.object.sha, tagObject: annotated.sha, id: release.id };
}

async function pages(reader, path, list, timeout = () => 20_000) {
  const result = [];
  for (let page = 1; page <= 10; page += 1) {
    const data = await reader.api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, timeout());
    const entries = list ? data[list] : data;
    assert.ok(Array.isArray(entries), "Invalid paginated API response");
    result.push(...entries);
    if (entries.length < 100) return result;
  }
  throw new Error("GitHub API pagination exceeded the verification limit");
}

export async function publisherState(reader, target, timeout) {
  const workflow = await reader.api("actions/workflows/build-installers.yml", timeout());
  assert.equal(workflow.path, BUILD_WORKFLOW);
  assert.ok(validId(workflow.id), "Missing installer workflow ID");
  const runs = await pages(reader, `actions/workflows/${workflow.id}/runs?event=push&branch=${target.tag}&head_sha=${target.sha}`, "workflow_runs", timeout);
  const matches = runs.filter((run) => run.workflow_id === workflow.id && run.path === BUILD_WORKFLOW &&
    run.event === "push" && run.head_branch === target.tag && run.head_sha === target.sha &&
    run.repository?.full_name === REPOSITORY && run.head_repository?.full_name === REPOSITORY);
  if (!matches.length) return { pending: "No exact tag-push installer run" };
  // Resolve the most recent attempt for the original tag-push run. Multiple push
  // runs for the same immutable ref make provenance ambiguous.
  assert.equal(matches.length, 1, "Multiple installer runs for the exact tag/SHA");
  const [run] = matches;
  assert.ok(validId(run.id) && validId(run.run_attempt), "Invalid publisher run identity");
  const jobs = await pages(reader, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs", timeout);
  const results = Object.fromEntries(PUBLISHER_JOBS.map((name) => {
    const matching = jobs.filter((job) => job.name === name);
    assert.ok(matching.length <= 1, `Duplicate publisher check ${name}`);
    const [job] = matching;
    return [name, job?.status === "completed" ? job.conclusion ?? "missing" : job?.status ?? "missing"];
  }));
  const failed = PUBLISHER_JOBS.filter((name) =>
    results[name] !== "success" && (run.status === "completed" ||
      jobs.some((job) => job.name === name && job.status === "completed")));
  const state = { run: run.id, attempt: run.run_attempt, results };
  if (failed.length || (run.status === "completed" && run.conclusion !== "success")) {
    return { ...state, failed: `Publisher checks failed: ${JSON.stringify(results)} (run ${run.conclusion})` };
  }
  return run.status === "completed" ? state : { ...state, pending: `Installer run ${run.id} is ${run.status}` };
}

export async function waitForReadiness(observe, record, { budget = 600_000, pause = delay, now = Date.now } = {}) {
  const deadline = now() + budget;
  let last;
  do {
    try {
      last = await observe(() => Math.max(1, Math.min(deadline - now(), 20_000)));
    } catch (error) {
      if (!error.transient && error.name !== "TimeoutError") throw error;
      last = { ...last, pending: error.message };
    }
    await record(last);
    if (last.failed) throw new Error(last.failed);
    if (!last.pending) return last;
    if (now() < deadline) await pause(Math.min(10_000, deadline - now()));
  } while (now() < deadline);
  throw new Error(`Publication did not become ready within ${budget} ms: ${JSON.stringify(last)}`);
}

function assetIndex(release, tag) {
  assert.ok(Array.isArray(release.assets), "Release assets missing");
  const index = new Map();
  for (const asset of release.assets) {
    assert.match(asset.name ?? "", BASENAME);
    assert.ok(!index.has(asset.name), `Duplicate release asset ${asset.name}`);
    assert.equal(asset.browser_download_url, publicAssetURL(tag, asset.name), `Unexpected URL for ${asset.name}`);
    index.set(asset.name, asset);
  }
  return index;
}

function assetReceipt(asset) {
  assert.ok(asset, "Required release asset is missing");
  assert.ok(validId(asset.size) && asset.size <= ASSET_LIMIT, `Invalid asset size for ${asset.name}`);
  assert.match(asset.digest ?? "", /^sha256:[0-9a-f]{64}$/u, `Missing or invalid GitHub digest for ${asset.name}`);
  return { name: asset.name, size: asset.size, sha256: asset.digest.slice(7) };
}

function checkBytes(actual, expected) {
  assert.equal(actual.size, expected.size, `Size mismatch for ${expected.name}`);
  assert.equal(actual.sha256, expected.sha256, `SHA-256 mismatch for ${expected.name}`);
}

const CDN_ALIAS_CACHE = "public, max-age=14400, must-revalidate";

function checkHeaders(response, operation) {
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  assert.equal(type, operation.contentType, `Content-Type mismatch for ${operation.key}`);
  const directives = (value) => value?.toLowerCase().split(",").map((part) => part.trim()).sort();
  const observed = directives(response.headers.get("cache-control"));
  // Accepted for now, may change later: the CDN's "Browser Cache TTL" of 4 hours replaces `no-cache` on the `latest/` installers.
  // A browser can then reuse an older installer for up to 4 hours after a release. The feeds the app updates from must not be rewritten.
  const rewritten = operation.action === "copy" && isDeepStrictEqual(observed, directives(CDN_ALIAS_CACHE));
  if (!rewritten) assert.deepEqual(observed, directives(operation.cacheControl), `Cache-Control mismatch for ${operation.key}`);
  if (operation.contentDisposition) {
    assert.equal(response.headers.get("content-disposition"), operation.contentDisposition, `Content-Disposition mismatch for ${operation.key}`);
  }
}

function parseFeed(text, name) {
  const feed = parse(text, { maxAliasCount: 0 });
  assert.ok(feed && typeof feed === "object", `Invalid feed ${name}`);
  requireStableReleaseVersion(feed.version, `${name} version`);
  if (Object.hasOwn(feed, "releaseDate")) {
    assert.ok(typeof feed.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(feed.releaseDate) && Number.isFinite(Date.parse(feed.releaseDate)), `Invalid releaseDate in ${name}`);
  }
  return feed;
}

export function validateFeed(text, name, version, { primary, updates }, files) {
  const feed = parseFeed(text, name);
  assert.equal(feed.version, version, `Unexpected version in ${name}`);
  assert.ok(Array.isArray(feed.files) && feed.files.length > 0, `Missing files in ${name}`);
  assert.equal(feed.path, primary, `Unexpected compatibility path in ${name}`);
  assert.equal(feed.sha512, files.get(primary)?.sha512, `Compatibility SHA-512 mismatch in ${name}`);
  const seen = new Set();
  for (const entry of feed.files) {
    assert.match(entry?.url ?? "", BASENAME, `Unsafe reference in ${name}`);
    assert.ok(updates.includes(entry.url) && !seen.has(entry.url), `Unexpected or duplicate reference ${entry.url} in ${name}`);
    const file = files.get(entry.url);
    assert.ok(file, `Unverified reference ${entry.url}`);
    assert.equal(entry.sha512, file.sha512, `SHA-512 mismatch for ${entry.url}`);
    if (Object.hasOwn(entry, "size")) assert.equal(entry.size, file.size, `Feed size mismatch for ${entry.url}`);
    seen.add(entry.url);
  }
  assert.deepEqual([...seen].sort(), [...updates].sort(), `Incomplete file references in ${name}`);
  return feed;
}

async function snapshotFeeds(reader, inventory, timeout) {
  const feeds = {};
  for (const operation of inventory.r2.operations.filter((entry) => !entry.immutable && entry.action === "put")) {
    const response = await reader.r2(new URL(`/${operation.key}`, inventory.r2.feedUrl), timeout());
    checkHeaders(response, operation);
    const { bytes, sha256 } = await readBytes(response, METADATA_LIMIT);
    const text = bytes.toString("utf8");
    feeds[operation.source] = { sha256, version: parseFeed(text, operation.source).version, text };
  }
  return feeds;
}

export function classifyFeeds(feeds, version, phase) {
  const versions = Object.fromEntries(Object.entries(feeds).map(([name, feed]) => [name, feed.version]));
  if (Object.values(versions).some((actual) => compareVersions(actual, version) > 0)) {
    return { failed: `Superseded ${phase} observation for ${version}: ${JSON.stringify(versions)}` };
  }
  if (Object.values(versions).some((actual) => actual !== version)) {
    return { pending: `Stale or mixed ${phase} feeds for ${version}: ${JSON.stringify(versions)}` };
  }
  return {};
}

const PRIOR_INSTALLER_EXTENSIONS = { mac: ".dmg", win: ".exe", linux: ".AppImage" };

export function selectPrior(releases, target, inventoryFor) {
  const candidates = releases.flatMap((release) => {
    if (release.draft !== false || release.prerelease !== false || !Number.isFinite(Date.parse(release.published_at))) return [];
    let version;
    try {
      version = tagVersion(release.tag_name);
    } catch {
      return [];
    }
    return compareVersions(version, target.version) < 0 ? [{ release, version }] : [];
  }).sort((a, b) => compareVersions(b.version, a.version));
  for (const { release, version } of candidates) {
    const inventory = inventoryFor(version);
    const index = assetIndex(release, release.tag_name);
    const names = Object.fromEntries(Object.entries(PRIOR_INSTALLER_EXTENSIONS).map(([os, ext]) => [
      os, inventory.byPlatform[os].installers.find((name) => name.endsWith(ext)),
    ]));
    if (Object.values(names).every((name) => index.has(name))) {
      return { id: release.id, tag: release.tag_name, version, inventory, names, index };
    }
  }
  throw new Error(`No supported prior published client below ${target.tag}; a first release requires owner disposition`);
}

async function checkedRelease(reader, target, timeout = 20_000) {
  return requirePublished(await reader.api(`releases/${target.id}`, timeout), target.tag, target.id);
}

export async function verifySurfaces(reader, target, inventoryFor, { evidence = EVIDENCE, recordPublisher = async () => {} } = {}) {
  const inventory = inventoryFor(target.version);
  const initial = await waitForReadiness(async (timeout) => {
    const publisher = await publisherState(reader, target, timeout);
    if (publisher.run) await recordPublisher(publisher.run);
    if (publisher.pending || publisher.failed) return publisher;
    await checkedRelease(reader, target, timeout());
    const feeds = await snapshotFeeds(reader, inventory, timeout);
    return { ...publisher, feeds, ...classifyFeeds(feeds, target.version, "initial") };
  }, (observation) => save(`${evidence}/readiness.json`, { target, ...observation }));
  const { feeds, ...publisher } = initial;
  await save(`${evidence}/initial-feeds.json`, feeds);

  const release = await checkedRelease(reader, target);
  const assets = assetIndex(release, target.tag);
  assert.deepEqual([...assets.keys()].sort(), [...inventory.files].sort(), "Unexpected published asset inventory");
  const files = new Map();
  const githubFeeds = {};
  for (const name of inventory.files) {
    const expected = assetReceipt(assets.get(name));
    const isFeed = Object.hasOwn(inventory.feeds, name);
    const actual = await readBytes(await reader.asset(publicAssetURL(target.tag, name)), isFeed ? METADATA_LIMIT : expected.size, { keepBytes: isFeed });
    checkBytes(actual, expected);
    const { bytes, ...hashes } = actual;
    files.set(name, { ...expected, ...hashes });
    if (isFeed) githubFeeds[name] = bytes.toString("utf8");
    await save(`${evidence}/github-digests.json`, [...files.values()]);
  }

  const enriched = inventoryFor(target.version, (name) => githubFeeds[name]);
  for (const [name, references] of Object.entries(inventory.feeds)) {
    validateFeed(githubFeeds[name], name, target.version, references, files);
    const expectedText = name === MAC_FEED_FILE ? enriched.macFeed : githubFeeds[name];
    assert.deepEqual(
      validateFeed(feeds[name].text, name, target.version, references, files),
      parseFeed(expectedText, name),
      `R2 feed metadata differs for ${name}`,
    );
  }

  const verified = [];
  for (const operation of inventory.r2.operations.filter((entry) => entry.immutable || entry.action === "copy")) {
    const name = operation.source ?? operation.from.split("/").pop();
    const expected = files.get(name);
    const response = await reader.r2(new URL(`/${operation.key}`, inventory.r2.feedUrl));
    checkHeaders(response, operation);
    checkBytes(await readBytes(response, expected.size, { keepBytes: false }), expected);
    verified.push({ key: operation.key, ...expected });
    await save(`${evidence}/r2-digests.json`, verified);
  }

  await save(`${evidence}/github-feeds.json`, githubFeeds);
  const prior = selectPrior(await pages(reader, "releases"), target, inventoryFor);
  const previous = {};
  for (const [os, name] of Object.entries(prior.names)) {
    const expected = assetReceipt(prior.index.get(name));
    checkBytes(await readBytes(await reader.asset(publicAssetURL(prior.tag, name)), expected.size, { keepBytes: false }), expected);
    const operation = prior.inventory.r2.operations.find((entry) => entry.immutable && entry.source === name);
    assert.ok(operation, `No immutable path for prior installer ${name}`);
    const response = await reader.r2(new URL(`/${operation.key}`, inventory.r2.feedUrl));
    checkHeaders(response, operation);
    checkBytes(await readBytes(response, expected.size, { keepBytes: false }), expected);
    previous[os] = expected;
    await save(`${evidence}/prior-digests.json`, { tag: prior.tag, files: previous });
  }

  return {
    target, publisher, feedUrl: inventory.r2.feedUrl,
    feeds: Object.fromEntries(Object.entries(feeds).map(([name, feed]) => [name, feed.sha256])),
    platforms: Object.fromEntries(Object.entries(inventory.byPlatform).map(([os, entry]) => [os, {
      feed: entry.feed, installers: entry.installers.map((name) => files.get(name)), previous: previous[os],
    }])),
    prior: { tag: prior.tag, id: prior.id, version: prior.version },
  };
}

async function downloadPlatform(manifest, platform) {
  const { installers, previous } = manifest.platforms[platform];
  const reader = releaseReader({ feedUrl: manifest.feedUrl });
  for (const [dir, entries] of [["rehearsal-assets/files", installers], ["published-prior", [previous]]]) {
    await mkdir(dir, { recursive: true });
    for (const expected of entries) {
      assert.match(expected.name, BASENAME);
      const url = new URL(`${manifest.feedUrl}/${expected.name}`);
      const actual = await readBytes(await reader.r2(url), expected.size, { path: join(dir, expected.name), keepBytes: false });
      checkBytes(actual, expected);
    }
  }
}

export function requireUnchangedFeeds(feeds, manifest) {
  const state = classifyFeeds(feeds, manifest.target.version, "final");
  assert.ok(!state.failed && !state.pending, state.failed ?? state.pending);
  for (const [name, sha256] of Object.entries(manifest.feeds)) {
    assert.equal(feeds[name]?.sha256, sha256, `Feed fingerprint changed for ${name}`);
  }
}

function output(values) {
  return writeFile(process.env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), { flag: "a" });
}

// The commit that introduced both halves of the verifiable release contract:
// an architecture on every installer matrix entry, and package.json build
// targets that build-installers.mjs no longer overrides on the command line.
const RELEASE_CONTRACT_COMMIT = "bdb8ff6299";

// Decide from the tag's own source, before any asset read, whether its
// inventory can be derived. The tag stays the only source of architecture
// and targets; a tag without the contract is out of scope, never defaulted.
export function requireReplayableSource(tag, { workflow, buildScript }) {
  const gaps = [];
  if (workflow.jobs.installers.strategy.matrix.include.some((entry) => !Object.hasOwn(entry, "arch"))) {
    gaps.push("installer matrix has no arch");
  }
  if (/\binstallerTargets\b/u.test(buildScript)) gaps.push("targets injected by build-installers.mjs");
  if (gaps.length > 0) {
    throw new Error(`${tag} predates the verifiable release contract (${gaps.join("; ")}); replay supports tags built from ${RELEASE_CONTRACT_COMMIT} or later`);
  }
}

async function inventoryFromTag(target) {
  assert.match(target.sha, SHA);
  const git = (...args) => execFileSync("git", ["-C", resolve("published-source"), ...args], { encoding: "utf8" });
  assert.equal(git("rev-parse", "HEAD").trim(), target.sha);
  const packageJson = JSON.parse(git("show", "HEAD:package.json"));
  assert.equal(repositoryIdentity(packageJson).slug, REPOSITORY);
  const profile = resolveReleaseProfile({ eventName: "push", refName: target.tag, sourceSha: target.sha, packageJson });
  const workflow = parse(git("show", `HEAD:${BUILD_WORKFLOW}`));
  requireReplayableSource(target.tag, { workflow, buildScript: git("show", "HEAD:scripts/build-installers.mjs") });
  return (version, readFeed) => releaseInventory({
    packageJson, workflow, version, readFeed,
    profile: `${profile.distributionChannel}/${profile.signingMode}`,
  });
}

async function main() {
  assert.equal(process.env.GITHUB_REPOSITORY, REPOSITORY);
  const [command, value] = process.argv.slice(2);
  await mkdir(EVIDENCE, { recursive: true });
  if (command === "identify") {
    const request = requestIdentity(process.env, await json(process.env.GITHUB_EVENT_PATH), process.env.PUBLISHED_TAG);
    const target = await resolveTag(releaseReader({ token: process.env.GH_TOKEN }), request);
    await save(`${EVIDENCE}/target.json`, target);
    await output({ tag: target.tag, version: target.version, id: target.id, sha: target.sha });
    return;
  }
  if (command === "download") {
    const manifest = await json(MANIFEST);
    await downloadPlatform(manifest, value);
    await output({ prior: manifest.prior.version, installer: manifest.platforms[value].installers.find((entry) => entry.name.endsWith(".exe"))?.name ?? "" });
    return;
  }
  if (!["verify", "final"].includes(command)) throw new Error("Expected identify, verify, download or final");
  const target = await json(`${EVIDENCE}/target.json`);
  const inventoryFor = await inventoryFromTag(target);
  const inventory = inventoryFor(target.version);
  const reader = releaseReader({ token: process.env.GH_TOKEN, feedUrl: inventory.r2.feedUrl });
  if (command === "verify") {
    const manifest = await verifySurfaces(reader, target, inventoryFor, { recordPublisher: (publisher) => output({ publisher }) });
    await save(MANIFEST, manifest);
    await output({ publisher: manifest.publisher.run, prior: manifest.prior.version });
    return;
  }
  const manifest = await json(MANIFEST);
  assert.deepEqual(manifest.target, target);
  assert.deepEqual(await resolveTag(reader, target), target, "Published tag changed during verification");
  await checkedRelease(reader, target);
  const feeds = await snapshotFeeds(reader, inventory, () => 20_000);
  await save(`${EVIDENCE}/final-feeds.json`, feeds);
  requireUnchangedFeeds(feeds, manifest);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(async (error) => {
    const details = failureDetails(error);
    console.error(details);
    await writeFile(`${EVIDENCE}/${process.argv[2]}-error.txt`, `${details}\n`);
    await appendFailure("Published release verification", details);
    process.exitCode = 1;
  });
}
