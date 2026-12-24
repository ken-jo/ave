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

function exerciseAppImageRelaunch(t, shutdown) {
  if (process.platform === "win32") return t.skip("requires POSIX process groups");
  const launchBudgetMs = 2_000;
  const fixtureLifetimeMs = 12_000;
  const exitsEarly = shutdown.startsWith("early-");
  const dir = mkdtempSync(join(tmpdir(), "smoke-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "launcher.cjs");
  const worker = join(dir, "worker.cjs");
  writeFileSync(launcher, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [${JSON.stringify(worker)}, String(process.pid)], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 127));
`, { mode: 0o700 });
  writeFileSync(worker, `
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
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
const shutdown = hasPreviousLock ? "graceful" : ${JSON.stringify(shutdown)};
process.on("SIGTERM", () => {
  if (shutdown !== "app") process.exit(shutdown === "nonzero" ? 7 : 0);
});
if (shutdown === "helper" || shutdown === "denied-kill" || shutdown === "early-valid") {
  const ignoreTerm = shutdown === "early-valid" ? "" : "process.on('SIGTERM', () => {});";
  const helper = spawn(process.execPath, ["-e", ignoreTerm + "setTimeout(() => process.exit(1), ${fixtureLifetimeMs})"], { stdio: "ignore" });
  writeFileSync(join(process.env.AVE_HOME, "helper.pid"), String(helper.pid));
}
const logs = join(process.env.AVE_HOME, "logs");
mkdirSync(logs, { recursive: true });
appendFileSync(join(logs, "ave-2026-12-19.log"), JSON.stringify({ pid: shutdown.endsWith("wrapper") ? Number(process.argv[2]) : process.pid, time: shutdown.endsWith("stale") ? 1 : Date.now(), msg: "boot: ready (1 tools, 0 plugins, 0 mcp)" }) + "\\n");
if (shutdown.startsWith("early-")) setTimeout(() => process.exit(0), ${launchBudgetMs});
process.stdin.resume();
// Bound the fixture lifetime even if its supervisor fails to signal it.
setTimeout(() => process.exit(1), ${fixtureLifetimeMs});
`);
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { runPackagedAppOnce } from ${JSON.stringify(entry.href)};
    const [executable, dir] = process.argv.slice(1);
    const env = { ...process.env, AVE_HOME: dir, AVE_USER_DATA_DIR: dir };
    const shutdown = ${JSON.stringify(shutdown)};
    const kill = process.kill;
    let checkAfterKill = false;
    let deniedProbe = false;
    let deniedTerm = false;
    let deniedKill = false;
    if (shutdown === "helper" || shutdown === "denied-kill") {
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 0 && checkAfterKill) {
          checkAfterKill = false;
          deniedProbe = true;
          throw Object.assign(new Error("Process group probe denied"), { code: "EPERM" });
        }
        if (pid < 0 && signal === "SIGTERM") {
          deniedTerm = true;
          throw Object.assign(new Error("Process group SIGTERM denied"), { code: "EPERM" });
        }
        if (pid < 0 && signal === "SIGKILL" && shutdown === "denied-kill") {
          deniedKill = true;
          throw Object.assign(new Error("Process group SIGKILL denied"), { code: "EPERM" });
        }
        const result = kill(pid, signal);
        if (pid < 0 && signal === "SIGKILL") checkAfterKill = true;
        return result;
      };
    }
    const firstLaunch = runPackagedAppOnce(executable, ${exitsEarly ? fixtureLifetimeMs : launchBudgetMs}, env, "first launch", "", true);
    if (shutdown === "denied-kill") {
      try {
        await assert.rejects(firstLaunch, /process group still present after SIGKILL/);
        assert.ok(deniedTerm && deniedKill);
      } finally {
        const pgid = Number(readFileSync(join(dir, "profile.lock"), "utf8"));
        kill(-pgid, "SIGKILL");
      }
    } else {
      if (shutdown.endsWith("stale") || shutdown.endsWith("wrapper")) {
        await assert.rejects(firstLaunch, /app exit status unavailable/);
      } else if (shutdown === "nonzero") {
        await assert.rejects(firstLaunch, /did not boot successfully.*code=7/);
      } else {
        await firstLaunch;
      }
      const pgid = Number(readFileSync(join(dir, "profile.lock"), "utf8"));
      process.kill = kill;
      assert.throws(() => process.kill(-pgid, 0), { code: "ESRCH" });
      if (shutdown === "helper" || shutdown === "early-valid") {
        if (shutdown === "helper") assert.ok(deniedTerm && deniedProbe);
        const pid = Number(readFileSync(join(dir, "helper.pid"), "utf8"));
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
      await runPackagedAppOnce(executable, ${launchBudgetMs}, env, "upgrade probe", "", true);
    }
  `, launcher, dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  if (["graceful", "helper", "app", "early-valid"].includes(shutdown)) {
    assert.match(result.stdout, /boot readiness confirmed \(first launch\)/u);
    assert.match(result.stdout, /AppImage group drained \(first launch\)[\s\S]+launching upgrade probe/u);
  }
  if (shutdown === "early-valid") {
    assert.match(result.stdout, /app exited cleanly \(first launch\)/u);
  } else if (exitsEarly) {
    assert.doesNotMatch(result.stdout, /boot readiness confirmed \(first launch\)/u);
  }
  if (shutdown === "app") {
    assert.match(result.stdout, /AppImage group drained \(first launch\): .*"code":null,"signal":"SIGKILL"/u);
  }
  if (shutdown === "app" || shutdown === "helper") {
    assert.match(result.stderr, /AppImage SIGKILL escalation .*"survivors":\[\]/u);
  }
  if (shutdown === "denied-kill") {
    assert.match(result.stderr, /AppImage SIGKILL escalation .*"survivors":\[\{"pid":\d+,"ppid":\d+,"comm":"[^"]+"/u);
  } else {
    assert.match(result.stdout, /boot readiness confirmed \(upgrade probe\)/u);
  }
}

test("AppImage smoke stops the wrapped process before reusing the profile", (t) => {
  exerciseAppImageRelaunch(t, "graceful");
});

test("AppImage smoke accepts a clean app exit and reaps a pipe-free helper before relaunch", (t) => {
  exerciseAppImageRelaunch(t, "helper");
});

test("AppImage smoke accepts a deadline SIGKILL after the process group drains", (t) => {
  exerciseAppImageRelaunch(t, "app");
});

test("AppImage smoke rejects the app's nonzero shutdown status", (t) => {
  exerciseAppImageRelaunch(t, "nonzero");
});

test("AppImage smoke rejects readiness recorded before this launch", (t) => {
  exerciseAppImageRelaunch(t, "stale");
});

test("AppImage smoke rejects readiness attributed to the wrapper", (t) => {
  exerciseAppImageRelaunch(t, "wrapper");
});

test("AppImage smoke rejects stale readiness on clean early exit", (t) => {
  exerciseAppImageRelaunch(t, "early-stale");
});

test("AppImage smoke rejects wrapper readiness on clean early exit", (t) => {
  exerciseAppImageRelaunch(t, "early-wrapper");
});

test("AppImage smoke accepts validated readiness on clean early exit after draining the group", (t) => {
  exerciseAppImageRelaunch(t, "early-valid");
});

test("AppImage smoke fails when group signals are denied and the group survives", (t) => {
  exerciseAppImageRelaunch(t, "denied-kill");
});

for (const drawn of [false, true]) {
  test(`packaged smoke ${drawn ? "accepts a drawn window" : "refuses a ready app whose window drew nothing"}`, (t) => {
    if (process.platform === "win32") return t.skip("requires a shebang executable");
    const dir = mkdtempSync(join(tmpdir(), "smoke-drawn-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const app = join(dir, "app.cjs");
    writeFileSync(app, `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const logs = join(process.env.AVE_HOME, "logs");
mkdirSync(logs);
const messages = ["boot: ready (1 tools, 0 plugins, 0 mcp)", "main interface loaded"${drawn ? ', "main interface drawn"' : ""}];
writeFileSync(join(logs, "ave-2026-12-24.log"), messages.map((msg) => JSON.stringify({ time: Date.now(), msg }) + "\\n").join(""));
setTimeout(() => process.exit(1), 12_000);
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { runPackagedAppOnce } from ${JSON.stringify(entry.href)};
      const [app, dir] = process.argv.slice(1);
      await runPackagedAppOnce(app, 2_000, { ...process.env, AVE_HOME: dir, AVE_USER_DATA_DIR: dir }, "first launch", "", false, true);
    `, app, dir], { encoding: "utf8" });
    assert.match(result.stdout, /boot readiness confirmed \(first launch\)/u);
    assert.equal(result.status, drawn ? 0 : 1, result.stderr);
    if (!drawn) assert.match(result.stderr, /packaged app is ready but the main window loaded its page but drew nothing/u);
  });
}
