import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";

// Shell startup can prepend user and system directories to the supplied PATH.
const SETUP = `
WORKFLOW_BIN="$(cd "$WORKFLOW_BIN" && pwd -P)" || exit 1
export PATH="$WORKFLOW_BIN:$PATH"
`;

// Executables also intercept "command rustup" and calls from child shells.
export function spawnWorkflow(command, args, options, expectedToolchainArgs = []) {
  const root = mkdtempSync(join(tmpdir(), "workflow-tools-"));
  try {
    const bin = join(root, "bin");
    const log = join(root, "argv");
    const rustup = join(root, "rustup");
    const cargo = join(root, "cargo");
    const home = join(root, "home");
    for (const dir of [bin, rustup, cargo, home]) mkdirSync(dir);
    writeFileSync(log, "");
    for (const tool of ["rustup", "cargo", "rustup.exe", "cargo.exe"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s\\0' ${tool} "$@" >> "$WORKFLOW_TOOL_LOG"\n`, { mode: 0o700 });
    }
    const env = { ...(options.env ?? process.env) };
    delete env.BASH_ENV;
    delete env.ENV;
    const invocation = [...args];
    if (command === "bash" || command === "/bin/bash") {
      const shellCommand = args.indexOf("-c");
      if (shellCommand >= 0) invocation[shellCommand + 1] = SETUP + args[shellCommand + 1];
      invocation.unshift("--noprofile", "--norc");
    }
    const result = spawnSync(command, invocation, {
      ...options,
      env: {
        ...env,
        PATH: [bin, env.PATH ?? env.Path].filter(Boolean).join(delimiter),
        WORKFLOW_BIN: bin.split(sep).join("/"),
        WORKFLOW_TOOL_LOG: log.split(sep).join("/"),
        HOME: home,
        RUSTUP_HOME: rustup,
        CARGO_HOME: cargo,
      },
    });
    assert.ifError(result.error);
    assert.deepEqual(readFileSync(log, "utf8").split("\0").slice(0, -1), expectedToolchainArgs);
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
