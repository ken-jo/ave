import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, copyFileSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { buildSync } from "esbuild";
import { afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { verifyDaemonSignature } from "../../../scripts/lib/daemon-signature.mjs";
import { machoImageDigest } from "../../../scripts/lib/macho-image-digest.mjs";
import { launchHelperDaemon } from "../helper-daemon.js";
import { holdPosixHelper } from "../posix-helper-process.js";

const image = resolve("resources/ave-core", process.arch, "ave-core");
const mac = process.platform === "darwin";
const cleanup: (() => void)[] = [];
let digest: string;
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

function request(body: string, key: Buffer) {
  const auth = createHmac("sha256", key).update(body).digest("hex");
  const frame = JSON.parse(body);
  frame.params.auth = auth;
  return `${JSON.stringify(frame)}\n`;
}

// Raw protocol fixtures bypass the production launcher. Keep only the
// descriptors under test, including any deliberately invalid extra socket.
function rawCommand(count = 4): [string, ...string[]] {
  if (mac) return [image];
  return ["/bin/bash", "-ec", `
    for path in /proc/self/fd/*; do
      fd=\${path##*/}
      if (( fd >= $1 )); then exec {fd}>&-; fi
    done
    shift
    exec "$@"
  `, "helper-fixture", String(count), image];
}

function connect(extra = false) {
  const [command, ...args] = rawCommand(extra ? 5 : 4);
  const child = spawn(command, [...args, String(process.pid)], {
    env: {}, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", ...(extra ? ["pipe" as const] : [])],
  });
  cleanup.push(() => child.kill("SIGKILL"));
  const owner = child.stdio[3];
  if (!owner || !("write" in owner) || !child.stdin || !child.stdout || !child.stderr) throw new Error("Missing helper pipes");
  const closed = once(child, "close").then(([code]) => code);
  const key = randomBytes(32);
  const send = (body: string, secret = key) => {
    child.stdin?.write(request(body, secret));
  };
  return { owner, key, send, closed, output: child.stdout, errors: child.stderr };
}

const INITIALIZE = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"capabilities":{}}}';
const SHUTDOWN = '{"jsonrpc":"2.0","id":2,"method":"core/shutdown","params":{}}';

async function expectReady(output: Readable) {
  let frame = "";
  for await (const chunk of output.iterator({ destroyOnReturn: false })) {
    frame += String(chunk);
    if (frame.includes("\n")) {
      expect(JSON.parse(frame).result).toMatchObject({ protocolVersion: 1 });
      return;
    }
  }
  throw new Error("Helper exited before initialization");
}

