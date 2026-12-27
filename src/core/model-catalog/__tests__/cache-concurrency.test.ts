import { tsxChildEnv } from "../../../__tests__/support/tsx-child-env.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readCurrentModelCatalog } from "../cache.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "refresh-process.ts");
const repoRoot = resolve(here, "../../../..");

function refreshInProcess(home: string, writer: "first" | "second", signal: AbortSignal) {
  const child = spawn(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, ["--import=tsx", fixture, home, writer], {
    cwd: repoRoot, env: tsxChildEnv({ AVE_HOME: home }), stdio: ["ignore", "pipe", "pipe", "ipc"],
    signal, killSignal: "SIGKILL",
  });
  const checkpoints = { ready: deferred<void>(), "response-held": deferred<void>() };
  child.on("message", (message) => {
    if (message === "ready" || message === "response-held") checkpoints[message].resolve();
  });
  let stdout = "";
  let stderr = "";
  let processError: Error | undefined;
  child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const closed = new Promise<string>((resolveExit, reject) => {
    child.once("error", (error) => { processError = error; });
    child.once("close", (code, signal) => {
      if (processError) reject(processError);
      else if (code !== 0) reject(new Error(`${writer} refresh writer exited ${signal ?? code}: ${stderr}`));
      else resolveExit(stdout.trim());
    });
  });
  const reaches = (checkpoint: keyof typeof checkpoints) => Promise.race([checkpoints[checkpoint].promise, closed.then((status) => {
    throw new Error(`${writer} refresh exited before ${checkpoint}: ${status}`);
  })]);
  return { child, reaches, closed };
}

it("skips a contended refresh while another process publishes the catalog", async ({ signal }) => {
  const home = mkdtempSync(join(tmpdir(), "catalog-shared-home-"));
  const first = refreshInProcess(home, "first", signal);
  const second = refreshInProcess(home, "second", signal);
  const writers = [first, second];
  try {
    await Promise.all([first.reaches("ready"), second.reaches("ready")]);
    first.child.send("refresh");
    await first.reaches("response-held");
    second.child.send("refresh");
    // Release only after the second writer exits, so it exhausts the default retries.
    expect(await second.closed).toBe("skipped: refresh in progress elsewhere");
    first.child.send("release-response");
    expect(await first.closed).toBe("updated");
    expect(readFileSync(join(home, "requests.log"), "utf-8").trim().split("\n")).toHaveLength(1);
    expect(await readCurrentModelCatalog(join(home, "cache", "model-catalog"))).toMatchObject({ ok: true });
  } finally {
    for (const { child } of writers) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(writers.map(({ closed }) => closed));
    await cleanupTmpDir(home);
  }
});
