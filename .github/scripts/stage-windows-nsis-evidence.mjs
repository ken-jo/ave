import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function redactNsisLog(log, accounts) {
  // Drop the rest of a line once a path starts. Paths may contain spaces,
  // escaped separators, or diagnostic suffixes without a clear delimiter.
  const absolutePath = /(?:[a-z]:[\\/]|\\{2}|\/(?:[a-z]|[Uu]sers|tmp|home|runner|mnt|cygdrive)\/).*$/iu;
  const names = accounts.filter(Boolean).sort((a, b) => b.length - a.length);
  const accountPattern = names.length ? new RegExp(names.map(RegExp.escape).join("|"), "giu") : null;
  return log.split(/\r?\n/u).map(line => {
    const pathRedacted = line.replace(absolutePath, "[path]");
    return accountPattern ? pathRedacted.replace(accountPattern, "[account]") : pathRedacted;
  }).join("\n");
}

async function readLog(path) {
  try {
    if (!(await lstat(path)).isFile()) return "";
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function aclFacts(smokeLog, accounts) {
  return smokeLog.split(/\r?\n/u).flatMap(line => {
    if (!line.startsWith("{")) return [];
    try {
      const { relativePath, attributes, ownerSid, sddl } = JSON.parse(line);
      if (typeof relativePath !== "string" || typeof attributes !== "string" ||
          typeof ownerSid !== "string" || typeof sddl !== "string") return [];
      return [{
        relativePath: redactNsisLog(relativePath, accounts),
        attributes: redactNsisLog(attributes, accounts),
        ownerSid: redactNsisLog(ownerSid, accounts),
        sddl: redactNsisLog(sddl, accounts),
      }];
    } catch (error) {
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

async function stageEvidence() {
  const temp = process.env.RUNNER_TEMP;
  const raw = join(temp, "ave-nsis-evidence");
  const staged = join(temp, "ave-nsis-upload");
  const accounts = [process.env.USERNAME, process.env.USER, userInfo().username];
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, "steps.json"), JSON.stringify({
    build: process.env.BUILD_OUTCOME,
    smoke: process.env.SMOKE_OUTCOME,
    smokeExit: process.env.SMOKE_EXIT || null,
  }, null, 2));

  const smokeLog = await readLog(join(raw, "smoke.log"));
  await writeFile(join(staged, "acl.json"), JSON.stringify(aclFacts(smokeLog, accounts), null, 2));
  await writeFile(join(staged, "smoke.redacted.log"), redactNsisLog(smokeLog, accounts));
  const buildLog = await readLog(join(raw, "build.log"));
  await writeFile(join(staged, "build.redacted.log"), redactNsisLog(buildLog, accounts));

  let logNumber = 0;
  for (const profile of await readdir(temp, { withFileTypes: true })) {
    if (!profile.isDirectory() || !profile.name.startsWith("ave-nsis-profile-")) continue;
    const logs = join(temp, profile.name, "ave-home", "logs");
    let entries;
    try {
      if (!(await lstat(join(logs, ".."))).isDirectory() || !(await lstat(logs)).isDirectory()) continue;
      entries = await readdir(logs, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const log = await readLog(join(logs, entry.name));
      await writeFile(join(staged, `app-${++logNumber}.redacted.log`), redactNsisLog(log, accounts));
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await stageEvidence();
}
