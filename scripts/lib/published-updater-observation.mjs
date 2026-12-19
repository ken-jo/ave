import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { parse } from "yaml";

// Must equal the auto-updater's own logger call; the script test pins it to the source.
export const UPDATER_LOG_MODULE = "auto-updater";
export const OFFER_LOG_FORMAT = "update-available: v%s";
const OFFER = new RegExp(`^${OFFER_LOG_FORMAT.replace("%s", "(\\d+\\.\\d+\\.\\d+)")}$`, "u");
const DOWNLOAD = /^(?:update-downloaded|user-initiated download|downloadUpdate failed)/u;
const RELEVANT = /^(?:update[- ](?:available|not-available|downloaded|check failed|v)|user-initiated download|downloadUpdate failed|.*minimumSystemVersion)/u;
// A feed read stays within the inventory's metadata bound; installer bytes would not.
export const FEED_TUNNEL_BYTE_LIMIT = 4 * 1024 ** 2;

export function updaterObservation(log, expected) {
  const records = (log ?? "").split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line);
      return row && typeof row === "object" && typeof row.msg === "string" ? [row] : [];
    } catch {
      return [];
    }
  });
  const messages = records.filter(({ msg }) => RELEVANT.test(msg))
    .map(({ msg }) => msg.slice(0, 400).replace(/https?:\/\/\S+/gu, "[url]"));
  const offers = records.flatMap((row) => {
    const match = row.module === UPDATER_LOG_MODULE ? OFFER.exec(row.msg) : null;
    return match ? [{ version: match[1], time: row.time }] : [];
  });
  return { expected, records: records.length, offers, messages };
}

export function requireUpdaterOffer({ expected, records, offers, messages }, { connects }) {
  assert.ok(records > 0, "Prior client wrote no production log records");
  assert.ok(!messages.some((message) => DOWNLOAD.test(message)), "Prior client unexpectedly started or completed an update download");
  assert.ok(offers.length > 0 && offers.every(({ version, time }) => version === expected && Number.isFinite(time)),
    `Expected updater offer ${expected}; observed ${JSON.stringify({ offers, messages })}`);
  const offeredAt = Math.min(...offers.map(({ time }) => time));
  assert.ok(connects.some(({ time }) => Number.isFinite(time) && time <= offeredAt),
    `No accepted official feed tunnel preceded the offer: ${JSON.stringify({ offeredAt, connects })}`);
  const received = connects.reduce((total, { bytesFromUpstream }) => total + bytesFromUpstream, 0);
  assert.ok(received <= FEED_TUNNEL_BYTE_LIMIT, `Feed tunnels carried ${received} bytes, more than a feed read`);
}

/** Checks the prior package's embedded electron-updater configuration without launching it. */
export function requireOfficialFeedConfig(text, feedUrl) {
  assert.equal(typeof text, "string", "Prior package has no app-update.yml");
  const config = parse(text, { maxAliasCount: 0 });
  assert.equal(config?.provider, "generic", "Prior package feed provider is not generic");
  assert.equal(typeof config.url, "string", "Prior package feed has no URL");
  const actual = new URL(config.url);
  const expected = new URL(feedUrl);
  assert.ok(actual.protocol === "https:" && actual.port === "" && !actual.username && !actual.password &&
    !actual.search && !actual.hash, `Prior package feed URL is not a plain HTTPS URL: ${actual.origin}`);
  assert.equal(actual.hostname, expected.hostname, "Prior package feed host is not the official feed host");
  const path = (url) => url.pathname.replace(/\/+$/u, "");
  assert.equal(path(actual), path(expected), "Prior package feed path is not the official feed path");
  return { provider: config.provider, url: `${actual.origin}${path(actual)}`, channel: config.channel };
}

/**
 * A loopback HTTP proxy that opens only `CONNECT <host>:<port>` tunnels and
 * pipes their bytes unopened. Every other method or target is refused.
 */
export async function startFeedTunnel({ host, port, now = Date.now }) {
  assert.match(host, /^[a-z0-9.-]+$/u);
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65_536);
  const allowed = `${host}:${port}`;
  const evidence = { allowed, connects: [], refused: [], refusedCount: 0 };
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const refuse = (method, target, reason) => {
    evidence.refusedCount += 1;
    if (evidence.refused.length >= 50) return;
    // Keep only the authority: a refused request's path or query is not evidence.
    let authority = "";
    try {
      authority = new URL(String(target).includes("://") ? String(target) : `http://${target}`).host;
    } catch {
      authority = "invalid";
    }
    evidence.refused.push({ method: String(method).slice(0, 20), target: authority.slice(0, 120), reason, time: now() });
  };

  const server = createServer((request, response) => {
    refuse(request.method, request.url, "method");
    response.writeHead(405, { Connection: "close" }).end();
  });
  server.on("connection", track);
  server.on("upgrade", (request, socket) => {
    refuse(request.method, request.url, "upgrade");
    socket.destroy();
  });
  server.on("connect", (request, client, head) => {
    if (request.url !== allowed) {
      refuse(request.method, request.url, "target");
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = track(connect({ host, port }));
    let connected = false;
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.once("error", close).once("close", close);
    upstream.once("close", close);
    upstream.once("error", () => {
      if (!connected) {
        refuse(request.method, request.url, "upstream");
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      close();
    });
    upstream.once("connect", () => {
      connected = true;
      const tunnel = { host, port, time: now(), bytesFromUpstream: 0, bytesToUpstream: head.length };
      evidence.connects.push(tunnel);
      upstream.on("data", (chunk) => {
        tunnel.bytesFromUpstream += chunk.length;
      });
      client.on("data", (chunk) => {
        tunnel.bytesToUpstream += chunk.length;
      });
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    evidence,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(() => done()));
    },
  };
}
