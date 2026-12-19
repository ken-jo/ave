import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = new URL("../../scripts/smoke-packaged-app.mjs", import.meta.url);

test("the packaged smoke CLI runs through a symlink", (t) => {
  if (process.platform === "win32") return t.skip("requires symlink privileges");
  const dir = mkdtempSync(join(tmpdir(), "smoke-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const alias = join(dir, "smoke.mjs");
  symlinkSync(fileURLToPath(entry), alias);
  const result = spawnSync(process.execPath, [alias, "--invalid"], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\[packaged-smoke\] FAILED: Unknown argument: --invalid/iu);
});

function exerciseAppImageRelaunch(t, ignoresTerm) {
  if (process.platform === "win32") return t.skip("requires POSIX process groups");
  const dir = mkdtempSync(join(tmpdir(), "smoke-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "launcher.cjs");
  const worker = join(dir, "worker.cjs");
  writeFileSync(launcher, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [${JSON.stringify(worker)}, String(process.pid)], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
`, { mode: 0o700 });
  writeFileSync(worker, `
const { appendFileSync, closeSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const lock = join(process.env.AVE_HOME, "profile.lock");
const hasPreviousLock = existsSync(lock);
if (hasPreviousLock) {
  try {
    process.kill(-Number(readFileSync(lock, "utf8")), 0);
    process.exit(0);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
writeFileSync(lock, process.argv[2]);
const ignoresTerm = ${ignoresTerm} && !hasPreviousLock;
if (ignoresTerm) {
  process.on("SIGTERM", () => {});
  closeSync(1);
  closeSync(2);
} else {
  process.on("SIGTERM", () => {
    rmSync(lock);
    process.exit(0);
  });
}
const logs = join(process.env.AVE_HOME, "logs");
mkdirSync(logs, { recursive: true });
appendFileSync(join(logs, "ave-2026-12-19.log"), JSON.stringify({ time: Date.now(), msg: "boot: ready (1 tools, 0 plugins, 0 mcp)" }) + "\\n");
process.stdin.resume();
// Bound the fixture lifetime even if its supervisor fails to signal it.
setTimeout(() => process.exit(1), 12_000);
`);
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { runPackagedAppOnce } from ${JSON.stringify(entry.href)};
    const [executable, dir] = process.argv.slice(1);
    const env = { ...process.env, AVE_HOME: dir, AVE_USER_DATA_DIR: dir };
    const firstLaunch = runPackagedAppOnce(executable, 2_000, env, "first launch", "", true);
    if (${ignoresTerm}) {
      await assert.rejects(firstLaunch, /AppImage process group required SIGKILL/);
      const pgid = Number(readFileSync(join(dir, "profile.lock"), "utf8"));
      assert.throws(() => process.kill(-pgid, 0), { code: "ESRCH" });
    } else {
      await firstLaunch;
    }
    await runPackagedAppOnce(executable, 2_000, env, "upgrade probe", "", true);
  `, launcher, dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  if (!ignoresTerm) assert.match(result.stdout, /boot readiness confirmed \(first launch\)/u);
  assert.match(result.stdout, /boot readiness confirmed \(upgrade probe\)/u);
}

test("AppImage smoke stops the wrapped process before reusing the profile", (t) => {
  exerciseAppImageRelaunch(t, false);
});

test("AppImage smoke kills and reaps a pipe-free descendant before profile reuse", (t) => {
  exerciseAppImageRelaunch(t, true);
});
