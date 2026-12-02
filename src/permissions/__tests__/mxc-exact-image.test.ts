import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { spawnManaged } from "../../main/managed-child-processes.js";
import * as windowsJobLauncher from "../../main/windows-job-launcher.js";
import type { MxcHeldReadEvidence } from "../mxc-held-read-evidence.js";
import { encodeMxcHeldReadRequest, readMxcNativeBytes } from "../mxc-held-read.js";
import { encodeMxcExactImageRequest } from "../mxc-exact-image-request.js";
import { startMxcExactImage } from "../mxc-exact-image-launch.js";

const FIXTURE = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind-hold-fixture.exe");
const LAUNCHER = resolve("resources", "windows-job", process.arch, "ave-job.exe");
const FAULT_LAUNCHER = resolve("resources", "windows-job", process.arch, "ave-job-policy-reader-test.exe");
const MARKER = "managed-target-ran-once";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function verdict(stream: Readable, signal: AbortSignal): Promise<[number, number, number]> {
  const reply = await readMxcNativeBytes(stream, 16, signal);
  expect(reply.subarray(0, 4).toString()).toBe("AVX1");
  return [reply.readUInt32LE(4), reply.readUInt32LE(8), reply.readUInt32LE(12)];
}

describe.skipIf(process.platform !== "win32" || !existsSync(FIXTURE) || !existsSync(LAUNCHER))("exact managed image", () => {
  it.each(["resume", "cancel-suspended", "wrong-image-id", "managed-admission", "lost-source", "native-name-mismatch", "unconfirmed-exit"] as const)("keeps target execution behind the resume gate (%s)", async (scenario) => {
    const base = await mkdtemp(join(tmpdir(), "ave-exact-image-"));
    const deadline = AbortSignal.timeout(8_000);
    const image = join(base, "fixture.exe");
    await copyFile(FIXTURE, image);
    const nonce = randomBytes(16);
    const helper = spawnManaged(FIXTURE, ["--hold-read-v1"], { stdio: ["pipe", "pipe", "ignore"] }, { label: "exact-image-test-proof" });
    const helperExit = once(helper, "exit");
    let launcher: ReturnType<typeof spawnManaged> | undefined;
    let launcherExit: ReturnType<typeof once> | undefined;
    try {
      helper.stdin?.write(encodeMxcHeldReadRequest([
        { path: image, content: false },
        { path: image, content: true },
        { path: base, content: false },
      ], nonce));
      if (helper.stdout === null || helper.pid === undefined) throw new Error("Proof could not start");
      const header = await readMxcNativeBytes(helper.stdout, 4, deadline);
      const evidence = JSON.parse((await readMxcNativeBytes(helper.stdout, header.readUInt32LE(), deadline)).toString()) as MxcHeldReadEvidence;
      const request = {
        sourcePid: helper.pid,
        held: evidence,
        image,
        args: ["--exact-image-target"],
        cwd: base,
        environment: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", AVE_TEST_EXACT_START: MARKER },
      };
      const release = async (): Promise<void> => {
        helper.stdin?.end("R");
        if (helper.stdout === null) throw new Error("Proof output was lost");
        expect((await readMxcNativeBytes(helper.stdout, 4, deadline)).readUInt32LE()).toBe(0);
        expect(await helperExit).toEqual([0, null]);
      };
      if (scenario === "managed-admission" || scenario === "unconfirmed-exit") {
        configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
        if (scenario === "unconfirmed-exit") {
          expect(existsSync(FAULT_LAUNCHER)).toBe(true);
          vi.spyOn(windowsJobLauncher, "resolveWindowsJobLauncher").mockReturnValue(FAULT_LAUNCHER);
          vi.stubEnv("AVE_TEST_POLICY_FAULT", "unconfirmed exact exit");
        }
        const phases: string[] = [];
        const disposeLease = vi.fn(release);
        const target = await startMxcExactImage({
          signal: deadline,
          create: () => { phases.push("create"); return request; },
          assertResume: () => { phases.push("resume"); },
          release: disposeLease,
        });
        let output = "";
        target.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        const stdoutEnded = once(target.stdout, "end");
        const exit = await target.exit;
        await stdoutEnded;
        expect(phases).toEqual(["create", "resume"]);
        expect(target.pid).toBeGreaterThan(0);
        expect(output.trim()).toBe(MARKER);
        if (scenario === "unconfirmed-exit") {
          expect(exit).toEqual({ kind: "unconfirmed" });
          expect(await target.stop()).toBe(exit);
          expect(disposeLease).not.toHaveBeenCalled();
          await release();
        } else {
          expect(exit).toEqual({ kind: "verified", code: 0 });
          expect(disposeLease).toHaveBeenCalledOnce();
        }
        return;
      }
      const mismatch = scenario === "native-name-mismatch";
      if (mismatch) expect(existsSync(FAULT_LAUNCHER)).toBe(true);
      launcher = spawnManaged(mismatch ? FAULT_LAUNCHER : LAUNCHER, ["--hold-exact-image-v1"], {
        stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
        ...(mismatch ? { env: { ...process.env, AVE_TEST_POLICY_FAULT: "native name mismatch" } } : {}),
      },
        { label: "exact-image-test-launch" });
      launcherExit = once(launcher, "close");
      const streams: readonly unknown[] = launcher.stdio;
      const report = streams[4] as Duplex;
      const control = streams[5] as Duplex;
      let output = "";
      launcher.stdout?.on("data", (bytes: Buffer) => { output += bytes.toString(); });
      expect(await verdict(report, deadline)).toEqual([1, 0, 0]);
      const create = encodeMxcExactImageRequest(scenario === "wrong-image-id" ? {
        ...request,
        held: { ...evidence, paths: evidence.paths.map((path, index) => index !== 1 ? path : {
          ...path,
          rows: path.rows.map((row, position) => position !== path.rows.length - 1 ? row : {
            ...row, facts: { ...row.facts, fileId: `0x${"f".repeat(32)}` },
          }),
        }) },
      } : request);
      control.write(create);
      if (scenario === "wrong-image-id") {
        expect(await verdict(report, deadline)).toEqual([4, 0, 125]);
      } else if (mismatch) {
        const [status, pid, code] = await verdict(report, deadline);
        expect([status, code]).toEqual([4, 125]);
        expect(pid).toBeGreaterThan(0);
      } else {
        const [status, pid] = await verdict(report, deadline);
        expect(status).toBe(2);
        expect(pid).toBeGreaterThan(0);
        expect(output).toBe("");
        if (scenario === "resume") {
          control.write("AVR1");
          expect(await verdict(report, deadline)).toEqual([3, pid, 0]);
          expect(await verdict(report, deadline)).toEqual([4, pid, 0]);
        } else if (scenario === "lost-source") {
          await release();
          control.write("AVR1");
          expect(await verdict(report, deadline)).toEqual([4, pid, 125]);
        } else {
          launcher.stdin?.end();
          expect(await verdict(report, deadline)).toEqual([4, pid, 125]);
        }
      }
      await launcherExit;
      expect(output.trim()).toBe(scenario === "resume" ? MARKER : "");
      if (scenario !== "lost-source") await release();
    } finally {
      launcher?.stdin?.destroy();
      helper.stdin?.destroy();
      if (launcher?.exitCode === null) launcher.kill();
      if (helper.exitCode === null) helper.kill();
      await Promise.allSettled([launcherExit, helperExit]);
      await unlink(image);
      await rmdir(base);
    }
  }, 12_000);
});
