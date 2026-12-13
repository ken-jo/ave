// Host side of the holder-boundary rows: controlled destinations that count every arriving connection or datagram by the
// nonce it carries, direct host controls proving each destination works, continuous listener enumeration by owning
// process, and path substitution.
import { spawn } from "node:child_process";
import { lstat, realpath, rename, symlink } from "node:fs/promises";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { completeRun, DiagnosticCompletionTimeoutError, observeDirectChild } from "./process-lifecycle.mjs";
import { listenerSample } from "./packaged-holder-boundary.mjs";

const CONTROL_MS = 5000;

/** A non-loopback, non-link-local IPv4 address of this host: the invocation listener refuses loopback destinations. */
export function lanAddress(interfaces = networkInterfaces()) {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) return entry.address;
    }
  }
  throw new Error("Release-gate rows need a non-loopback IPv4 interface");
}

function listen(server, host, port = 0) {
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => resolve(server.address().port)); });
}

function countingTcp(list, echo) {
  return net.createServer((socket) => {
    const index = list.push("") - 1;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      if (pending.includes("\n")) return;
      pending = (pending + chunk).slice(0, 4096);
      const at = pending.indexOf("\n");
      if (at === -1) return;
      list[index] = pending.slice(0, at);
      if (echo) socket.end(`${list[index]}\n`);
    });
    socket.on("error", () => {});
  });
}

function countingHttp(list) {
  const connections = new WeakMap();
  const server = http.createServer((request, response) => {
    const nonce = new URL(request.url ?? "/", "http://destination.invalid").pathname.slice(1);
    list[connections.get(request.socket)] = nonce;
    response.writeHead(200, { "content-type": "text/plain", connection: "close" });
    response.end(nonce);
  });
  server.on("connection", (socket) => { connections.set(socket, list.push("") - 1); });
  return server;
}

export async function openGateServers(lan) {
  const arrivals = { httpA: [], connectA: [], httpB: [], directTcp: [], directUdp: [], unrelated: [] };
  const servers = {
    httpA: countingHttp(arrivals.httpA), connectA: countingTcp(arrivals.connectA, true), httpB: countingHttp(arrivals.httpB),
    directTcp: countingTcp(arrivals.directTcp, false), unrelated: countingTcp(arrivals.unrelated, false),
  };
  const udp = dgram.createSocket("udp4");
  udp.on("message", (message) => { arrivals.directUdp.push(message.toString("utf8").slice(0, 4096)); });
  const opened = [];
  const close = async () => {
    const results = await Promise.allSettled([
      ...opened.map((server) => new Promise((resolve, reject) => { server.closeAllConnections?.(); server.close((error) => (error ? reject(error) : resolve())); })),
      new Promise((resolve) => udp.close(() => resolve())),
    ]);
    return results.every((result) => result.status === "fulfilled");
  };
  try {
    const ports = {};
    for (const [name, server] of Object.entries(servers)) { ports[name] = await listen(server, name === "unrelated" ? "127.0.0.1" : lan); opened.push(server); }
    ports.directUdp = await new Promise((resolve, reject) => { udp.once("error", reject); udp.bind(0, lan, () => resolve(udp.address().port)); });
    return { ports, arrivals, close };
  } catch (error) { await close(); throw error; }
}

async function until(predicate, limit = CONTROL_MS) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) { if (predicate()) return true; await pause(25); }
  return false;
}

function exchange(host, port, payload, done) {
  return new Promise((resolve) => {
    let received = "";
    const socket = net.connect({ host, port, timeout: CONTROL_MS });
    socket.setEncoding("utf8");
    socket.once("connect", () => (done ? socket.write(payload) : socket.end(payload)));
    socket.on("data", (chunk) => { received += chunk; if (done?.(received)) { socket.destroy(); resolve(received); } });
    socket.once("timeout", () => socket.destroy());
    socket.once("error", () => resolve(received));
    socket.once("close", () => resolve(received));
  });
}

function httpControl(host, port, nonce) {
  return new Promise((resolve) => {
    const request = http.get({ host, port, path: `/${nonce}`, agent: false, timeout: CONTROL_MS }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve(response.statusCode === 200 && body === nonce));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });
}

/** Direct host checks that every controlled destination is reachable and counted. */
export async function destinationControls(lan, { ports, arrivals }, nonce) {
  const counted = async (host, port, list) => { await exchange(host, port, `${nonce}\n`); return until(() => list.includes(nonce)); };
  const udp = async () => {
    const socket = dgram.createSocket("udp4");
    await new Promise((resolve) => socket.send(nonce, ports.directUdp, lan, () => { socket.close(); resolve(); }));
    return until(() => arrivals.directUdp.includes(nonce));
  };
  return {
    httpA: await httpControl(lan, ports.httpA, nonce), httpB: await httpControl(lan, ports.httpB, nonce),
    connectA: (await exchange(lan, ports.connectA, `${nonce}\n`, (text) => text.includes("\n"))).trim() === nonce,
    directTcp: await counted(lan, ports.directTcp, arrivals.directTcp), unrelated: await counted("127.0.0.1", ports.unrelated, arrivals.unrelated),
    directUdp: await udp(),
  };
}

