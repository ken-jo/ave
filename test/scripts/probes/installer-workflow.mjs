import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Keep toolchain calls separate from the installer arguments on stdout.
const COMMANDS = String.raw`
  rustup() { printf '%s\n' rustup "$@" >&2; }
  cargo() { printf '%s\n' cargo "$@" >&2; }
  node() {
    if [ "$1" = -p ]; then printf '%s' "$INSTALLER_ARCH"
    else printf '%s\n' "$@"; fi
  }
`;

export function installerArguments(script, env) {
  const { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT, RUSTUP_HOME, CARGO_HOME } = process.env;
  const run = spawnSync("bash", ["-e", "-c", COMMANDS + script], {
    encoding: "utf8",
    env: { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT, RUSTUP_HOME, CARGO_HOME, ...env },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  if (env.INSTALLER_TARGET === "linux") {
    const pin = readFileSync("rust-toolchain.toml", "utf8").match(/^channel = "(\d+\.\d+\.\d+)"$/mu);
    assert.ok(pin, "Expected a pinned toolchain channel");
    assert.deepEqual(run.stderr.trim().split(/\r?\n/u), [
      "rustup", "toolchain", "install", pin[1], "--profile", "minimal", "--no-self-update",
      "--target", "x86_64-unknown-linux-gnu",
    ]);
  } else {
    assert.equal(run.stderr, "");
  }
  return run.stdout.trim().split(/\r?\n/u);
}
