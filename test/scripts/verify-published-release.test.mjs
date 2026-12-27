import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";
import { releaseInventory } from "../../scripts/lib/release-inventory.mjs";
import {
  classifyFeeds, publisherState, readBytes, releaseReader, requestIdentity, requireReplayableSource, requireUnchangedFeeds,
  resolveTag, selectPrior, validateFeed, verifySurfaces, waitForReadiness,
} from "../../scripts/verify-published-release.mjs";

const REPOSITORY = "ken-jo/ave";
const REVISION = "a".repeat(40);
const TAG_OBJECT = "b".repeat(40);
const TARGET = { tag: "v0.16.0", version: "0.16.0", id: 1, sha: REVISION, tagObject: TAG_OBJECT };
const SOURCE = await readFile(new URL("../../.github/workflows/build-installers.yml", import.meta.url), "utf8");
const PACKAGE = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const WORKFLOW = parse(SOURCE);
const INVENTORY = inventoryFor(TARGET.version);
const FEED = new URL(INVENTORY.r2.feedUrl);
const JOBS = ["release-profile", "publish-release", "publish-r2", "installer-gate"].map((key) => WORKFLOW.jobs[key].name);
const JOB_PATH = "/actions/runs/42/attempts/3/jobs";

function inventoryFor(version, readFeed) {
  return releaseInventory({ packageJson: PACKAGE, workflow: WORKFLOW, version, profile: "public/unsigned", readFeed });
}

const checksum = (data, algorithm, encoding) => createHash(algorithm).update(data).digest(encoding);

function fixture() {
  const routes = new Map();
  const calls = [];
  const github = "https://github.com";
  const root = `https://api.github.com/repos/${REPOSITORY}`;
  const api = (path, data, status = 200) => routes.set(root + path, () => Response.json(data, { status }));
  function release(version, id) {
    const tag = `v${version}`;
    const inventory = inventoryFor(version);
    const files = new Map(inventory.files.map((name) => [name, Buffer.from(`payload for ${name}`)]));
    for (const [name, { primary, updates }] of Object.entries(inventory.feeds)) {
      const sha512 = (file) => checksum(files.get(file), "sha512", "base64");
      files.set(name, Buffer.from(stringify({
        version, files: updates.map((url) => ({ url, sha512: sha512(url), size: files.get(url).length })),
        path: primary, sha512: sha512(primary), releaseDate: "2026-01-01T00:00:00.000Z",
      })));
    }
    const staged = inventoryFor(version, (name) => files.get(name).toString("utf8"));
    const assets = [...files].map(([name, bytes]) => {
      const url = `${github}/${REPOSITORY}/releases/download/${tag}/${name}`;
      routes.set(url, () => new Response(bytes));
      return { name, size: bytes.length, digest: `sha256:${checksum(bytes, "sha256", "hex")}`, browser_download_url: url };
    });
    for (const operation of staged.r2.operations) {
      const { key, source, from, contentType, cacheControl, contentDisposition } = operation;
      if (version !== TARGET.version && !operation.immutable) continue;
      const data = source === "latest-mac.yml" ? staged.macFeed : files.get(source ?? from.split("/").pop());
      routes.set(`${FEED.origin}/${key}`, () => new Response(data, { headers: {
        "Content-Type": contentType, "Cache-Control": cacheControl,
        ...(contentDisposition ? { "Content-Disposition": contentDisposition } : {}),
      } }));
    }
    return { id, tag_name: tag, published_at: "2026-01-01T00:00:00.000Z", prerelease: false, draft: false, assets };
  }

  const current = release(TARGET.version, TARGET.id);
  const prior = release("0.15.0", 2);
  api(`/releases/${TARGET.id}`, current);
  api(`/releases/tags/${TARGET.tag}`, current);
  api("/releases?per_page=100&page=1", [current, prior]);
  api(`/git/ref/tags/${TARGET.tag}`, { ref: `refs/tags/${TARGET.tag}`, object: { type: "tag", sha: TAG_OBJECT } });
  api(`/git/tags/${TAG_OBJECT}`, { tag: TARGET.tag, sha: TAG_OBJECT, object: { type: "commit", sha: REVISION } });
  api("/actions/workflows/build-installers.yml", { id: 10, path: ".github/workflows/build-installers.yml" });
  const run = {
    id: 42, workflow_id: 10, run_attempt: 3, path: ".github/workflows/build-installers.yml", event: "push",
    head_branch: TARGET.tag, head_sha: TARGET.sha, status: "completed", conclusion: "success",
    repository: { full_name: REPOSITORY }, head_repository: { full_name: REPOSITORY },
  };
  const runs = `/actions/workflows/10/runs?event=push&branch=${TARGET.tag}&head_sha=${TARGET.sha}&per_page=100&page=1`;
  api(runs, { workflow_runs: [run] });
  api(`${JOB_PATH}?per_page=100&page=1`, {
    jobs: JOBS.map((name) => ({ name, status: "completed", conclusion: "success" })),
  });
  async function transport(url, request) {
    assert.equal(request.method, "GET", "External write methods are unavailable");
    const respond = routes.get(url.href);
    assert.ok(respond, `No fixture GET route for ${url.href}`);
    assert.equal(request.headers?.Authorization, url.origin === "https://api.github.com" ? "Bearer fixture-read" : undefined);
    calls.push(url.href);
    return respond();
  }
  return {
    reader: releaseReader({ token: "fixture-read", feedUrl: FEED.href, transport }),
    routes, transport, current, prior, api, calls, run, runs,
  };
}