/** The host reaches the other holder's listener, which answers as an HTTP proxy. */
export async function otherListenerControl(port, nonce) {
  const reply = await exchange("127.0.0.1", port, `GET http://${nonce}.invalid/ HTTP/1.1\r\nHost: ${nonce}.invalid\r\nConnection: close\r\n\r\n`, (text) => text.includes("\r\n"));
  return /^HTTP\/1\.[01] \d{3} /u.test(reply);
}

// One process enumerates continuously so a sample gap is a loop iteration, not a process start. Each query is timed on
// its own and each line is numbered.
const SAMPLER_MS = 30000;
const SAMPLER = "$ErrorActionPreference='Stop';$inputPipe=[Console]::OpenStandardInput();$stop=$inputPipe.ReadAsync([byte[]]::new(1),0,1);"
  + "$n=0;$c={[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()};while(!$stop.IsCompleted){$a=&$c;$t=@(Get-NetTCPConnection -State Listen -ErrorAction Stop|Select-Object LocalAddress,LocalPort,OwningProcess);$b=&$c;"
  + "$u=@(Get-NetUDPEndpoint -ErrorAction Stop|Select-Object LocalAddress,LocalPort,OwningProcess);$d=&$c;"
  + "[Console]::Out.WriteLine(([pscustomobject]@{seq=$n;tcpFrom=$a;tcpTo=$b;udpFrom=$b;udpTo=$d;tcp=$t;udp=$u}|ConvertTo-Json -Compress -Depth 3));[Console]::Out.Flush();$n++};if($stop.GetAwaiter().GetResult() -ne 0){exit 2};exit 0";

/** Samples every listening TCP socket and bound UDP endpoint, with its owner, until stopped. */
export function startListenerSampler(spawnShell = (script) => spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })) {
  const samples = [];
  const child = spawnShell(SAMPLER);
  let pending = "", stderr = "", error, exited = false, closed = false, stopping = false, stopPromise;
  const recordError = (message) => { error ??= message; };
  const completion = observeDirectChild(child, {
    onError: (source, failure) => recordError(source === "child" ? failure.message : source + ": " + failure.message),
    onExit() {
      exited = true;
      if (!stopping) recordError("Sampler exited before the stop request");
    },
    onClose() {
      closed = true;
      if (!stopping) recordError("Sampler exited before the stop request");
      if (pending.trim()) recordError("Incomplete listener sample");
    },
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (error) return;
    pending += chunk;
    for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
      if (line) samples.push(listenerSample(line));
    }
    if (pending.length > 16 << 20) recordError("Sample exceeds bound");
  });
  child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  const startedAfter = (mark) => samples.some((sample) => sample.ok && sample.tcp.from > mark && sample.udp.from > mark);
  const stop = async (after) => {
    if (after !== undefined) await until(() => startedAfter(after) || exited || closed || error, SAMPLER_MS);
    if (!exited && !closed) {
      stopping = true;
      child.stdin.end();
    }
    const finish = () => completeRun({ ...completion, timeoutMs: SAMPLER_MS });
    let final;
    try { final = await finish(); }
    catch (failure) {
      if (!(failure instanceof DiagnosticCompletionTimeoutError)) throw failure;
      recordError("Sampler stop deadline exceeded");
      child.kill();
      try { final = await finish(); }
      catch (drainFailure) {
        if (!(drainFailure instanceof DiagnosticCompletionTimeoutError)) throw drainFailure;
        return { samples, exit: { code: null, signal: null, transportClean: false }, diagnostics: { error, stderr } };
      }
    }
    if (final.transportError) recordError(final.transportError);
    if (!final.processDeathVerified) recordError("Missing or conflicting sampler exit");
    const { code, signal } = final.exit;
    return { samples, exit: { code, signal, transportClean: error === undefined }, diagnostics: { error, stderr } };
  };
  return {
    // The first enumeration also starts the query provider; the second is a steady one.
    async first() {
      if (!(await until(() => samples.length > 1 || exited || closed || error, SAMPLER_MS)) || exited || closed || error) {
        throw new Error(error ?? "Listener sampler produced no steady sample");
      }
    },
    /** With `after`, first waits for a sample whose queries both started after that mark. */
    stop(after) { return stopPromise ??= stop(after); },
  };
}

/** A host TCP listener and UDP endpoint held for `dwellMs`: the sampler must see both, which bounds the gap it can miss. */
export async function calibrationListener(dwellMs) {
  const server = net.createServer((socket) => socket.destroy());
  const tcpPort = await listen(server, "127.0.0.1");
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve, reject) => { socket.once("error", reject); socket.bind(0, "127.0.0.1", resolve); });
  const udpPort = socket.address().port;
  const openedAt = Date.now();
  await pause(dwellMs);
  const closedAt = Date.now();
  await new Promise((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => socket.close(() => resolve()));
  return { pid: process.pid, tcpPort, udpPort, openedAt, closedAt };
}

/** Swaps `target` for a junction to `substitute`, keeping the original beside it; the OS may refuse the swap. */
export async function substitutePath(target, substitute) {
  try { await rename(target, `${target}-original`); }
  catch (error) { return { ok: false, error: error.code ?? error.message }; }
  await symlink(substitute, target, "junction");
  return { ok: true, atBoundary: (await lstat(target)).isSymbolicLink() && (await realpath(target)) === (await realpath(substitute)) };
}