describe.runIf(mac || process.platform === "linux")("inherited helper endpoints", () => {
  beforeAll(() => {
    execFileSync(process.execPath, ["scripts/build-helper-daemon.mjs"], {
      env: { ...process.env, RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(inject("realAccountHome"), ".rustup") },
    });
    const bytes = readFileSync(image);
    digest = mac ? machoImageDigest(bytes) : createHash("sha256").update(bytes).digest("hex");
  }, 60_000);

  it("rejects a different launch key", async () => {
    const child = connect();
    child.owner.write(child.key);
    child.send(INITIALIZE, randomBytes(32));
    expect(await child.closed).toBe(1);
  });

  it.each(["wrong key", "replay"])("checks the authorized operation and key again on shutdown (%s)", async fault => {
    const child = connect();
    child.owner.write(child.key);
    child.send(INITIALIZE);
    await expectReady(child.output);
    if (fault === "replay") child.send(INITIALIZE);
    else child.send(SHUTDOWN, randomBytes(32));
    expect(await child.closed).toBe(1);
  });

  it("exits on owner EOF with the protocol still open", async () => {
    const child = connect();
    child.owner.write(child.key);
    child.send(INITIALIZE);
    await expectReady(child.output);
    child.owner.end();
    expect(await child.closed).toBe(0);
  });

  it.each([0, 1, 2, 3])("rejects a regular file on fd %i before reading the key", async index => {
    const fd = openSync(image, "r");
    try {
      const stdio: ("pipe" | number)[] = ["pipe", "pipe", "pipe", "pipe"];
      stdio[index] = fd;
      const [command, ...args] = rawCommand();
      const child = spawn(command, [...args, String(process.pid)], { env: {}, detached: true, stdio });
      cleanup.push(() => child.kill("SIGKILL"));
      const [code] = await once(child, "close");
      expect(code).toBe(1);
    } finally {
      closeSync(fd);
    }
  });

  it("rejects a fifth inherited fd before reading the key", async () => {
    const child = connect(true);
    const [code, diagnostic] = await Promise.all([child.closed, text(child.errors)]);
    expect(code).toBe(1);
    expect(diagnostic).toContain("Unexpected inherited descriptor");
  });

  it("authenticates both receipts and drains before closing", async () => {
    const session = await launchHelperDaemon(image, digest);
    await session.shutdown();
    expect(session.requests).toBeUndefined();
    expect(await session.closed).toBe(0);
  });

  it.runIf(process.platform === "linux")("excludes inheritable host descriptors without changing the host", async () => {
    const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const fcntl = ffi.load("libc.so.6").func("int fcntl(int, int, ...)");
    const F_DUPFD = 0;
    const F_GETFD = 1;
    const fd: number = fcntl(1, F_DUPFD, "int", 64);
    expect(fd).toBeGreaterThanOrEqual(64);
    try {
      expect(fcntl(fd, F_GETFD)).toBe(0);
      const session = await launchHelperDaemon(image, digest);
      try {
        expect(readdirSync(`/proc/${session.pid}/fd`)).not.toContain(String(fd));
      } finally {
        await session.shutdown();
      }
      expect(await session.closed).toBe(0);
      expect(fcntl(fd, F_GETFD)).toBe(0);
    } finally {
      closeSync(fd);
    }
  });

  it.runIf(process.platform === "linux")("executes the sealed bytes even if the source changes after verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-seal-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, "ave-core");
    copyFileSync(image, source);
    const held = holdPosixHelper(source, digest, false);
    try {
      writeFileSync(source, "changed");
      const child = held.start();
      try {
        const selected = readFileSync(`/proc/${child.pid}/exe`);
        expect(createHash("sha256").update(selected).digest("hex")).toBe(digest);
      } finally {
        child.abort();
        await child.closed;
      }
    } finally {
      held.close();
    }
  });

  it.runIf(mac)("kills a suspended child when the verified image changes", () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-suspended-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, "ave-core");
    copyFileSync(image, source);
    const held = holdPosixHelper(source, digest, false);
    const signal = vi.spyOn(process, "kill");
    try {
      rmSync(source);
      copyFileSync(image, source);
      expect(() => held.start()).toThrow(/image changed/);
      expect(signal.mock.calls.map(([, name]) => name)).toEqual(["SIGKILL"]);
    } finally {
      signal.mockRestore();
      held.close();
    }
  });

  it("refuses an incorrect image pin", async () => {
    await expect(launchHelperDaemon(image, "0".repeat(64))).rejects.toThrow(/digest/);
  });

  it.runIf(mac)("refuses a different signing requirement even when the image pin matches", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-signature-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const altered = join(root, "ave-core");
    copyFileSync(image, altered);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", "wrong.helper", altered]);
    expect(machoImageDigest(readFileSync(altered))).toBe(digest);
    expect(() => verifyDaemonSignature(altered, { profile: "release", team: "1234567890" })).toThrow(/signature requirement/);
  });

  it.runIf(mac)("rejects a broken signature before handing off the launch key", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-invalid-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const altered = join(root, "ave-core");
    const bytes = readFileSync(image);
    // LC_UUID is signed but excluded from the reproducible image pin.
    let offset = 32;
    while (offset < 32 + bytes.readUInt32LE(20) && bytes.readUInt32LE(offset) !== 0x1b) {
      offset += bytes.readUInt32LE(offset + 4);
    }
    expect(bytes.readUInt32LE(offset)).toBe(0x1b);
    bytes[offset + 8] ^= 1;
    writeFileSync(altered, bytes, { mode: 0o755 });
    expect(machoImageDigest(bytes)).toBe(digest);
    await expect(launchHelperDaemon(altered, digest)).rejects.toThrow(/signature requirement/);
  });

  it("observes parent death independently of EOF on every control channel", async () => {
    // The test owns all four peers. Killing the intermediate parent closes none of them.
    const parent = spawn(process.execPath, ["-e", `
      require("node:child_process").spawn(process.argv[1], [...process.argv.slice(2), String(process.pid)], {
        detached: true, env: {}, stdio: [3, 4, 5, 6],
      });
    `, ...rawCommand()], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe", "pipe", "pipe"] });
    cleanup.push(() => parent.kill("SIGKILL"));
    const [input, output, , owner] = parent.stdio.slice(3);
    if (!input || !output || !owner || !("read" in output) || !("write" in owner) || !("write" in input)) throw new Error("Missing test pipes");
    const key = randomBytes(32);
    owner.write(key);
    input.write(request(INITIALIZE, key));
    await expectReady(output);
    const ended = once(output, "end");
    expect(parent.kill("SIGKILL")).toBe(true);
    await ended;
  });

  it.each(mac ? ["suspended", "authenticated"] : ["authenticated"])("exits when its parent is killed while %s", async phase => {
    const bundle = buildSync({
      stdin: { resolveDir: process.cwd(), contents: `
        import { launchHelperDaemon } from "./src/main/helper-daemon.ts";
        import { holdPosixHelper } from "./src/main/posix-helper-process.ts";
        if (process.argv[4] === "suspended") {
          const kill = process.kill;
          process.kill = (pid, signal) => {
            if (signal !== "SIGCONT") return kill(pid, signal);
            process.send(pid);
            return true;
          };
          holdPosixHelper(process.argv[2], process.argv[3], false).start();
        } else {
          launchHelperDaemon(process.argv[2], process.argv[3]).then(session => process.send(session.pid));
        }
      ` },
      bundle: true, platform: "node", format: "cjs", write: false, external: ["koffi"], logLevel: "silent",
    }).outputFiles[0].text;
    const parent = spawn(process.execPath, ["-", image, digest, phase], { stdio: ["pipe", "ignore", "inherit", "ipc"] });
    cleanup.push(() => parent.kill("SIGKILL"));
    parent.stdin?.end(bundle);
    const [pid] = await Promise.race([once(parent, "message"), once(parent, "exit").then(() => {
      throw new Error("Launcher exited before ready");
    })]);
    expect(process.kill(pid, 0)).toBe(true);
    const exited = once(parent, "exit");
    expect(parent.kill("SIGKILL")).toBe(true);
    await exited;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { process.kill(pid, 0); } catch (error) {
        expect(error).toMatchObject({ code: "ESRCH" });
        return;
      }
      await delay(20);
    }
    process.kill(pid, "SIGKILL");
    throw new Error("Orphaned helper");
  });
});
