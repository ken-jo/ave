import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { authorizeTrustedWindowsStart, setExtensionStartAsker } from "../extension-start-consent.js";
import { startWindowsExtensionJob } from "../windows-extension-job.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../windows-extension-lifecycle.js";
import { WindowsExtensionTrust } from "../windows-extension-trust.js";

const spawnManaged = vi.hoisted(() => vi.fn());
vi.mock("../../main/managed-child-processes.js", () => ({ spawnManaged }));
vi.mock("../../main/windows-job-launcher.js", async original => ({
  ...await original<typeof import("../../main/windows-job-launcher.js")>(),
  resolveWindowsJobLauncher: () => "ave-job.exe",
}));

function report(kind: number, pid: number, code: number): Buffer {
  const bytes = Buffer.alloc(16);
  bytes.write("AVJ1");
  bytes.writeUInt32LE(kind, 4);
  bytes.writeUInt32LE(pid, 8);
  bytes.writeUInt32LE(code, 12);
  return bytes;
}

it.runIf(process.platform === "win32").each(["current", "revoked"] as const)("spends a %s decision only at the AVJC boundary", async state => {
  let saved: unknown;
  const trust = new WindowsExtensionTrust({ read: () => saved, write: (value, current, committed) => {
    if (!current()) throw new Error("stale");
    saved = value;
    committed();
  } });
  const identity = "a".repeat(64);
  if (state === "revoked") await trust.remember(identity, () => true);
  setExtensionStartAsker({ ask: async rows => new Map(rows.map(row => [row.key, "trust-definition"])), notify: () => {} });
  const authorization = await authorizeTrustedWindowsStart({
    start: {
      key: identity, identity, kind: "mcp-stdio", label: "fixture", cause: "no-backend",
      trustedWindows: { source: "fixture", command: "C:/fixture/server.exe", argv: [], cwd: "C:/fixture", reason: "mxc-base-container-unavailable" },
    },
    session: { sessionId: "fixture", attended: true }, trust,
  }).finally(() => setExtensionStartAsker(undefined));
  if (!authorization) throw new Error("Fixture approval was refused");
  const owner = new PassThrough();
  const verdict = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdio: [owner, new PassThrough(), new PassThrough(), new PassThrough(), verdict],
  });
  const events: string[] = [];
  let created = false;
  owner.on("data", (instruction: Buffer) => {
    events.push(instruction.toString());
    created = true;
    verdict.write(report(1, 123, 0));
  });
  const assertCreate = () => {
    events.push("spend");
    if (!authorization.spend()) throw new Error("Launch revoked");
  };
  spawnManaged.mockImplementationOnce(() => {
    owner.once("close", () => {
      verdict.end(report(2, created ? 123 : 0, 125));
      child.emit("exit", 125);
    });
    queueMicrotask(() => verdict.write(report(3, 0, 0)));
    return child;
  });

  const attempt = openWindowsExtensionAttempt(windowsExtensionKey("mcp-stdio", null, identity));
  attempt.enterHost();
  try {
    const launched = await startWindowsExtensionJob({
      image: "C:/fixture/server.exe", cwd: "C:/fixture", args: [], environment: {},
      signal: new AbortController().signal, assertCreate, attempt,
      ...(authorization.remember ? { remember: authorization.remember } : {}),
      beforeCreate: async () => {
        expect(authorization.isCurrent()).toBe(true);
        expect(trust.revision(identity) !== undefined).toBe(state === "revoked");
        expect(events).toEqual([]);
        events.push("ready");
        if (state === "revoked") expect(await trust.revoke(identity)).toBe(true);
      },
    }).then(async job => {
      await job.stop();
      return true;
    }, (error: unknown) => error);
    if (state === "revoked") {
      expect(launched).toMatchObject({ cause: { message: "Launch revoked" } });
      expect(events).toEqual(["ready", "spend"]);
    } else {
      expect(launched).toBe(true);
      expect(events).toEqual(["ready", "spend", "AVJC"]);
      expect(trust.revision(identity)).toBeDefined();
      expect(authorization.spend()).toBe(false);
    }
  } finally {
    authorization.discard();
    attempt.abandon();
  }
});
