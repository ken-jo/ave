import assert from "node:assert/strict";
import { spawnWorkflow } from "./workflow-process.mjs";

const COMMANDS = String.raw`
  node() {
    if [ "$1" = -p ]; then printf '%s' "$INSTALLER_ARCH"
    else printf '%s\n' "$@"; fi
  }
`;

export function installerArguments(script, env) {
  const { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT } = process.env;
  const run = spawnWorkflow("bash", ["-e", "-c", COMMANDS + script], {
    encoding: "utf8",
    env: { PATH, TMPDIR, TEMP, TMP, AVE_TEST_TMP_ROOT, ...env },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  return run.stdout.trim().split(/\r?\n/u);
}
