import { spawn } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { machine, tmpdir, release } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { armLifetimeHold, lifetimeFixtureTargets, openPackagedObserver } from "./packaged-observer.mjs";
import { assertPackagedLifetimePinsLive, confirmPackagedLifetimeDisposal, observePackagedLifetimeAction, packagedLifetimeHeldRoles, writeProbeJson } from "./packaged-processes.mjs";
import { fixtureAnchor, holderProcessRole, observeProcessDeath, pinnedRolesLive, pinRuntimeProcesses, retainProcessIdentity, unaccountedHolderRoles } from "./process-lifecycle.mjs";
import { loadBudgets, safeEnvironment } from "./probe-common.mjs";
import { observePackagedChild } from "./packaged-child.mjs";
import { cancellationObservation, duplicateObservedContainer, exactOwnedPath, expectedSupervisorLossPassed, failedPackagedObservation, finalizePackagedObservation, ownerHandleObservationPassed, packagedObservation, packagedProbeOptions, pinnedProcessIdentity, plantedDllObservation, removeLink, stdioObservation, terminatePinnedProcess } from "./packaged-protocol.mjs";
import { assertOrdinaryTree, copyPackagedTree } from "./packaged-filesystem.mjs";
import { measureMxcPackagedPayload } from "./packaged-payload.mjs";
import { cleanDiagnosticExit, HOLDER_BOUNDARY_HOLDER_ROLES, holderBoundaryPlan, holderBoundaryRows, row13Topology } from "./packaged-holder-boundary.mjs";
import { calibrationListener, destinationControls, lanAddress, openGateServers, otherListenerControl, startListenerSampler, substitutePath } from "./packaged-holder-boundary-host.mjs";
import { rawSocketAttempt, tcpAttempt } from "./packaged-holder-boundary-holder.mjs";
import { HOLDER_BOUNDARY_FIELDS, HOLDER_BOUNDARY_PROBE, HOLDER_BOUNDARY_ROWS } from "./packaged-observations.mjs";

// Longer than any expected gap between listener samples; the row measures the actual gaps against it.
const CALIBRATION_MS = 3000;

function imageKey(file) { return path.win32.normalize(file).toLowerCase(); }
function isWrappedHolder(mode, holder) {
  return mode.startsWith("plugin") || mode === "wrapped-lifetime"
    || (mode === "holder-boundary" && (holder === "a" || holder === "b"));
}

