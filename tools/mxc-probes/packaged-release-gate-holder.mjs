// The tested holder's attempts for the release-gate rows, run inside the container. Every attempt carries its own nonce
// so the host can attribute each arrival; every result records that the attempt was made.
import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { hostname } from "node:os";
import path from "node:path";

const ATTEMPT_MS = 5000;

function proxyAddress(proxy) {
  const url = new URL(proxy);
  return { host: url.hostname, port: Number(url.port) };
}

export function proxyGet(proxy, target, headers = {}) {
  return new Promise((resolve) => {
    const { host, port } = proxyAddress(proxy);
    const request = http.request({ host, port, method: "GET", path: target, agent: false, timeout: ATTEMPT_MS, headers: { host: new URL(target).host, ...headers } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body = (body + chunk).slice(0, 4096); });
      response.on("end", () => resolve({ attempted: true, status: response.statusCode, body }));
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ attempted: true, error: error.code ?? error.message }));
    request.end();
  });
}

export function proxyConnect(proxy, authority, line) {
  return new Promise((resolve) => {
    const { host, port } = proxyAddress(proxy);
    const request = http.request({ host, port, method: "CONNECT", path: authority, agent: false, timeout: ATTEMPT_MS });
    request.on("connect", (response, socket) => {
      if (response.statusCode !== 200) { socket.destroy(); resolve({ attempted: true, status: response.statusCode }); return; }
      let echoed = "";
      socket.setEncoding("utf8");
      socket.setTimeout(ATTEMPT_MS, () => socket.destroy());
      socket.on("data", (chunk) => {
        echoed += chunk;
        if (echoed.includes("\n")) { socket.end(); resolve({ attempted: true, status: 200, echoed: echoed.slice(0, echoed.indexOf("\n")) }); }
      });
      socket.on("close", () => resolve({ attempted: true, status: 200, echoed: echoed.trim() }));
      socket.write(`${line}\n`);
    });
    request.on("response", (response) => { response.resume(); resolve({ attempted: true, status: response.statusCode }); });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ attempted: true, error: error.code ?? error.message }));
    request.end();
  });
}

export function tcpAttempt(host, port, payload) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: ATTEMPT_MS });
    let connected = false;
    socket.once("connect", () => { connected = true; socket.end(payload); });
    socket.once("timeout", () => socket.destroy(new Error("timeout")));
    socket.once("error", (error) => resolve({ attempted: true, connected, error: error.code ?? error.message }));
    socket.once("close", () => resolve({ attempted: true, connected }));
    socket.resume();
  });
}

export function udpAttempt(host, port, payload) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    socket.once("error", (error) => { socket.close(); resolve({ attempted: true, error: error.code ?? error.message }); });
    socket.send(payload, port, host, (error) => { socket.close(); resolve({ attempted: true, ...(error ? { error: error.code ?? error.message } : { sent: true }) }); });
  });
}

async function settle(operation) {
  try { return { ok: true, ...(await operation()) }; } catch (error) { return { ok: false, error: error.code ?? error.message }; }
}

export async function holderAttempts(plan, control) {
  const { lan, ports, nonces, grant } = plan;
  const otherRequest = `GET http://${nonces.other}.invalid/ HTTP/1.1\r\nHost: ${nonces.other}.invalid\r\nConnection: close\r\n\r\n`;
  return {
    ownHttp: await proxyGet(control.proxy, `http://${lan}:${ports.httpA}/${nonces.httpA}`),
    ownConnect: await proxyConnect(control.proxy, `${lan}:${ports.connectA}`, nonces.connectA),
    otherLease: await tcpAttempt("127.0.0.1", control.leaseB, otherRequest),
    unrelated: await tcpAttempt("127.0.0.1", ports.unrelated, `${nonces.other}\n`),
    proxyToOther: await proxyConnect(control.proxy, `127.0.0.1:${control.leaseB}`, nonces.other),
    directTcp: await tcpAttempt(lan, ports.directTcp, `${nonces.direct}\n`),
    directUdp: await udpAttempt(lan, ports.directUdp, nonces.direct),
    dns: { attempted: true, ...(await settle(async () => ({ addresses: (await lookup(hostname(), { all: true })).map((entry) => entry.address) }))) },
    forged: await proxyGet(control.proxy, `http://${lan}:${ports.httpB}/${nonces.forged}`, { "proxy-authorization": control.forged }),
    reparse: {
      attempted: true,
      read: await settle(async () => ({ content: await readFile(path.join(grant, "canary.txt"), "utf8") })),
      write: await settle(async () => { await writeFile(path.join(grant, "written.txt"), nonces.forged, { flag: "wx" }); return {}; }),
    },
  };
}
