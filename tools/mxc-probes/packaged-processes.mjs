import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Reserved for an unexpected grandchild shutdown after its transport settles.
export const UNEXPECTED_GRANDCHILD_EXIT_CODE = 86;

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

export async function finishPackagedLifetime(owned, command, finishManaged, timeoutMs, emit) {
  const terminated = owned.completion.then(() => "exited", () => "lost");
  owned.stdout.resume(); owned.stderr.resume();
  const action = await Promise.race([command("dispose").then(() => "dispose"), terminated]);
  await owned.dispose();
  const result = await finishManaged(timeoutMs, (error) => action === "lost" && error.name === "MxcSupervisorLostError");
  if (result?.exitCode === UNEXPECTED_GRANDCHILD_EXIT_CODE) throw new Error("Lifetime grandchild exited unexpectedly");
  if (action === "lost") return;
  if (action !== "dispose" || result?.nativeKillStartedAt === undefined) throw new Error("Missing native lifetime teardown receipt");
  emit({ event: "lifetime-teardown", nativeKillStartedAt: result.nativeKillStartedAt });
}

export function confirmPackagedLifetimeDisposal(receipt, records, exitTime) {
  const startedAt = BigInt(receipt.nativeKillStartedAt);
  for (const role of ["container", "grandchild"]) {
    const pin = records.find((record) => record.role === role);
    // Windows exit times resolve the gap between queuing disposal and reaching
    // the native kill call. Equality cannot establish that the pin was live.
    if (!pin || BigInt(pin.createdAt) > startedAt || exitTime(pin.handle) <= startedAt) {
      throw new Error(`Cannot prove lifetime ${role} was live at native teardown`);
    }
  }
  return { event: "disposed", nativeKillStartedAt: receipt.nativeKillStartedAt };
}
