import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { startWindowsExtensionJob } from "../windows-extension-job.js";
import { openWindowsExtensionAttempt, windowsExtensionKey } from "../windows-extension-lifecycle.js";

const spawnManaged = vi.hoisted(() => vi.fn());
vi.mock("../../main/managed-child-processes.js", () => ({ spawnManaged }));
vi.mock("../../main/windows-job-launcher.js", () => ({ resolveWindowsJobLauncher: () => "ave-job.exe" }));

function report(kind: number, pid: number, code: number): Buffer {
  const bytes = Buffer.alloc(16);
  bytes.write("AVJ1");
  bytes.writeUInt32LE(kind, 4);
  bytes.writeUInt32LE(pid, 8);
  bytes.writeUInt32LE(code, 12);
  return bytes;
}

it.runIf(process.platform === "win32")("refuses target creation when authority is revoked at helper readiness", async () => {
  const owner = new PassThrough();
  const verdict = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdio: [owner, new PassThrough(), new PassThrough(), new PassThrough(), verdict],
  });
  let ready = false;
  let revoked = false;
  const startTarget = vi.fn(() => verdict.write(report(1, 123, 0)));
  const assertCreate = vi.fn(() => { if (revoked) throw new Error("Launch revoked"); });
  spawnManaged.mockImplementationOnce((_launcher, [mode]: string[]) => {
    owner.once("close", () => {
      verdict.end(report(2, startTarget.mock.calls.length > 0 ? 123 : 0, 125));
      child.emit("exit", 125);
    });
    queueMicrotask(() => {
      ready = true;
      revoked = true;
      if (mode === "--extension-stdio-v1") startTarget();
      else verdict.write(report(3, 0, 0));
    });
    owner.once("data", startTarget);
    return child;
  });

  const attempt = openWindowsExtensionAttempt(windowsExtensionKey("mcp-stdio", null, "job-revocation"));
  attempt.enterHost();
  const launched = await startWindowsExtensionJob({
    image: "C:/fixture/server.exe", cwd: "C:/fixture", args: [], environment: {},
    signal: new AbortController().signal, assertCreate, attempt,
  }).then(async job => {
    await job.stop();
    return true;
  }, error => error);
  attempt.abandon();
  expect(ready).toBe(true);
  expect(launched).toMatchObject({ cause: { message: "Launch revoked" } });
  expect(assertCreate).toHaveBeenCalledOnce();
  expect(startTarget).not.toHaveBeenCalled();
});
