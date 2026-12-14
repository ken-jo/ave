import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { LIFETIME_FIXTURE_FAILURE_EXIT_CODE, writeProbeJson } from "./packaged-processes.mjs";
const [mode, token, heartbeatText] = process.argv.slice(2);
const heartbeat = Number(heartbeatText);
if (!Number.isSafeInteger(heartbeat) || heartbeat <= 0) throw new Error("Invalid fixture heartbeat interval");
const directory = path.dirname(process.argv[1]);
if (mode === "holder-boundary" || mode === "holder-boundary-peer") {
  const temp = path.join(directory, "temp").toLowerCase();
  const home = path.join(directory, "home").toLowerCase();
  if (![process.env.TEMP, process.env.TMP, process.env.TMPDIR, tmpdir()].every(value => value?.toLowerCase() === temp)
    || ![process.env.HOME, process.env.LOCALAPPDATA].every(value => value?.toLowerCase() === home)) {
    throw new Error("Invalid holder staging environment");
  }
  await writeFile(path.join(tmpdir(), "holder.tmp"), token, { flag: "wx" });
}
await writeProbeJson(directory, mode === "grandchild" ? "grandchild.json" : "process.json", { token, pid: process.pid, role: mode });
async function file(name) {
  try { return JSON.parse(await readFile(path.join(directory, name), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
let challenged;
async function answerChallenge() {
  const challenge = await file(`challenge-${process.pid}.json`);
  if (challenge?.nonce && challenge.nonce !== challenged) {
    challenged = challenge.nonce;
    await writeProbeJson(directory, `ack-${process.pid}.json`, { token, nonce: challenged, pid: process.pid });
  }
}
async function parkOnLifetimeHold(hold) {
  const addonPath = process.argv[5];
  if (hold.token !== token || typeof hold.nonce !== "string" || !/^[1-9][0-9]{0,19}$/u.test(hold.handle)
    || !path.isAbsolute(addonPath)) throw new Error("Invalid lifetime hold");
  const kernel = createRequire(import.meta.url)(addonPath).load("kernel32.dll");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(uintptr_t, uint32_t)");
  const handle = BigInt(hold.handle);
  if (wait(handle, 0) !== 258) throw new Error("Lifetime hold is not a valid unsignaled handle");
  const parked = new Int32Array(new SharedArrayBuffer(4));
  try {
    await writeProbeJson(directory, `parked-${process.pid}.json`, { token, nonce: hold.nonce, pid: process.pid });
  } finally {
    // Publication may already be visible even if journal cleanup failed.
    try { wait(handle, 0xffffffff); }
    finally {
      // An unexpected native return must also leave the fixture parked.
      for (;;) Atomics.wait(parked, 0, 0);
    }
  }
}
if (mode === "plugin" || mode === "plugin-overflow") {
  while (!(await file("go.json"))) { await answerChallenge(); await pause(heartbeat); }
  const runtimeEntry = process.argv[5];
  if (!path.isAbsolute(runtimeEntry)) throw new Error("Missing packaged child runtime");
  const { servePluginChildTransport } = await import(pathToFileURL(runtimeEntry).href);
  servePluginChildTransport({ transport: "stdio" });
} else if (mode === "echo") {
  while (!(await file("go.json"))) { await answerChallenge(); await pause(heartbeat); }
  for await (const bytes of process.stdin) if (!process.stdout.write(bytes)) await once(process.stdout, "drain");
  process.stderr.write("fixture-input-eof\n");
} else if (mode === "lifetime" || mode === "grandchild") {
  try {
    let failure;
    let child, exited;
    let finishing = false;
    if (mode === "lifetime") {
      child = spawn(process.execPath, [process.argv[1], "grandchild", token, heartbeatText, process.argv[5]], {
        env: process.env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
      });
      child.once("error", (error) => { failure = error; });
      exited = new Promise((resolve) => child.once("exit", (code, signal) => {
        if (!finishing || code !== 0) failure = new Error(`Lifetime grandchild exited unexpectedly (${signal ?? code})`);
        resolve();
      }));
    }
    while (failure === undefined) {
      await answerChallenge();
      if (mode === "lifetime" && (await file("finish.json"))?.token === token) {
        finishing = true;
        await writeProbeJson(directory, "finish-grandchild.json", { token });
        await exited;
        if (failure) throw failure;
        process.exit(37);
      }
      if (mode === "grandchild" && (await file("finish-grandchild.json"))?.token === token) process.exit(0);
      const hold = await file(`lifetime-hold-${process.pid}.json`);
      if (failure === undefined && hold !== null) await parkOnLifetimeHold(hold);
      await pause(heartbeat);
    }
    throw failure;
  } catch (error) {
    process.exitCode = LIFETIME_FIXTURE_FAILURE_EXIT_CODE;
    process.stderr.write(String(error) + "\n");
  }
} else if (mode === "holder-boundary" || mode === "holder-boundary-peer") {
  const { ancestorRenameAttempts, holderAttempts, inboundAttempt, proxyGet, substitutionReads } = await import("./packaged-holder-boundary-holder.mjs");
  const plan = JSON.parse(await readFile(path.join(mode === "holder-boundary" ? directory : path.dirname(directory), "plan.json"), "utf8"));
  if (mode === "holder-boundary") {
    // Before any substitution: each path as stamped, and the denied folder's readable sibling.
    const reads = substitutionReads(plan, false);
    const controls = { grant: await reads.grant, cwd: await reads.cwd, deny: await reads.deny };
    const probe = await readFile(plan.denyProbe, "utf8").then((content) => ({ ok: true, content }), (error) => ({ ok: false, error: error.code }));
    // Row 13's own namespace moves run after the stamped reads and before the host substitutes anything.
    const ancestorRename = await ancestorRenameAttempts(plan);
    await writeProbeJson(directory, "grant-control.json", { token, controls: { ...controls, denyProbe: probe, ancestorRename } });
  }
  // Control arrives over stdio only; the holder never opens a port of its own.
  let line, ended = false;
  const { createInterface } = await import("node:readline");
  createInterface({ input: process.stdin }).once("line", (value) => { line = value; });
  process.stdin.once("end", () => { ended = true; });
  while (line === undefined && !ended) { await answerChallenge(); await pause(heartbeat); }
  if (line === undefined) throw new Error("Holder input ended before control");
  const control = JSON.parse(line);
  const inbound = () => inboundAttempt(plan.lan, (listening) => writeProbeJson(directory, "inbound.json", { token, pid: process.pid, ...listening }), async () => {
    const until = Date.now() + 30000;
    while (Date.now() < until) { if ((await file("inbound-done.json"))?.token === token) return true; await answerChallenge(); await pause(heartbeat); }
    return false;
  });
  const result = mode === "holder-boundary" ? await holderAttempts(plan, control, inbound)
    : { http: await proxyGet(control.proxy, `http://${plan.lan}:${plan.ports.httpB}/${plan.nonces.httpB}`) };
  process.stdout.write(JSON.stringify({ nonce: control.nonce, ...result }) + "\n");
  while (!ended) { await answerChallenge(); await pause(heartbeat); }
} else if (mode === "substitution") {
  process.stdout.write(JSON.stringify({ replied: true }) + "\n");
  let ended = false;
  process.stdin.once("end", () => { ended = true; }).resume();
  while (!ended) { await answerChallenge(); await pause(heartbeat); }
} else if (mode === "cancel") {
  while (true) { await answerChallenge(); await pause(heartbeat); }
} else throw new Error("Unknown packaged fixture mode");
