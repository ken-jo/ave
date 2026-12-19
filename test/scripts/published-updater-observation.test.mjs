import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import test from "node:test";
import { stringify } from "yaml";
import {
  FEED_TUNNEL_BYTE_LIMIT, OFFER_LOG_FORMAT, UPDATER_LOG_MODULE, requireOfficialFeedConfig, requireUpdaterOffer,
  startFeedTunnel, updaterObservation,
} from "../../scripts/lib/published-updater-observation.mjs";

const FEED_URL = "https://downloads.agent-connector.ai/releases";
const EXPECTED = "0.16.0";

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(() => done())));
  return server.address().port;
}

async function echoUpstream(t) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.pipe(socket);
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
  });
  return listen(server, t);
}

async function tunnelFor(t, options) {
  const tunnel = await startFeedTunnel(options);
  t.after(() => tunnel.stop());
  return { tunnel, port: Number(new URL(tunnel.url).port) };
}

/** Sends one CONNECT and resolves with the proxy's status line and the raw socket. */
function connectThrough(proxyPort, target) {
  return new Promise((done, reject) => {
    const socket = connect({ host: "127.0.0.1", port: proxyPort }, () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let buffered = Buffer.alloc(0);
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const rest = buffered.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      done({ status: Number(buffered.toString("latin1").split(" ")[1]), socket });
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

async function roundTrip(socket, payload) {
  const chunks = [];
  let size = 0;
  socket.write(payload);
  for await (const chunk of socket) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= payload.length) break;
  }
  return Buffer.concat(chunks);
}

test("the feed tunnel pipes an allowed CONNECT's bytes unchanged and records it", async (t) => {
  const upstream = await echoUpstream(t);
  let clock = 1_000;
  const { tunnel, port } = await tunnelFor(t, { host: "127.0.0.1", port: upstream, now: () => clock++ });
  const { status, socket } = await connectThrough(port, `127.0.0.1:${upstream}`);
  t.after(() => socket.destroy());
  assert.equal(status, 200);
  // Bytes that are not HTTP prove that nothing parses or rewrites the tunnel.
  const payload = Buffer.from([0x16, 0x03, 0x01, 0x00, 0xff, ...Buffer.from("GET /installer.exe HTTP/1.1\r\n\r\n")]);
  assert.deepEqual(await roundTrip(socket, payload), payload);
  assert.deepEqual(tunnel.evidence.connects.map(({ host, port: p, time }) => ({ host, port: p, time })),
    [{ host: "127.0.0.1", port: upstream, time: 1_000 }]);
  assert.equal(tunnel.evidence.connects[0].bytesFromUpstream, payload.length);
  assert.deepEqual(tunnel.evidence.refused, []);
});

test("the feed tunnel refuses a foreign host, a foreign port, a second host and plain requests", async (t) => {
  const upstream = await echoUpstream(t);
  const other = await echoUpstream(t);
  const { tunnel, port } = await tunnelFor(t, { host: "127.0.0.1", port: upstream });

  const first = await connectThrough(port, `127.0.0.1:${upstream}`);
  t.after(() => first.socket.destroy());
  assert.equal(first.status, 200);
  for (const target of [`localhost:${upstream}`, `127.0.0.1:${other}`, `127.0.0.2:${upstream}`, `127.0.0.1:${upstream}/x`]) {
    const { status, socket } = await connectThrough(port, target);
    socket.destroy();
    assert.equal(status, 403, target);
  }
  for (const method of ["GET", "POST"]) {
    const status = await new Promise((done, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path: `http://127.0.0.1:${upstream}/feed.yml` }, (res) => {
        res.resume();
        done(res.statusCode);
      });
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 405, method);
  }
  assert.equal(tunnel.evidence.connects.length, 1);
  assert.equal(tunnel.evidence.refusedCount, 6);
  assert.ok(tunnel.evidence.refused.every(({ target }) => !target.includes("/")));
  assert.deepEqual(tunnel.evidence.refused.map(({ method, reason }) => `${method}:${reason}`),
    ["CONNECT:target", "CONNECT:target", "CONNECT:target", "CONNECT:target", "GET:method", "POST:method"]);
});

test("the offer log format is the auto-updater's real logger call", () => {
  const source = readFileSync(new URL("../../src/main/auto-updater.ts", import.meta.url), "utf8");
  assert.ok(source.includes(`const log = createLogger(${JSON.stringify(UPDATER_LOG_MODULE)});`));
  assert.ok(source.includes(`log.info(${JSON.stringify(OFFER_LOG_FORMAT)}, info.version);`));
  assert.ok(source.includes("u.autoDownload = false;"));
});

test("the updater observation needs the exact offer after an accepted feed tunnel and no download", () => {
  const row = (msg, time = 2_000, module = UPDATER_LOG_MODULE) => JSON.stringify({ level: 30, time, module, msg });
  const offer = row(OFFER_LOG_FORMAT.replace("%s", EXPECTED));
  const observe = (...rows) => updaterObservation(rows.join("\n"), EXPECTED);
  const tunnel = { connects: [{ host: "downloads.agent-connector.ai", port: 443, time: 1_500, bytesFromUpstream: 9_000 }] };

  assert.doesNotThrow(() => requireUpdaterOffer(observe(row("boot"), offer), tunnel));
  assert.throws(() => requireUpdaterOffer(observe(row("update-available: v0.17.0")), tunnel), /Expected updater offer 0\.16\.0/u);
  assert.throws(() => requireUpdaterOffer(observe(row("update check failed: system-floor")), tunnel), /system-floor/u);
  assert.throws(() => requireUpdaterOffer(observe(row(OFFER_LOG_FORMAT.replace("%s", EXPECTED), 2_000, "other-module")), tunnel), /Expected updater offer/u);
  assert.throws(() => requireUpdaterOffer(observe(offer), { connects: [] }), /No accepted official feed tunnel/u);
  assert.throws(() => requireUpdaterOffer(observe(offer), { connects: [{ ...tunnel.connects[0], time: 2_500 }] }),
    /No accepted official feed tunnel/u);
  assert.throws(() => requireUpdaterOffer(observe(offer, row(`update-downloaded: v${EXPECTED}`)), tunnel), /download/u);
  assert.throws(() => requireUpdaterOffer(observe(offer, row(`user-initiated download for v${EXPECTED}`)), tunnel), /download/u);
  assert.throws(() => requireUpdaterOffer(observe(offer),
    { connects: [{ ...tunnel.connects[0], bytesFromUpstream: FEED_TUNNEL_BYTE_LIMIT + 1 }] }), /more than a feed read/u);
  assert.throws(() => requireUpdaterOffer(updaterObservation("", EXPECTED), tunnel), /no production log/u);
  assert.throws(() => requireUpdaterOffer(updaterObservation(undefined, EXPECTED), tunnel), /no production log/u);
});

test("the prior package's embedded feed must name the official host and path", () => {
  const config = (patch = {}) => stringify({ provider: "generic", url: FEED_URL, channel: "latest", ...patch });
  assert.deepEqual(requireOfficialFeedConfig(config(), FEED_URL), { provider: "generic", url: FEED_URL, channel: "latest" });
  assert.doesNotThrow(() => requireOfficialFeedConfig(config({ url: `${FEED_URL}/` }), FEED_URL));
  for (const url of ["https://downloads.example.invalid/releases", "https://downloads.agent-connector.ai/other",
    "http://downloads.agent-connector.ai/releases", "https://downloads.agent-connector.ai:8443/releases",
    "https://user@downloads.agent-connector.ai/releases"]) {
    assert.throws(() => requireOfficialFeedConfig(config({ url }), FEED_URL), url);
  }
  assert.throws(() => requireOfficialFeedConfig(config({ provider: "github" }), FEED_URL), /generic/u);
  assert.throws(() => requireOfficialFeedConfig(undefined, FEED_URL), /no app-update\.yml/u);
});

test("the feed tunnel answers 502 and records an unreachable feed host", async (t) => {
  const closed = createServer();
  const port = await listen(closed, t);
  await new Promise((done) => closed.close(() => done()));
  const { tunnel, port: proxyPort } = await tunnelFor(t, { host: "127.0.0.1", port });
  const { status, socket } = await connectThrough(proxyPort, `127.0.0.1:${port}`);
  socket.destroy();
  assert.equal(status, 502);
  assert.deepEqual(tunnel.evidence.connects, []);
  assert.deepEqual(tunnel.evidence.refused.map(({ target, reason }) => `${target}:${reason}`), [`127.0.0.1:${port}:upstream`]);
});
