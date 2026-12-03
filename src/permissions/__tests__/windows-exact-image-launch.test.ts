import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { configureHostResources } from "../../main/host-resources.js";
import { captureWindowsLaunchPath, startWindowsExactImage } from "../windows-exact-image-launch.js";

describe.runIf(process.platform === "win32")("Windows exact-image job", () => {
  let cwd: string;
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    cwd = mkdtempSync(join(tmpdir(), "exact-image-"));
    mkdirSync(join(cwd, "unused"));
  });
  afterAll(() => { if (cwd !== undefined) rmSync(cwd, { recursive: true, force: true }); });

  function request(args: readonly string[]) {
    return {
      image: captureWindowsLaunchPath(process.execPath, "file"), cwd: captureWindowsLaunchPath(cwd, "dir"), scripts: [],
      args, environment: Object.fromEntries(Object.entries({ SYSTEMROOT: process.env.SYSTEMROOT, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE })
        .filter((entry): entry is [string, string] => entry[1] !== undefined)),
    };
  }

  it("terminates a grandchild when the root is stopped", async () => {
    const child = await startWindowsExactImage({ signal: new AbortController().signal, create: () => request(["-e", `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      grandchild.once('spawn', () => process.stdout.write(String(grandchild.pid)));
      setInterval(() => {}, 1000);
    `]), assertResume: () => {} });
    try {
      const [data] = await once(child.stdout, "data");
      const grandchild = Number(String(data));
      expect(grandchild).toBeGreaterThan(0);
      expect(() => process.kill(grandchild, 0)).not.toThrow();
      await expect(child.stop()).resolves.toMatchObject({ kind: "verified" });
      expect(() => process.kill(grandchild, 0)).toThrow();
    } finally {
      await child.stop();
    }
  });

  it("passes through target stdio and explicit cwd without unrelated host environment", async () => {
    vi.stubEnv("AVE_EXACT_IMAGE_PRIVATE_CANARY", "private");
    try {
      const child = await startWindowsExactImage({
        signal: new AbortController().signal,
        create: () => request(["-e", `
          process.stdin.once("data", value => {
            const { fstatSync } = require("node:fs");
            const privateDescriptors = [3, 4, 5].filter(fd => {
              try { fstatSync(fd); return true; } catch { return false; }
            });
            process.stdout.write(JSON.stringify({ cwd: process.cwd(), value: String(value), privateDescriptors,
              canary: process.env.AVE_EXACT_IMAGE_PRIVATE_CANARY ?? null }));
          });
        `]),
        assertResume: () => {},
      });
      try {
        const message = once(child.stdout, "data");
        child.stdin.end("target-pipe");
        const [data] = await message;
        expect(JSON.parse(String(data))).toEqual({ cwd, value: "target-pipe", privateDescriptors: [], canary: null });
        await expect(child.exit).resolves.toEqual({ kind: "verified", code: 0 });
      } finally {
        await child.stop();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("disposes a suspended child when live authorization is revoked before resume", async () => {
    let called = false;
    const marker = join(cwd, "resumed");
    await expect(startWindowsExactImage({
      signal: new AbortController().signal,
      create: () => request(["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker]),
      assertResume: () => { called = true; throw new Error("revoked"); },
    })).rejects.toThrow(/refused/u);
    expect(called).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});
