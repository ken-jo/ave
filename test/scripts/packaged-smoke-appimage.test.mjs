import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("AppImage smoke stops the wrapped process before reusing the profile", (t) => {
  if (process.platform === "win32") return t.skip("requires POSIX process groups");
  const dir = mkdtempSync(join(tmpdir(), "smoke-wrapper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "launcher.cjs");
  const worker = join(dir, "worker.cjs");
  writeFileSync(launcher, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, [${JSON.stringify(worker)}], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
`, { mode: 0o700 });
  writeFileSync(worker, `
const { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const lock = join(process.env.AVE_HOME, "profile.lock");
if (existsSync(lock)) process.exit(0);
writeFileSync(lock, "");
process.on("SIGTERM", () => {
  rmSync(lock);
  process.exit(0);
});
const logs = join(process.env.AVE_HOME, "logs");
mkdirSync(logs, { recursive: true });
appendFileSync(join(logs, "ave-2026-12-19.log"), JSON.stringify({ time: Date.now(), msg: "boot: ready (1 tools, 0 plugins, 0 mcp)" }) + "\\n");
process.stdin.resume();
// Bound the fixture lifetime even if its supervisor fails to signal it.
setTimeout(() => process.exit(1), 12_000);
`);
  const entry = new URL("../../scripts/smoke-packaged-app.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { runPackagedAppOnce } from ${JSON.stringify(entry)};
    const [executable, dir] = process.argv.slice(1);
    const env = { ...process.env, AVE_HOME: dir, AVE_USER_DATA_DIR: dir };
    await runPackagedAppOnce(executable, 2_000, env, "first launch", "", true);
    await runPackagedAppOnce(executable, 2_000, env, "upgrade probe", "", true);
  `, launcher, dir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /boot readiness confirmed \(first launch\)/u);
  assert.match(result.stdout, /boot readiness confirmed \(upgrade probe\)/u);
});
