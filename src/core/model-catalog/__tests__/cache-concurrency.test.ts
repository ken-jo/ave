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

function refreshInProcess(home: string, writer: "first" | "second") {
  const child = spawn(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, ["--import=tsx", fixture, home, writer], {
    cwd: repoRoot, env: tsxChildEnv({ AVE_HOME: home }), stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const checkpoint = deferred<void>();
  child.once("message", (message) => {
    if (message === "response-held") checkpoint.resolve();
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
  return { child, checkpoint: checkpoint.promise, closed };
}

it("skips a contended refresh while another process publishes the catalog", async () => {
  const home = mkdtempSync(join(tmpdir(), "catalog-shared-home-"));
  const writers: ReturnType<typeof refreshInProcess>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Catalog writers exceeded the parent deadline")), 10_000);
  });
  try {
    const run = async () => {
      const first = refreshInProcess(home, "first");
      writers.push(first);
      await Promise.race([first.checkpoint, first.closed.then((status) => {
        throw new Error(`first refresh exited before holding its response: ${status}`);
      })]);
      const second = refreshInProcess(home, "second");
      writers.push(second);
      // Release only after the second writer exits, so it exhausts the default retries.
      expect(await second.closed).toBe("skipped: refresh in progress elsewhere");
      first.child.send("release-response");
      expect(await first.closed).toBe("updated");
    };
    await Promise.race([run(), deadline]);
    expect(readFileSync(join(home, "requests.log"), "utf-8").trim().split("\n")).toHaveLength(1);
    expect(await readCurrentModelCatalog(join(home, "cache", "model-catalog"))).toMatchObject({ ok: true });
  } finally {
    clearTimeout(timer);
    for (const { child } of writers) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(writers.map(({ closed }) => closed));
    await cleanupTmpDir(home);
  }
});
