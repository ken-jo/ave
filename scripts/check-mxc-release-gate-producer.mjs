// Checks the Actions run a verified installer build takes its release-gate record artifact from: it must be a completed,
// successful run of the native-verify workflow in this repository, at this build's commit. Input: the run as the REST API
// returns it. The check writes nothing.
// Usage: node scripts/check-mxc-release-gate-producer.mjs --run <run.json> --run-id <id> --repository <owner/name> --head-sha <sha>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MXC_RELEASE_GATE_PRODUCER_WORKFLOW = ".github/workflows/mxc-native-verify.yml";

export function checkMxcReleaseGateProducer(run, { runId, repository, headSha, workflow = MXC_RELEASE_GATE_PRODUCER_WORKFLOW }) {
  const refuse = (why) => { throw new Error(`Release-gate producer run ${runId} refused: ${why}`); };
  if (run === null || typeof run !== "object" || Array.isArray(run)) refuse("not a workflow run");
  if (run.id !== Number(runId)) refuse("another run");
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository) refuse("another repository");
  if (run.path !== workflow) refuse(`another workflow (${String(run.path)})`);
  if (run.event !== "workflow_dispatch") refuse("not a dispatch run");
  if (run.status !== "completed" || run.conclusion !== "success") refuse("not a successful completed run");
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/u.test(headSha) || run.head_sha !== headSha) refuse("another commit");
  return { runId: run.id, headSha };
}

const USAGE = "Usage: check-mxc-release-gate-producer.mjs --run <run.json> --run-id <id> --repository <owner/name> --head-sha <sha>";

export function parseArguments(argv) {
  if (argv.length !== 8 || argv[0] !== "--run" || argv[2] !== "--run-id" || argv[4] !== "--repository" || argv[6] !== "--head-sha"
      || !/^[0-9]+$/u.test(argv[3])) throw new Error(USAGE);
  return { file: argv[1], runId: argv[3], repository: argv[5], headSha: argv[7] };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { file, ...expected } = parseArguments(process.argv.slice(2));
    checkMxcReleaseGateProducer(JSON.parse(readFileSync(file, "utf8")), expected);
    process.stdout.write(`release gate: producer run ${expected.runId} is ${MXC_RELEASE_GATE_PRODUCER_WORKFLOW} at ${expected.headSha}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
