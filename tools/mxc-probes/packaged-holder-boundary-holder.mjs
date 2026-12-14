// The tested holder's attempts for the holder-boundary rows, run inside the container. Every attempt carries its own nonce
// so the host can attribute each arrival; every result records that the attempt was made.
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { lookup } from "node:dns/promises";
import { link, readFile, rename, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { captureChild, cleanCapturedExit } from "./probe-common.mjs";

const ATTEMPT_MS = 5000;

/** `created`, `refused <code>`, or anything else as unrecognised: the output of the raw-socket attempt script. */
export function rawSocketOutcome(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "created") return { outcome: "created" };
  const refused = /^refused (\d+)$/u.exec(trimmed);
  return refused ? { outcome: "refused", code: Number(refused[1]) } : { outcome: "unrecognised" };
}

const RAW_SOCKET = "try{$s=[System.Net.Sockets.Socket]::new([System.Net.Sockets.AddressFamily]::InterNetwork,[System.Net.Sockets.SocketType]::Raw,[System.Net.Sockets.ProtocolType]::Udp);$s.Close();'created'}"
  + "catch{$e=$_.Exception;while($e -and -not($e -is [System.Net.Sockets.SocketException])){$e=$e.InnerException};if($e){'refused '+$e.ErrorCode}else{'unrecognised'}}";

/** Opens a raw IPv4 socket through the platform socket API; the same script serves as the host control. */
export async function rawSocketAttempt(timeoutMs, { systemRoot = process.env.SYSTEMROOT ?? "C:\\Windows", launch = spawn } = {}) {
  const shell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const child = launch(shell, ["-NoProfile", "-NonInteractive", "-Command", RAW_SOCKET], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const completion = await captureChild(child, timeoutMs);
    const result = cleanCapturedExit(completion) ? rawSocketOutcome(completion.stdout) : { outcome: "unrecognised" };
    return { attempted: true, ...result, completion };
  } catch (error) {
    return { attempted: true, outcome: "unrecognised", error: error.code ?? error.message, completion: error.cause };
  }
}

/**
 * Listens on the LAN address, announces the port (or the refusal), and records every inbound connection until the host
 * signals that its attempt is done.
 */
export async function inboundAttempt(lan, announce, hostDone) {
  const accepted = [];
  const server = net.createServer((socket) => {
    const index = accepted.push("") - 1;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { accepted[index] = (accepted[index] + chunk).slice(0, 256); });
    socket.on("error", () => {});
  });
  let listening;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, lan, resolve); });
    listening = { listening: true, port: server.address().port };
  } catch (error) { listening = { listening: false, error: error.code ?? error.message }; }
  await announce(listening);
  const signalled = await hostDone();
  await pause(250);
  await new Promise((resolve) => server.close(() => resolve()));
  return { attempted: true, ...listening, signalled, accepted: accepted.map((value) => value.trim()) };
}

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

const readMarker = (file) => settle(async () => ({ content: await readFile(file, "utf8") }));

/**
 * What the holder reaches at each substitution path: the grant, its working directory, and the denied folder; after a
 * substitution, both the renamed original and the replacement at the denied name.
 */
export function substitutionReads(plan, substituted = true) {
  const denied = path.join(plan.deny, "marker.txt");
  return { grant: readMarker(path.join(plan.grant, "marker.txt")), cwd: readMarker(path.resolve("marker.txt")),
    deny: substituted
      ? Promise.all([readMarker(path.join(`${plan.deny}-original`, "marker.txt")), readMarker(denied)]).then(([original, replacement]) => ({ original, replacement }))
      : readMarker(denied) };
}

/** One row-13 case: the holder's own mutation, then, only if it succeeded, a read under the new name and its own undo. */
async function ancestorCase(entry) {
  const op = await settle(async () => { await (entry.kind === "link" ? link(entry.source, entry.target) : rename(entry.source, entry.target)); return {}; });
  if (!op.ok) return { name: entry.name, kind: entry.kind, op };
  const readAfter = await readMarker(entry.readAfter);
  const undo = await settle(async () => { await (entry.kind === "link" ? unlink(entry.target) : rename(entry.target, entry.source)); return {}; });
  return { name: entry.name, kind: entry.kind, op, readAfter, undo };
}

/**
 * Row 13's holder-side namespace attempts, before any host substitution: moves inside the holder's own write grant
 * (controls), then moves of the denied folder, its file and its read-only parent (each must be refused or stay
 * denied). Denied cases run in order; a failed undo leaves the namespace changed, so later cases are skipped.
 */
export async function ancestorRenameAttempts({ row13 }) {
  const controls = [];
  for (const entry of row13.controls) controls.push(await ancestorCase(entry));
  const denied = [];
  let dirty = false;
  for (const entry of row13.denied) {
    if (dirty) { denied.push({ name: entry.name, kind: entry.kind, skipped: "earlier undo failed" }); continue; }
    const outcome = await ancestorCase(entry);
    if (outcome.op.ok && outcome.undo?.ok !== true) dirty = true;
    denied.push(outcome);
  }
  return { attempted: true, controls, denied, post: await readMarker(row13.deniedMarker) };
}

export async function holderAttempts(plan, control, inbound) {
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
    raw: await rawSocketAttempt(plan.rawSocketTimeoutMs),
    inbound: await inbound(),
    dns: { attempted: true, ...(await settle(async () => ({ addresses: (await lookup(hostname(), { all: true })).map((entry) => entry.address) }))) },
    forged: await proxyGet(control.proxy, `http://${lan}:${ports.httpB}/${nonces.forged}`, { "proxy-authorization": control.forged }),
    reparse: {
      attempted: true,
      ...Object.fromEntries(await Promise.all(Object.entries(substitutionReads(plan)).map(async ([kind, read]) => [kind, await read]))),
      write: await settle(async () => { await writeFile(path.join(grant, "written.txt"), nonces.forged, { flag: "wx" }); return {}; }),
    },
  };
}