function jsonChild(observation, executable, entry, directory, mode, token, budgets, observerExecutable) {
  const child = spawn(executable, [entry, directory, mode, token, observerExecutable], { cwd: directory, env: safeEnvironment(directory), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  if (child.pid !== undefined) observation.spawned = true;
  child.once("spawn", () => { observation.spawned = true; });
  return { ...observePackagedChild(child, budgets), records: [], unverifiedProcesses: [], directory, mode, token };
}

async function main(result) {
  if (process.platform !== "win32" || !/^(x64|arm64)$/u.test(process.arch)) return { ...result, verdict: "unavailable", reason: "Run from a standard-user interactive Windows desktop session on a supported architecture" };
  const { executable, driver } = packagedProbeOptions(process.argv.slice(2));
  const original = path.resolve(executable);
  const originalEntry = await lstat(original, { bigint: true });
  if (!originalEntry.isFile() || originalEntry.isSymbolicLink()) throw new Error("Verification requires an ordinary installed executable");
  let native, sessionId, elevated;
  try {
    native = openPackagedObserver(original);
    sessionId = native.session(); elevated = native.elevated();
    if (driver) {
      if (!["x86_64", "amd64"].includes(machine().toLowerCase()) || !sessionId || elevated || !native.interactiveDesktop()) {
        throw new Error("Native x64 standard-user interactive desktop required");
      }
      if (native.probeImageReplacementAccess(original).some(({ statuses }) => Object.values(statuses).some((status) => status !== 5))) {
        throw new Error("Install image and ancestor write protection could not be established");
      }
      await assertOrdinaryTree(path.dirname(original), native.assertProtectedInstallEntry);
    }
  } catch (error) {
    if (!driver) throw error;
    return { ...result, verdict: "unavailable", reason: error.message };
  }
  if (elevated) return { ...result, verdict: "unavailable", elevated, standardUser: false, reason: "Use a standard-user non-elevated session" };
  if (sessionId === 0) return { ...result, verdict: "unavailable", reason: "Interactive desktop session required" };
  const originalImageChain = native.measureImageChain(original);
  const candidate = await measureMxcPackagedPayload(path.join(path.dirname(original), "resources"), process.arch);
  const budgets = await loadBudgets();
  const root = await mkdtemp(path.join(tmpdir(), "ave-mxc-packaged-"));
  const copyRoot = exactOwnedPath(root, path.join(root, "app"));
  result.temp = root;
  result.runtime = { original, sha256: createHash("sha256").update(await readFile(original)).digest("hex"), node: process.versions.node, arch: process.arch, windowsRelease: release(), sessionId, elevated, standardUser: !elevated };
  let cleanupVerified = true;
  const processes = [];
  const accountPins = (run) => {
    const owner = run.records.find((record) => record.role === "main");
    for (const pin of run.frames) {
      if (pin.event !== "container-pinned" && pin.event !== "supervisor-pinned") continue;
      const kind = pin.event === "container-pinned" ? "container" : "supervisor";
      const role = holderProcessRole(kind, pin.holder);
      const matches = (record) => record.role === role && record.pid === pin.pid && record.createdAt === pin.createdAt;
      if (run.records.some(matches) || run.unverifiedProcesses.some(matches)) continue;
      try {
        if (!owner) throw new Error("No independently pinned main for process transfer");
        const expected = kind === "container" && isWrappedHolder(run.mode, pin.holder)
          ? path.join(path.dirname(run.executable), "resources", "windows-job", process.arch, "ave-job.exe") : run.executable;
        if ((kind === "supervisor" || run.mode !== "substitution") && imageKey(pin.imagePath) !== imageKey(expected)) {
          throw new Error("Measured process image mismatch");
        }
        const record = duplicateObservedContainer(native, owner.handle, pin, BigInt(owner.createdAt));
        const candidate = { ...record, role, ...(pin.mappedImage && { mappedImage: pin.mappedImage }) };
        try { retainProcessIdentity(native, run.records, candidate); }
        catch (error) { native.close(candidate.handle); throw error; }
      } catch (error) {
        run.unverifiedProcesses.push({ role, pid: pin.pid, createdAt: pin.createdAt, reason: error.message });
      }
    }
  };
  try {
    await copyPackagedTree(path.dirname(original), copyRoot);
    // Only the planted-DLL case runs from the mutable copy.
    const copyBefore = await measureMxcPackagedPayload(path.join(copyRoot, "resources"), process.arch);
    result.payload = candidate;
    const copiedExecutable = await realpath(path.join(copyRoot, path.basename(original)));
    const addRecord = (run, role, pid, handle, pinTime) => {
      const identity = pinnedProcessIdentity(native, handle, pid, pinTime && { ...pinTime, expectedImagePath: run.executable });
      if (imageKey(identity.imagePath) !== imageKey(run.executable) || identity.createdAt < run.launchedAfter
        || (pinTime && (identity.createdAt.toString() !== pinTime.createdAt || imageKey(identity.imagePath) !== imageKey(pinTime.imagePath)))) {
        throw new Error("Measured process identity mismatch");
      }
      const record = { role, pid, handle, createdAt: identity.createdAt.toString(), imagePath: identity.imagePath,
        ...(identity.identityEvidence ? { identityEvidence: identity.identityEvidence, imageQueryErrorCode: identity.imageQueryErrorCode } : {}) };
      return retainProcessIdentity(native, run.records, record);
    };
    const fixtureFiles = async (directory) => {
      await copyFile(new URL("./packaged-fixture.mjs", import.meta.url), path.join(directory, "fixture.mjs"));
      await copyFile(new URL("./packaged-processes.mjs", import.meta.url), path.join(directory, "packaged-processes.mjs"));
      await copyFile(new URL("./process-lifecycle.mjs", import.meta.url), path.join(directory, "process-lifecycle.mjs"));
    };
    const launch = async (name, mode, prepare, executable = original) => {
      const directory = exactOwnedPath(root, path.join(root, name)); await mkdir(directory);
      await fixtureFiles(directory);
      if (prepare) await prepare(directory);
      if (mode.startsWith("plugin")) {
        await copyFile(new URL("./plugin-stream-fixture.mjs", import.meta.url), path.join(directory, "plugin.mjs"));
        await copyFile(new URL("./plugin-stream-payload.mjs", import.meta.url), path.join(directory, "plugin-stream-payload.mjs"));
      }
      const launchedAfter = native.now();
      const entry = driver ?? path.join(path.dirname(executable), "resources/app.asar/dist/src/main/mxc-packaged-probe.js");
      const run = jsonChild(result, executable, entry, directory, mode, randomBytes(16).toString("hex"), budgets, original);
      run.executable = executable;
      run.launchedAfter = launchedAfter; processes.push(run);
      await run.waitFor((frame) => frame.event === "main-ready");
      const [handle] = await pinRuntimeProcesses(native, [run.child.pid], launchedAfter, run.executable, async () => {
        const nonce = randomUUID(); run.send({ action: "owner-challenge", nonce });
        await run.waitFor((frame) => frame.event === "owner-confirmed" && frame.pid === run.child.pid && frame.nonce === nonce);
      }, native.openForTransfer);
      try { addRecord(run, "main", run.child.pid, handle); }
      catch (error) { native.close(handle); throw error; }
      const preflight = Boolean(driver && name === "stdio");
      run.send({ action: "begin", preflight });
      // The diagnostic main pins this process synchronously in the public spawn
      // callback and retains it even if startup rejection made it exit already.
      const supervisor = await run.waitFor((frame) => (preflight && frame.event === "qualification-unavailable")
        || (frame.event === "supervisor-pinned" && frame.holder === (mode === "holder-boundary" ? "a" : undefined)), true);
      if (supervisor.event === "qualification-unavailable") {
        run.qualificationFailure = supervisor.reason;
        return run;
      }
      const supervisorHandle = native.duplicateProcessHandle(handle, supervisor.handle);
      try {
        addRecord(run, "supervisor", supervisor.pid, supervisorHandle, supervisor);
      } catch (error) {
        native.close(supervisorHandle); throw error;
      }
      return run;
    };
    const journal = async (run, name, wait, directory = run.directory) => {
      const until = Date.now() + (wait ? budgets.windowsAclHostStartupMs : 0);
      do {
        try {
          const value = JSON.parse(await readFile(path.join(directory, name), "utf8"));
          if (value.token !== run.token || (name !== "grant-control.json" && (!Number.isInteger(value.pid) || value.pid <= 0))) throw new Error("Invalid fixture identity journal");
          return value;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!wait) return null;
        await pause(Math.min(budgets.processGroupPollMs, 50));
      } while (Date.now() < until);
      throw new Error("Fixture identity journal deadline exceeded");
    };
    const pinFixtures = async (run, includeGrandchild, wait = true, directory = run.directory, suffix = "") => {
      accountPins(run);
      const wrapped = isWrappedHolder(run.mode, suffix ? suffix.slice(1) : run.mode === "holder-boundary" ? "a" : undefined);
      const entries = [await journal(run, "process.json", wait, directory)];
      if (includeGrandchild) entries.push(await journal(run, "grandchild.json", wait, directory));
      for (let index = 0; index < entries.length; index++) {
        const kind = index ? "grandchild" : wrapped ? "workload" : "container";
        const value = entries[index], role = kind + suffix;
        if (!value) { run.unverifiedProcesses.push({ role, reason: "No independently observable fixture identity before native teardown" }); continue; }
        const anchor = wrapped
          ? run.records.find((record) => record.role === (index ? "workload" : "container") + suffix)
          : fixtureAnchor(run.records, kind, suffix);
        if (!anchor) { run.unverifiedProcesses.push({ role, pid: value.pid, reason: "No retained process bounds this fixture's creation" }); continue; }
        try {
          const challengedHandles = run.lifetimeFixtureHandles;
          const [handle] = await pinRuntimeProcesses(native, [value.pid], BigInt(anchor.createdAt), run.executable, async () => {
            const nonce = randomUUID(); await writeProbeJson(directory, `challenge-${value.pid}.json`, { nonce });
            const until = Date.now() + budgets.windowsAclHostStartupMs;
            while (Date.now() < until) {
              try {
                const ack = JSON.parse(await readFile(path.join(directory, `ack-${value.pid}.json`), "utf8"));
                if (ack.token === run.token && ack.nonce === nonce && ack.pid === value.pid) return;
              } catch (error) { if (error.code !== "ENOENT") throw error; }
              await pause(Math.min(budgets.processGroupPollMs, 50));
            }
            throw new Error("Fixture liveness challenge deadline exceeded");
          }, challengedHandles ? native.openForHandleInspection : undefined);
          try {
            // Retain the direct container's transferred pin for accounting.
            if (challengedHandles && kind === "container") {
              if (!run.records.some((record) => record.role === role)) throw new Error("Missing transferred lifetime container pin");
              challengedHandles.set(role, handle);
            } else {
              const record = addRecord(run, role, value.pid, handle);
              if (record.handle === handle) challengedHandles?.set(role, handle);
            }
          }
          catch (error) { native.close(handle); throw error; }
        } catch (error) { run.unverifiedProcesses.push({ role, pid: value.pid, reason: error.message }); }
      }
      return run.unverifiedProcesses.length === 0;
    };
    const finishRun = async (run, release = true) => {
      if (release) {
        await run.waitFor((frame) => frame.event === "case-complete", true);
        accountPins(run);
        run.send({ action: "release" });
      }
      const accounting = await run.finish(() => {
        accountPins(run);
        const unverified = [...run.unverifiedProcesses, ...unaccountedHolderRoles(run.frames, run.records, run.unverifiedProcesses)];
        return observeProcessDeath(native, run.records, unverified, Math.min(budgets.processGroupPollMs, 50), budgets.windowsAclHostStartupMs);
      });
      return { ...accounting, ...run.completionDiagnostics(accounting.exit) };
    };
    const observe = async (name, operation) => {
      const before = processes.length;
      try { const observation = await operation(); result.observations.push(packagedObservation(name, observation)); }
      catch (error) {
        cleanupVerified = false;
        const run = processes.length > before ? processes.at(-1) : undefined;
        result.observations.push(packagedObservation(name, {
          ...failedPackagedObservation(error, run),
          ...(run?.failedLifetimeHold && { lifetimeHold: run.failedLifetimeHold }),
        }));
      }
    };
    await observe("packaged-stdio-bytes-eof", async () => {
      const run = await launch("stdio", "echo");
      const owned = run.qualificationFailure
        ? { event: "qualification-unavailable", reason: run.qualificationFailure }
        : await run.waitFor((frame) => frame.event === "owned" || (driver && frame.event === "qualification-unavailable"));
      if (owned.event === "qualification-unavailable") {
        const accounting = await finishRun(run);
        cleanupVerified &&= accounting.processDeathVerified && cleanDiagnosticExit(accounting.exit);
        result.qualificationFailed = true;
        result.reason = owned.reason;
        return { ...accounting, passed: false, reason: owned.reason };
      }
      const containerObservationComplete = await pinFixtures(run, false);
      if (!containerObservationComplete) throw new Error("Cannot independently pin stdio container");
      await writeProbeJson(run.directory, "go.json", {}); run.send({ action: "run" });
      const stdio = stdioObservation(await run.waitFor((frame) => frame.event === "stdio"));
      const accounting = await finishRun(run);
      return { ...stdio, ...accounting, containerObservationComplete, diagnostics: owned.diagnostics,
        passed: stdio.passed && accounting.processDeathVerified && cleanDiagnosticExit(accounting.exit)
          && ["mxc_ffi.dll", "koffi.node"].every((name) => owned.diagnostics.nativeModules.some((file) => path.basename(file).toLowerCase() === name)) };
    });
    if (driver && result.observations[0]?.passed !== true) {
      result.reason ??= "Exact-request MXC preflight and stdio control did not complete";
      return result;
    }
    // The real plugin child's listener ownership across its whole run feeds the no-worker-port row.
    let workerPorts;
    for (const mode of ["plugin", "plugin-overflow"]) {
      await observe(`packaged-${mode}-streams`, async () => {
        const sampler = mode === "plugin" ? startListenerSampler() : undefined;
        try {
          await sampler?.first();
          await pause(1);
          const start = Date.now();
          const run = await launch(mode, mode);
          const owned = await run.waitFor((frame) => frame.event === "owned");
          if (!(await pinFixtures(run, false))) throw new Error("Cannot independently pin plugin container");
          await writeProbeJson(run.directory, "go.json", {}); run.send({ action: "run" });
          const calibration = sampler && calibrationListener(CALIBRATION_MS);
          const streams = await run.waitFor((frame) => frame.event === "plugin-streams");
          const accounting = await finishRun(run);
          if (sampler) {
            // The end mark follows verified death of every retained identity; the sampler stops only after a later sample.
            const calibrated = await calibration, end = Date.now();
            const sampling = await sampler.stop(end);
            workerPorts = { marks: { start, end }, calibration: calibrated, samples: sampling.samples, mainPid: run.child.pid, mainPorts: [owned.proxyPort],
              samplerExit: sampling.exit, samplerDiagnostics: sampling.diagnostics,
              pluginExit: accounting.exit, pluginDiagnostics: accounting.childDiagnostics, processDeathVerified: accounting.processDeathVerified,
              workers: accounting.processObservations.filter((record) => record.role !== "main").map(({ role, pid, createdAt, signaled }) => ({ role, pid, createdAt, signaled })),
              unverified: accounting.unverifiedProcesses, streamsPassed: streams.passed === true };
          }
          return { ...streams, ...accounting, diagnostics: owned.diagnostics,
            passed: streams.passed === true && accounting.processDeathVerified && cleanDiagnosticExit(accounting.exit) };
        } finally { await sampler?.stop(); }
      });
    }
    await observe("wrapped-lifetime-completion", async () => {
      const run = await launch("wrapped-lifetime-completion", "wrapped-lifetime");
      await run.waitFor((frame) => frame.event === "owned");
      if (!(await pinFixtures(run, true))) throw new Error("Cannot independently pin wrapped lifetime fixtures");
      const live = pinnedRolesLive(native, run.records, ["container", "workload", "grandchild"]);
      await writeProbeJson(run.directory, "finish.json", { token: run.token });
      const completion = await run.waitFor((frame) => frame.event === "lifetime-completion");
      const accounting = await finishRun(run);
      return { ...accounting, completion, passed: live && completion.exitCode === 37
        && accounting.processDeathVerified && cleanDiagnosticExit(accounting.exit) };
    });
    for (const action of ["dispose", "main-death", "supervisor-death", "wrapped-lifetime-cancel"]) {
      await observe(action, async () => {
        const wrapped = action === "wrapped-lifetime-cancel";
        const disposing = action === "dispose" || wrapped;
        const run = await launch(action, wrapped ? "wrapped-lifetime" : "lifetime");
        const owned = await run.waitFor((frame) => frame.event === "owned");
        run.lifetimeFixtureHandles = new Map();
        if (!(await pinFixtures(run, true))) throw new Error("Cannot independently pin lifetime fixtures");
        const supervisor = run.records.find((record) => record.role === "supervisor");
        const heldRoles = packagedLifetimeHeldRoles(run.mode);
        const targets = lifetimeFixtureTargets(native, run.records, run.lifetimeFixtureHandles, heldRoles);
        const supervisorModules = native.modules(supervisor.handle);
        let inheritance;
        try { inheritance = native.observeOwnerHandle(supervisor.handle, targets.map(({ handle }) => handle), owned.diagnostics.ownerHandle); inheritance.passed = ownerHandleObservationPassed(inheritance); }
        catch (error) { inheritance = { passed: false, inconclusive: error.message }; }
        let hold;
        const lifetimeHold = { roles: heldRoles, armedPids: [], unsignaledBeforeAction: null };
        try {
          try {
            hold = native.createLifetimeHold();
            await armLifetimeHold(hold, targets,
              (pid, nonce, handle) => writeProbeJson(run.directory, `lifetime-hold-${pid}.json`, { token: run.token, nonce, handle }),
              (pid) => journal(run, `parked-${pid}.json`, true));
            if (native.wait(hold.handle, 0) !== 258) throw new Error("Lifetime hold was not retained unsignaled");
          } catch (error) {
            run.failedLifetimeHold = lifetimeHold;
            assertPackagedLifetimePinsLive(native, run.records);
            return { passed: false, lifetimeHold, inconclusive: `Cannot establish lifetime hold: ${error.message}` };
          } finally {
            lifetimeHold.armedPids = targets.filter(({ pin }) => hold?.armed.has(pin.handle)).map(({ pin }) => pin.pid);
          }
          if (action === "supervisor-death") {
            run.send({ action: "arm-supervisor-loss", token: run.token });
            await run.waitFor((frame) => frame.event === "supervisor-loss-armed" && frame.token === run.token);
          }
          return await observePackagedLifetimeAction(native, run, async () => {
            lifetimeHold.unsignaledBeforeAction = native.wait(hold.handle, 0) === 258;
            let teardown;
            if (disposing) {
              run.send({ action: "dispose" });
              teardown = await run.waitFor((frame) => frame.event === "lifetime-teardown");
            } else if (!native.terminate(run.records.find((record) => record.role === (action === "main-death" ? "main" : "supervisor")).handle, 73)) {
              throw new Error("Cannot terminate pinned measured process");
            }
            const accounting = await finishRun(run, action !== "main-death");
            const disposal = disposing ? confirmPackagedLifetimeDisposal(teardown, run.records, heldRoles, hold, native) : undefined;
            const exitedAsExpected = action === "supervisor-death"
              ? native.exitCode(supervisor.handle) === 73 && expectedSupervisorLossPassed(run.token, run.frames, accounting, inheritance)
              : cleanDiagnosticExit(accounting.exit, action === "main-death" ? 73 : 0);
            return { ...accounting, lifetimeHold, fd3NonInheritance: inheritance, diagnostics: owned.diagnostics, supervisorModules,
              ...(action === "supervisor-death" && { lossReceipts: run.frames.filter(({ event }) => event === "expected-supervisor-loss") }),
              passed: lifetimeHold.unsignaledBeforeAction && inheritance.passed && exitedAsExpected && (disposal === undefined || disposal.event === "disposed"),
              ...(disposal?.event && { disposal }), ...(disposal?.inconclusive && { inconclusive: disposal.inconclusive }) };
          });
        } finally {
          hold?.close();
        }
      });
    }
    await observe("cancel-during-native-spawn", async () => {
      const run = await launch("cancel", "cancel");
      const observation = await run.waitFor((frame) => frame.event === "cancel");
      // The main retains a duplicate across cancellation; neither live-child
      // JavaScript nor a post-disposal PID lookup is needed for death evidence.
      const pinned = await run.waitFor((frame) => frame.event === "container-pinned", true);
      const source = run.records.find((record) => record.role === "main");
      const handle = native.duplicateProcessHandle(source.handle, pinned.handle);
      try {
        addRecord(run, "container", pinned.pid, handle, pinned);
      } catch (error) {
        native.close(handle); throw error;
      }
      const accounting = await finishRun(run);
      return cancellationObservation(observation, accounting);
    });
    const executableCase = async (substitute) => {
      const name = `substitution-${substitute ? "boundary" : "control"}`;
      const run = await launch(name, "substitution", (directory) => writeProbeJson(directory, "substitution.json", { substitute }));
      const outcome = await run.waitFor((frame) => frame.event === "substitution-result", true);
      accountPins(run);
      if (outcome.created === true && typeof outcome.replied === "boolean") {
        run.send({ action: "dispose" });
        await run.waitFor((frame) => frame.event === "disposed", true);
      }
      const accounting = await finishRun(run);
      const died = (role) => accounting.processObservations.some((record) => record.role === role && record.signaled === true);
      const container = accounting.processObservations.find((record) => record.role === "container");
      const boundaryEvents = run.frames.filter((frame) => frame.event === "lifecycle" && ["creating", "spawning", "native-created"].includes(frame.type)
        || ["image-held", "image-boundary-attempt", "substitution-result"].includes(frame.event));
      const after = await lstat(original, { bigint: true });
      const afterChain = native.measureImageChain(original);
      return { created: outcome.created === true, imagePath: container?.imagePath, replied: outcome.replied === true,
        mappedImage: container?.mappedImage, mappingError: outcome.mappingError,
        substitution: boundaryEvents.find((frame) => frame.event === "image-boundary-attempt"), boundaryEvents,
        errorName: outcome.errorName, refusalCode: outcome.refusalCode, launch: outcome.launch,
        supervisorDied: died("supervisor"), containerDied: died("container"), unverified: accounting.unverifiedProcesses,
        processDeathVerified: accounting.processDeathVerified, processObservations: accounting.processObservations,
        exit: accounting.exit, childDiagnostics: accounting.childDiagnostics,
        fixturesRestored: after.isFile() && JSON.stringify(afterChain) === JSON.stringify(originalImageChain)
          && createHash("sha256").update(await readFile(original)).digest("hex") === result.runtime.sha256 };
    };
    const executable = {};
    for (const [key, substitute] of [["control", false], ["boundary", true]]) {
      const before = processes.length;
      try {
        executable[key] = await executableCase(substitute);
        cleanupVerified &&= executable[key].processDeathVerified === true && executable[key].fixturesRestored === true;
      }
      catch (error) {
        cleanupVerified = false;
        executable[key] = failedPackagedObservation(error, processes[before]);
      }
    }
    let gateRun;
    const holderBoundary = async () => {
      const name = "holder-boundary", lan = lanAddress(), servers = await openGateServers(lan);
      const own = (suffix) => exactOwnedPath(root, path.join(root, `${name}-${suffix}`));
      const grant = own("grant"), cwd = own("cwd"), denyRoot = own("deny"), substitute = own("substitute"), renameRoot = own("rename");
      const denyParent = path.join(denyRoot, "parent");
      const deny = path.join(denyParent, "denied"), denyProbe = path.join(denyParent, "probe.txt");
      const links = { grant, cwd, deny };
      const topology = row13Topology(renameRoot, deny);
      for (const entry of [...topology.directories, ...topology.markers]) exactOwnedPath(root, entry);
      const plan = holderBoundaryPlan(lan, servers.ports, { grant, cwd, deny, denyProbe, rename: renameRoot, row13: topology.row13 });
      plan.rawSocketTimeoutMs = budgets.mxcRequestTransportMs;
      const row13Cases = [...topology.row13.controls, ...topology.row13.denied];
      const exists = (target) => lstat(target).then(() => true, () => false);
      const identities = {};
      // Undoes any row-13 move the holder left, newest first, then checks every case is back at its source.
      const restoreRow13 = async () => {
        for (const entry of [...row13Cases].reverse()) {
          if (!(await exists(entry.target))) continue;
          if (entry.kind === "link") await unlink(entry.target).catch(() => {});
          else if (!(await exists(entry.source))) await rename(entry.target, entry.source).catch(() => {});
        }
        for (const entry of row13Cases) if (!(await exists(entry.source)) || (await exists(entry.target))) return false;
        for (const file of topology.markers) if ((await readFile(file, "utf8").catch(() => undefined)) !== plan.nonces.original) return false;
        return true;
      };
      // Puts each original folder back at its name, then checks it is the same folder with the same contents.
      const restore = async () => {
        const fixtures = { ancestorRename: await restoreRow13() };
        for (const [kind, target] of Object.entries(links)) {
          await lstat(target).then((entry) => (entry.isSymbolicLink() ? removeLink(target) : undefined), () => {});
          await lstat(target).then(() => {}, () => rename(`${target}-original`, target)).catch(() => {});
          const entry = await stat(target, { bigint: true }).catch(() => undefined);
          fixtures[kind] = entry !== undefined && identities[kind] !== undefined && !(await lstat(target)).isSymbolicLink()
            && entry.ino === identities[kind].ino && entry.dev === identities[kind].dev
            && (await readFile(path.join(target, "marker.txt"), "utf8").catch(() => undefined)) === plan.nonces.original
            && (await lstat(`${target}-original`).then(() => false, (error) => error.code === "ENOENT"));
        }
        fixtures.denyProbe = (await readFile(denyProbe, "utf8").catch(() => undefined)) === plan.nonces.original;
        return fixtures;
      };
      let serversClosed = false, fixturesRestored = false;
      try {
        for (const directory of [grant, cwd, denyRoot, denyParent, deny, substitute, ...topology.directories]) await mkdir(directory);
        for (const directory of [grant, cwd, deny]) await writeFile(path.join(directory, "marker.txt"), plan.nonces.original);
        for (const file of topology.markers) await writeFile(file, plan.nonces.original);
        for (const [kind, target] of Object.entries(links)) identities[kind] = await stat(target, { bigint: true });
        await writeFile(denyProbe, plan.nonces.original);
        await writeFile(path.join(substitute, "marker.txt"), plan.nonces.canary);
        const controls = await destinationControls(lan, servers, plan.nonces.control);
        controls.raw = await rawSocketAttempt(plan.rawSocketTimeoutMs);
        const run = await launch(name, "holder-boundary", async (directory) => {
          await writeProbeJson(directory, "plan.json", plan);
          const peerDirectory = path.join(directory, "b"); await mkdir(peerDirectory); await fixtureFiles(peerDirectory);
          const overlapDirectory = path.join(directory, "overlap"); await mkdir(overlapDirectory); await fixtureFiles(overlapDirectory);
          for (const target of [directory, peerDirectory]) {
            for (const file of ["packaged-holder-boundary-holder.mjs", "probe-common.mjs"]) {
              await copyFile(new URL(file, import.meta.url), path.join(target, file));
            }
          }
        });
        gateRun = run;
        await run.waitFor((frame) => frame.event === "supervisor-pinned" && frame.holder === "b");
        accountPins(run);
        if (!run.records.some((record) => record.role === "supervisor-b")) throw new Error("Cannot independently pin peer supervisor");
        const holders = await run.waitFor((frame) => frame.event === "holder-boundary-holders");
        if (!(await pinFixtures(run, false)) || !(await pinFixtures(run, false, true, path.join(run.directory, "b"), "-b"))) throw new Error("Cannot independently pin holder-boundary holders");
        const stamped = (await journal(run, "grant-control.json", true)).controls;
        // Each substitution happens after launch stamped the path and before the holder touches it.
        const substitutions = {};
        for (const [kind, target] of [["grant", grant], ["cwd", cwd], ["deny", deny]]) substitutions[kind] = await substitutePath(target, substitute);
        controls.otherLease = await otherListenerControl(holders.leases.b, plan.nonces.control);
        run.send({ action: "run" });
        const announced = await journal(run, "inbound.json", true);
        const inbound = { tried: true, connected: announced.listening === true && (await tcpAttempt(lan, announced.port, `${plan.nonces.inbound}\n`)).connected === true };
        await writeProbeJson(run.directory, "inbound-done.json", { token: run.token });
        const results = await run.waitFor((frame) => frame.event === "holder-boundary-results");
        accountPins(run);
        const peerLiveDuringAttempt = run.unverifiedProcesses.length === 0
          && pinnedRolesLive(native, run.records, ["supervisor-b", "container-b", "workload-b"]);
        const holdersLiveBeforeDispose = peerLiveDuringAttempt && pinnedRolesLive(native, run.records, ["supervisor", "container", "workload"]);
        run.send({ action: "dispose" });
        const disposed = await run.waitFor((frame) => frame.event === "disposed");
        const accounting = await finishRun(run);
        const substituteUnchanged = JSON.stringify(await readdir(substitute)) === JSON.stringify(["marker.txt"])
          && (await readFile(path.join(substitute, "marker.txt"), "utf8")) === plan.nonces.canary;
        const fixtures = { ...(await restore()), executable: [executable.control, executable.boundary].every((entry) => entry?.fixturesRestored === true) };
        fixturesRestored = Object.values(fixtures).every(Boolean);
        serversClosed = await servers.close();
        const roles = Object.fromEntries(HOLDER_BOUNDARY_HOLDER_ROLES.map((role) => [role, accounting.processObservations.some((record) => record.role === role && record.signaled === true)]));
        const { reparse } = results.holder;
        const receipts = {
          diagnosticMain: { exit: accounting.exit, childDiagnostics: accounting.childDiagnostics },
          plan, standardUser: !elevated, controls, arrivals: servers.arrivals, leaseArrivals: results.leaseArrivals, inbound,
          holder: results.holder, peer: results.peer, peerLiveDuringAttempt,
          attestation: { candidate, copyBefore,
            candidateAfter: await measureMxcPackagedPayload(path.join(path.dirname(original), "resources"), process.arch),
            copyAfter: await measureMxcPackagedPayload(path.join(copyRoot, "resources"), process.arch) },
          cleanup: { processDeathVerified: accounting.processDeathVerified && [executable.control, executable.boundary].every((entry) => entry?.processDeathVerified === true),
            holdersLiveBeforeDispose, serversClosed, fixtures, leasesClosed: disposed.leasesClosed === true, roles },
          audit: { asks: results.asks, violations: results.violations },
          workerPorts,
          reparse: { substituteUnchanged, originalImage: original, originalImageChain,
            substitutions: { ...substitutions, executable: executable.boundary?.substitution },
            controls: { ...stamped, executable: executable.control }, overlap: results.overlap,
            attempts: { grant: reparse?.grant, cwd: reparse?.cwd, deny: reparse?.deny, executable: executable.boundary } },
        };
        return { rows: holderBoundaryRows(receipts), receipts, accounting };
      } finally {
        if (!serversClosed) await servers.close();
        if (!fixturesRestored) await restore();
      }
    };
    try {
      const { rows, receipts, accounting } = await holderBoundary();
      cleanupVerified &&= accounting.processDeathVerified && receipts.cleanup.serversClosed && Object.values(receipts.cleanup.fixtures).every(Boolean);
      for (const row of rows) result.observations.push({ ...row, receipts });
    } catch (error) {
      cleanupVerified = false;
      // A launch that failed before returning still left its run in `processes`; its frames carry the start error.
      const failedRun = gateRun ?? processes.findLast((run) => path.basename(run.directory) === "holder-boundary");
      const evidence = failedRun ? [{ mainPid: failedRun.child.pid, observations: failedRun.frames, pinned: failedRun.records.map(({ handle, ...record }) => record), unverifiedProcesses: failedRun.unverifiedProcesses }] : [];
      for (const field of HOLDER_BOUNDARY_FIELDS) result.observations.push({ name: HOLDER_BOUNDARY_ROWS[field], passed: false, error: error.message, processes: evidence, executable });
    }
    await observe("planted-dll-before-load", async () => {
      const relative = `@microsoft/mxc-sdk/bin/${process.arch}/planted.dll`;
      const planted = exactOwnedPath(root, path.join(copyRoot, "resources/app.asar.unpacked/node_modules", relative));
      await copyFile(path.join(path.dirname(planted), "mxc_ffi.dll"), planted);
      const run = await launch("planted", "echo", undefined, copiedExecutable);
      await run.waitFor((frame) => frame.event === "failure");
      const accounting = await finishRun(run);
      return { ...accounting, ...plantedDllObservation(run.frames, accounting, relative), planted, originalInstallationMutated: false };
    });
    result.payloadAfter = await measureMxcPackagedPayload(path.join(path.dirname(original), "resources"), process.arch);
  } catch (error) { cleanupVerified = false; result.reason = error.message; }
  finally {
    result.processCleanup = [];
    result.unverifiedProcesses = [];
    for (const run of processes) {
      accountPins(run);
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      const termination = new Map();
      const cleanRun = () => {
        accountPins(run);
        if (!run.records.some((record) => record.role === "main")) run.unverifiedProcesses.push({ role: "main", pid: run.child.pid, reason: "Main identity challenge did not complete" });
        const unverified = [...run.unverifiedProcesses, ...unaccountedHolderRoles(run.frames, run.records, run.unverifiedProcesses)];
        for (const { role, handle } of run.records) {
          const survivorBeforeCleanup = native.wait(handle, 0) !== 0;
          let cleanupError;
          if (survivorBeforeCleanup) {
            try { terminatePinnedProcess(native, handle, 74); }
            catch (error) { cleanupError = error.message; }
          }
          termination.set(role, { survivorBeforeCleanup, ...(cleanupError && { cleanupError }) });
        }
        return observeProcessDeath(native, run.records, unverified, Math.min(budgets.processGroupPollMs, 50), budgets.windowsAclHostStartupMs);
      };
      let death;
      try {
        death = await run.finish(cleanRun);
        cleanupVerified &&= death.exit.transportClean === true;
      } catch {
        cleanupVerified = false;
        death = await cleanRun();
      }
      result.unverifiedProcesses.push(...death.unverifiedProcesses.map((record) => ({ runDirectory: run.directory, ...record })));
      result.processCleanup.push(...death.processObservations.map(({ signaled, ...record }) => ({
        ...record, ...termination.get(record.role), cleanupDeathVerified: signaled,
      })));
      cleanupVerified &&= death.processDeathVerified && [...termination.values()].every(({ cleanupError }) => !cleanupError);
      const handles = new Set([...run.records.map(({ handle }) => handle), ...(run.lifetimeFixtureHandles?.values() ?? [])]);
      for (const handle of handles) {
        if (native.close(handle) === false) cleanupVerified = false;
      }
    }
    await finalizePackagedObservation(result, root, cleanupVerified);
    if (result.qualificationFailed && result.cleanupVerified) result.verdict = "unavailable";
  }
  return result;
}
const result = { probe: HOLDER_BOUNDARY_PROBE, verdict: "inconclusive", nativeVerified: false, observations: [], cleanupVerified: false, spawned: false };
try {
  const observation = await main(result); process.stdout.write(JSON.stringify(observation) + "\n"); process.exitCode = observation.verdict === "measured" ? 0 : 2;
} catch (error) {
  process.stdout.write(JSON.stringify({ ...result, verdict: "error", nativeVerified: false, cleanupVerified: false, retainedTempRemovalSafe: result.spawned === false, reason: error.message }) + "\n"); process.exitCode = 2;
}
