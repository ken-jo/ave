import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Readers see either the previous complete observation or the next complete one.
export async function writeProbeJson(directory, name, value) {
  if (path.basename(name) !== name) throw new Error("Invalid probe journal name");
  const temporary = path.join(directory, `${name}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx" });
    await rename(temporary, path.join(directory, name));
  } finally { await rm(temporary, { force: true }); }
}

export function packagedMainArguments(argv) {
  const [runDirectory, mode, token, observerExecutable] = argv;
  if (argv.length !== 4 || !path.isAbsolute(runDirectory) || !["echo", "lifetime", "cancel", "plugin", "plugin-overflow", "release-gate", "substitution"].includes(mode)
    || !/^[a-f0-9]{32}$/.test(token) || !path.isAbsolute(observerExecutable ?? "") || !/\.exe$/i.test(observerExecutable)) {
    throw new Error("Invalid packaged probe arguments");
  }
  return { runDirectory, mode, token, observerExecutable };
}

// The controller must explicitly finish consuming retained process objects.
// Disconnection is a contract failure, never implicit permission to release.
export async function releasePackagedPins(command, handles, close) {
  try { await command("release"); }
  catch (cause) {
    throw new Error("Harness handle-lifetime contract failed: controller disconnected before explicit release", { cause });
  }
  const errors = [];
  for (const handle of handles) {
    try {
      if (close(handle) === false) throw new Error("Native handle close failed");
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, `Cannot close ${errors.length} packaged probe pin(s)`);
}

// The entry owns its exit status once the case and its cleanup settle. The
// write callback is a barrier for all frames queued before it, including failures.
export async function finishPackagedMain(run, output, exit) {
  let outputFailed = false;
  output.on("error", () => { outputFailed = true; });
  const code = await run();
  const flushError = await new Promise((resolve) => output.write("", resolve));
  exit(outputFailed || flushError ? 2 : code);
}