async function verify(t, reader) {
  const evidence = await mkdtemp(join(tmpdir(), "published-release-fixture-"));
  t.after(() => rm(evidence, { recursive: true, force: true }));
  return verifySurfaces(reader, TARGET, inventoryFor, { evidence });
}

test("identifies only a published stable tag for the repository and main replay", async () => {
  const { reader, current } = fixture();
  const env = { GITHUB_REPOSITORY: REPOSITORY, GITHUB_EVENT_NAME: "release", GITHUB_REF: "refs/tags/v0.16.0", GITHUB_SHA: REVISION };
  const event = { action: "published", repository: { full_name: REPOSITORY }, release: current };
  assert.deepEqual(await resolveTag(reader, requestIdentity(env, event)), TARGET);
  for (const [patch, pattern] of [[{ draft: true }, /draft/u], [{ prerelease: true }, /prerelease/u], [{ id: 9 }, /ID mismatch/u]]) {
    await assert.rejects(async () => resolveTag(reader, requestIdentity(env, { ...event, release: { ...current, ...patch } })), pattern);
  }
  assert.throws(() => requestIdentity(env, { ...event, repository: { full_name: "someone/fork" } }));
  assert.throws(() => requestIdentity(env, { ...event, action: "created" }));
  assert.throws(() => requestIdentity(env, { ...event, release: { ...current, tag_name: "v0.16.0-rc.1" } }));
  await assert.rejects(resolveTag(reader, { ...TARGET, sha: "c".repeat(40) }), /release event SHA/u);
  const replay = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" };
  assert.deepEqual(await resolveTag(reader, requestIdentity(replay, event, TARGET.tag)), TARGET);
  assert.throws(() => requestIdentity({ ...replay, GITHUB_REF: "refs/heads/topic" }, event, TARGET.tag), /main/u);
  assert.throws(() => requestIdentity(replay, event, "v0.16.0-rc.1"));
});

test("matches exact workflow, repository, tag, commit and effective publisher attempt", async () => {
  const { reader, run, runs, api } = fixture();
  assert.equal((await publisherState(reader, TARGET, () => 100)).run, 42);
  api(runs, { workflow_runs: [
    { ...run, head_sha: "c".repeat(40) }, { ...run, event: "workflow_dispatch" },
    { ...run, head_branch: "main" }, { ...run, head_repository: { full_name: "someone/fork" } },
  ] });
  assert.match((await publisherState(reader, TARGET, () => 100)).pending, /No exact/u);
  api(runs, { workflow_runs: [{ ...run, status: "in_progress", conclusion: null }] });
  assert.match((await publisherState(reader, TARGET, () => 100)).pending, /in_progress/u);
  api(`${JOB_PATH}?per_page=100&page=1`, { jobs: [{ name: JOBS[1], status: "completed", conclusion: "failure" }] });
  assert.match((await publisherState(reader, TARGET, () => 100)).failed, /Publisher checks failed/u);
});

