import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";
import { releaseInventory } from "../../scripts/lib/release-inventory.mjs";
import { isOfficialFeedRead, requireUpdaterOffer, updaterObservation } from "../../scripts/lib/published-updater-observation.mjs";
import {
  classifyFeeds, publisherState, readBytes, releaseReader, requestIdentity, requireUnchangedFeeds,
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

test("prior updater proof requires the native offer and only permits exact official feed GETs", () => {
  const expected = TARGET.version;
  const feed = new URL(`${FEED.href}/latest.yml`);
  assert.ok(isOfficialFeedRead("GET", new URL(`${feed.href}?noCache=abcdef`), feed));
  for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(isOfficialFeedRead(method, feed, feed), false);
  }
  assert.equal(isOfficialFeedRead("GET", new URL(`${FEED.href}/Ave-0.16.0-setup.exe`), feed), false);
  assert.equal(isOfficialFeedRead("GET", new URL(`${feed.href}?additional=1`), feed), false);
  const observed = (msg) => updaterObservation(JSON.stringify({ msg }), expected);
  assert.doesNotThrow(() => requireUpdaterOffer(observed(`update-available: v${expected}`)));
  assert.throws(() => requireUpdaterOffer(observed("update-available: v0.17.0")), /Expected updater offer/u);
  assert.throws(() => requireUpdaterOffer(observed("update check failed: system-floor")), /system-floor/u);
  assert.throws(() => requireUpdaterOffer(observed("update-downloaded: v0.16.0")), /unexpectedly downloaded/u);
});
