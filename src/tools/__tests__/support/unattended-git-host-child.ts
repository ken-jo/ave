// A made-up host: it runs one push as Ave does, without the isolation, and stops for good at the named isolated command until it is killed.
import { spawnSync } from "node:child_process";
import { appOwnedSandboxHomeRoot } from "../../../permissions/os-sandbox.js";
import { runUnattendedGitLine } from "../../unattended-git.js";

const [project = "", stopAt = ""] = process.argv.slice(2);
process.send?.({ homes: appOwnedSandboxHomeRoot() });
const result = await runUnattendedGitLine(
  { kind: "remote", folders: [], step: { kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: true, dryRun: false, skipsHook: false } },
  {
    cwd: project, dialect: "bash", timeoutMs: 60_000, signal: undefined, folderViolation: () => null, isolatedCanWrite: () => false,
    work: { runBegan: Date.now(), addressRule: async () => undefined },
    execute: async (command, folder) => {
      const at = command.includes("git fetch") || command.includes("git 'fetch'") ? "handover" : "hook";
      process.send?.({ at });
      if (at === stopAt) await new Promise(() => setInterval(() => undefined, 1_000));
      const { status, stdout, stderr } = spawnSync("bash", ["-c", command], { cwd: folder, encoding: "utf8" });
      return { output: `${stdout}${stderr}`, isError: status !== 0, metadata: { returncode: status ?? 1 } };
    },
  });
process.send?.({ output: result.output, ok: !result.isError });
process.disconnect?.();