test("bounds lag, transient 404/429/5xx, and stale or mixed feeds to one deadline", async () => {
  const { reader, api } = fixture();
  let now = 0;
  const seen = [];
  const clock = { budget: 20, now: () => now, pause: (ms) => { now += Math.min(ms, 1); } };
  const failures = [404, 429, 503, 200];
  await waitForReadiness(async (timeout) => {
    api("/poll", {}, failures.shift());
    await reader.api("poll", timeout());
    return {};
  }, (observation) => seen.push(observation), clock);
  assert.equal(seen.length, 4);
  assert.match(seen[0].pending, /404/u);
  api("/poll", {}, 403);
  await assert.rejects(waitForReadiness(() => reader.api("poll"), () => {}, clock), /403/u);
  await assert.rejects(waitForReadiness(() => classifyFeeds({
    mac: { version: "0.15.0" }, linux: { version: "0.16.0" },
  }, TARGET.version, "initial"), () => {}, clock), /within 20 ms.*Stale or mixed/u);
  assert.match(classifyFeeds({ mac: { version: "0.17.0" } }, TARGET.version, "initial").failed, /Superseded/u);
});

test("verifies all published asset, immutable and alias streams with a GET-only fixture", async (t) => {
  const { reader, transport, calls } = fixture();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    await assert.rejects(transport(new URL(`${FEED.href}/latest.yml`), { method }), /write methods are unavailable/u);
    assert.equal(reader[method.toLowerCase()], undefined);
  }
  const manifest = await verify(t, reader);
  assert.equal(manifest.prior.tag, "v0.15.0");
  assert.equal(Object.keys(manifest.feeds).length, 3);
  assert.equal(calls.filter((url) => url.includes("/releases/download/v0.16.0/")).length, 13);
  assert.equal(calls.filter((url) => url.startsWith(`${FEED.href}/Ave-0.16.0-`)).length, 10);
  assert.equal(calls.filter((url) => url.startsWith(`${FEED.origin}/latest/`)).length, 7);
  assert.equal(calls.filter((url) => url.startsWith(`${FEED.href}/Ave-0.15.0-`)).length, 3);
});

test("rejects a missing digest, corrupt bytes, invalid URL and alias headers", async (t) => {
  let mock = fixture();
  delete mock.current.assets[0].digest;
  await assert.rejects(verify(t, mock.reader), /Missing or invalid GitHub digest/u);
  mock = fixture();
  const asset = mock.current.assets[0];
  mock.routes.set(asset.browser_download_url, () => new Response("x".repeat(asset.size)));
  await assert.rejects(verify(t, mock.reader), /SHA-256 mismatch/u);
  mock = fixture();
  mock.current.assets[0].browser_download_url = "https://untrusted.invalid/payload";
  await assert.rejects(verify(t, mock.reader), /Unexpected URL/u);
  mock = fixture();
  const alias = INVENTORY.r2.operations.find((operation) => operation.action === "copy");
  mock.routes.set(`${FEED.origin}/${alias.key}`, () => new Response("x", {
    headers: { "Content-Type": alias.contentType, "Cache-Control": alias.cacheControl, "Content-Disposition": "attachment" },
  }));
  await assert.rejects(verify(t, mock.reader), /Content-Disposition mismatch/u);
  await assert.rejects(readBytes(new Response("toolong"), 4), /exceeds 4/u);
});

test("accepts the CDN's four-hour browser cache on the latest installers only", async (t) => {
  const rewrite = (operation, value) => {
    const mock = fixture();
    const path = `${FEED.origin}/${operation.key}`;
    const served = mock.routes.get(path);
    mock.routes.set(path, async (...args) => {
      const response = await served(...args);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", value);
      return new Response(response.body, { headers });
    });
    return verify(t, mock.reader);
  };
  const { operations } = INVENTORY.r2;
  const alias = operations.find((operation) => operation.action === "copy");
  const feed = operations.find((operation) => operation.action === "put" && !operation.immutable);
  await rewrite(alias, "public, max-age=14400, must-revalidate");
  await assert.rejects(rewrite(alias, "public, max-age=31536000, must-revalidate"), /Cache-Control mismatch/u);
  await assert.rejects(rewrite(feed, "public, max-age=14400, must-revalidate"), /Cache-Control mismatch/u);
});

