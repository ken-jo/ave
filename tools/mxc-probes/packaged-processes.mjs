import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Reserved for a lifetime fixture failure before it enters its permanent wait.
export const LIFETIME_FIXTURE_FAILURE_EXIT_CODE = 86;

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
  if (argv.length !== 4 || !path.isAbsolute(runDirectory) || !["echo", "lifetime", "wrapped-lifetime", "cancel", "plugin", "plugin-overflow", "holder-boundary", "substitution"].includes(mode)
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

export async function finishPackagedLifetime(owned, command, finishManaged, timeoutMs, emit, allowNormalExit = false) {
  const terminated = owned.completion.then(() => "exited", () => "lost");
  owned.stdout.resume(); owned.stderr.resume();
  const action = await Promise.race([command("dispose").then(() => "dispose"), terminated]);
  await owned.dispose();
  const result = await finishManaged(timeoutMs, (error) => action === "lost" && error.name === "MxcSupervisorLostError");
  if (result?.exitCode === LIFETIME_FIXTURE_FAILURE_EXIT_CODE) throw new Error("Lifetime grandchild exited unexpectedly");
  if (action === "lost") return;
  if (allowNormalExit && action === "exited" && result?.exitCode === 37) {
    emit({ event: "lifetime-completion", exitCode: result.exitCode });
    return;
  }
  if (action !== "dispose" || !Number.isInteger(result?.exitCode)) throw new Error("Missing native lifetime teardown receipt");
  emit({ event: "lifetime-teardown", exitCode: result.exitCode });
}

export function assertPackagedLifetimePinsLive(native, records) {
  return records.map(({ role, handle }) => {
    const state = native.wait(handle, 0);
    if (state === 0) throw new Error(`Lifetime ${role} exited before the lifetime action`);
    if (state !== 258) throw new Error(`Cannot verify lifetime ${role} before the lifetime action`);
    return true;
  });
}

export async function observePackagedLifetimeAction(native, run, performAction) {
  const liveBeforeAction = assertPackagedLifetimePinsLive(native, run.records);
  const observation = await performAction();
  return { ...observation, liveBeforeAction, passed: observation.passed && observation.processDeathVerified };
}

export function packagedLifetimeHeldRoles(mode) {
  return [mode === "wrapped-lifetime" ? "workload" : "container", "grandchild"];
}

export function confirmPackagedLifetimeDisposal(receipt, records, heldRoles, hold, native) {
  if (!hold || native.wait(hold.handle, 0) !== 258) return { inconclusive: "Lifetime hold was not retained unsignaled" };
  if (receipt?.event !== "lifetime-teardown" || !Number.isInteger(receipt.exitCode)
    || (receipt.exitCode >>> 0) === 0 || receipt.exitCode === LIFETIME_FIXTURE_FAILURE_EXIT_CODE) {
    return { inconclusive: "Missing a usable native lifetime teardown status" };
  }
  const exitCode = receipt.exitCode >>> 0;
  for (const role of heldRoles) {
    const pin = records.find((record) => record.role === role);
    // The held event gives neither fixture a normal way to exit. Reject a
    // contradictory kernel status even if the parent never reported the exit.
    if (!pin || !hold.armed.has(pin.handle) || native.wait(pin.handle, 0) !== 0) {
      return { inconclusive: `Missing held and signaled lifetime ${role} pin` };
    }
    try {
      if (native.exitCode(pin.handle) !== exitCode) return { inconclusive: `Lifetime ${role} exit status differs from native teardown` };
    } catch (error) {
      return { inconclusive: `Cannot read lifetime ${role} exit status: ${error.message}` };
    }
  }
  return { event: "disposed", exitCode };
}
