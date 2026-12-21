import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnWorkflow } from "./workflow-process.mjs";

const COMMANDS = String.raw`
  node() {
    if [ "$1" = -p ]; then printf '%s' "$INSTALLER_ARCH"
    else printf '%s\n' "$@"; fi
  }
`;

export function installerArguments(script, env) {
  const { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT } = process.env;
  const expected = [];
  if (env.INSTALLER_TARGET === "linux") {
    const pin = readFileSync("rust-toolchain.toml", "utf8").match(/^channel = "(\d+\.\d+\.\d+)"$/mu);
    assert.ok(pin, "Expected a pinned toolchain channel");
    expected.push(
      "rustup", "toolchain", "install", pin[1], "--profile", "minimal", "--no-self-update",
      "--target", "x86_64-unknown-linux-gnu",
    );
  }
  const run = spawnWorkflow("bash", ["-e", "-c", COMMANDS + script], {
    encoding: "utf8",
    env: { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT, ...env },
  }, expected);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  return run.stdout.trim().split(/\r?\n/u);
}