test("follows only public asset redirects and never supplies their transport with the API token", async () => {
  const { reader, routes, current } = fixture();
  const { browser_download_url: asset } = current.assets[0];
  const cdn = "https://release-assets.githubusercontent.com/path?signature=fixture";
  routes.set(asset, () => Response.redirect(cdn));
  routes.set(cdn, () => new Response("ok"));
  assert.equal(await (await reader.asset(asset)).text(), "ok");
  routes.set(asset, () => Response.redirect("https://untrusted.invalid/object"));
  await assert.rejects(reader.asset(asset), /Unexpected release redirect/u);
  await assert.rejects(reader.api("https://untrusted.invalid/object"), /Invalid GitHub API URL/u);
});

test("accepts only the deterministic macOS floor transform across the two surfaces", async (t) => {
  const mock = fixture();
  const feedPath = `${FEED.href}/latest.yml`;
  const response = mock.routes.get(feedPath)();
  const text = await response.text();
  mock.routes.set(feedPath, () => new Response(`${text}minimumSystemVersion: 24.0.0\n`, { headers: response.headers }));
  await assert.rejects(verify(t, mock.reader), /R2 feed metadata differs for latest.yml/u);
  const mac = fixture();
  const path = `${FEED.href}/latest-mac.yml`;
  const macResponse = mac.routes.get(path)();
  const macText = await macResponse.text();
  mac.routes.set(path, () => new Response(macText.replace("24.0.0", "25.0.0"), { headers: macResponse.headers }));
  await assert.rejects(verify(t, mac.reader), /R2 feed metadata differs for latest-mac.yml/u);
});

test("checks compatibility fields and exact per-platform feed entry bijection", () => {
  const name = "latest-linux.yml";
  const references = INVENTORY.feeds[name];
  const files = new Map(references.updates.map((entry) => [entry, { sha512: "fixture-sha", size: 4 }]));
  const feed = {
    version: TARGET.version, path: references.primary, sha512: "fixture-sha",
    files: references.updates.map((url) => ({ url, sha512: "fixture-sha", size: 4 })),
  };
  assert.deepEqual(validateFeed(stringify(feed), name, TARGET.version, references, files), feed);
  for (const patch of [
    { path: "../invalid" }, { sha512: "wrong" }, { releaseDate: "2026" },
    { files: [{ ...feed.files[0], url: "https://untrusted.invalid/installer" }] },
    { files: [{ ...feed.files[0], url: "../installer" }] }, { files: [{ ...feed.files[0], size: 5 }] },
    { files: [feed.files[0], feed.files[0]] }, { files: [feed.files[0]] },
  ]) {
    assert.throws(() => validateFeed(stringify({ ...feed, ...patch }), name, TARGET.version, references, files));
  }
});

test("fails for the absence of a prior client and never accepts a roll-forward or feed race", () => {
  const { current, prior } = fixture();
  assert.throws(() => selectPrior([current, { ...prior, draft: true }], TARGET, inventoryFor), /No supported prior/u);
  assert.equal(selectPrior([{ ...prior, tag_name: "v0.9.0", assets: [] }, prior], TARGET, inventoryFor).version, "0.15.0");
  const manifest = { target: TARGET, feeds: { mac: "original" } };
  assert.doesNotThrow(() => requireUnchangedFeeds({ mac: { version: TARGET.version, sha256: "original" } }, manifest));
  assert.throws(() => requireUnchangedFeeds({ mac: { version: TARGET.version, sha256: "changed" } }, manifest), /fingerprint changed/u);
  assert.throws(() => requireUnchangedFeeds({ mac: { version: "0.17.0", sha256: "changed" } }, manifest), /Superseded/u);
});

// Published asset names, read from the public v0.16.0 and v0.15.0 releases.
const PUBLISHED_V0160 = [
  "Ave-0.16.0-linux-amd64.deb", "Ave-0.16.0-linux-x86_64.AppImage", "Ave-0.16.0-linux-x86_64.rpm",
  "Ave-0.16.0-mac-arm64.dmg", "Ave-0.16.0-mac-arm64.dmg.blockmap", "Ave-0.16.0-mac-arm64.zip",
  "Ave-0.16.0-mac-arm64.zip.blockmap", "Ave-0.16.0-win-x64.zip", "Ave-0.16.0-windows-x64-setup.exe",
  "Ave-0.16.0-windows-x64-setup.exe.blockmap", "latest-linux.yml", "latest-mac.yml", "latest.yml",
];
const PUBLISHED_V0150 = PUBLISHED_V0160.map((name) => name.replace("0.16.0", "0.15.0"));
const BUILD_SCRIPT = await readFile(new URL("../../scripts/build-installers.mjs", import.meta.url), "utf8");
// The v0.16.0 source: no matrix arch, and build-installers.mjs passing its own
// target list to electron-builder instead of package.json build targets.
const V0160_WORKFLOW = structuredClone(WORKFLOW);
for (const entry of V0160_WORKFLOW.jobs.installers.strategy.matrix.include) delete entry.arch;
const V0160_BUILD_SCRIPT = [
  "const INSTALLER_TARGETS = {",
  "  win: { platform: \"win32\", flag: \"--win\", installerTargets: [\"nsis\", \"zip\"] },",
  "};",
  "args.push(...config.installerTargets);",
].join("\n");
const CONTRACT = /^Error: v0\.16\.0 predates the verifiable release contract \(installer matrix has no arch; targets injected by build-installers\.mjs\); replay supports tags built from bdb8ff6299 or later$/u;

test("rejects a tag source that predates the verifiable release contract before any asset read", async () => {
  const verifier = await readFile(new URL("../../scripts/verify-published-release.mjs", import.meta.url), "utf8");
  assert.match(verifier, /requireReplayableSource\(target\.tag, \{ workflow, buildScript: git\("show", "HEAD:scripts\/build-installers\.mjs"\) \}\);\n {2}return \(version, readFeed\) => releaseInventory\(/u);
  assert.throws(() => requireReplayableSource("v0.16.0", { workflow: V0160_WORKFLOW, buildScript: V0160_BUILD_SCRIPT }), CONTRACT);
  assert.throws(
    () => requireReplayableSource("v0.16.0", { workflow: V0160_WORKFLOW, buildScript: BUILD_SCRIPT }),
    /^Error: v0\.16\.0 predates the verifiable release contract \(installer matrix has no arch\);/u,
  );
  const oneMissing = structuredClone(WORKFLOW);
  delete oneMissing.jobs.installers.strategy.matrix.include[1].arch;
  assert.throws(() => requireReplayableSource("v0.16.0", { workflow: oneMissing, buildScript: BUILD_SCRIPT }), /installer matrix has no arch\)/u);
  assert.throws(
    () => requireReplayableSource("v0.16.0", { workflow: WORKFLOW, buildScript: V0160_BUILD_SCRIPT }),
    /^Error: v0\.16\.0 predates the verifiable release contract \(targets injected by build-installers\.mjs\);/u,
  );
});

test("derives a contract-carrying tag's inventory from its own matrix arch and package targets", () => {
  assert.doesNotThrow(() => requireReplayableSource("v0.16.0", { workflow: WORKFLOW, buildScript: BUILD_SCRIPT }));
  // The current contract applied to 0.16.0 reproduces the published asset set exactly.
  assert.deepEqual([...inventoryFor("0.16.0").files].sort(), PUBLISHED_V0160);
  assert.deepEqual(inventoryFor("0.16.0").byPlatform.win.installers, ["Ave-0.16.0-windows-x64-setup.exe", "Ave-0.16.0-win-x64.zip"]);
});

test("selects the published v0.15.0 client by its NSIS, DMG and AppImage names", () => {
  const assets = PUBLISHED_V0150.map((name) => ({
    name, size: 1, browser_download_url: `https://github.com/${REPOSITORY}/releases/download/v0.15.0/${name}`,
  }));
  const release = { id: 7, tag_name: "v0.15.0", draft: false, prerelease: false, published_at: "2026-01-01T00:00:00Z", assets };
  const prior = selectPrior([release], TARGET, inventoryFor);
  assert.deepEqual(prior.names, {
    mac: "Ave-0.15.0-mac-arm64.dmg", win: "Ave-0.15.0-windows-x64-setup.exe", linux: "Ave-0.15.0-linux-x86_64.AppImage",
  });
});
