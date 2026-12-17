import "../../src/main/bare-program-lookup.js";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import type { Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { configureHostResources } from "../../src/main/host-resources.js";
import { assertMxcExtensionSupervisorPreflight, spawnMxcExtensionProcessForDiagnostics, type MxcProcessLifecycleEvent } from "../../src/permissions/mxc-extension-process.js";
import { MxcCapabilityUnavailableError, MxcImagePathUnverifiedError, MxcProcessCleanupError, MxcSupervisorLostError } from "../../src/permissions/mxc-extension-errors.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
import { probePluginStreams } from "./plugin-stream-session.js";
import { assertLaunchMatchesIntent } from "../../src/plugins/isolation/mxc-plugin-child.js";
import { windowsCommandLine } from "../../src/shared/windows-command-line.js";
import { mxcHolderCommand } from "../../src/permissions/mxc-holder-command.js";
import PINS from "../../src/permissions/mxc-launcher-pins.json" with { type: "json" };
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { buildProbeFilesystem } from "./filesystem-policy.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { safeEnvironment, windowsQuote } from "./probe-common.mjs";
// @ts-expect-error native observer is bundled only into the explicit verification entry
import { openPackagedObserver } from "./packaged-observer.mjs";
// @ts-expect-error standalone probe argument parser is bundled with this entry
import { finishPackagedLifetime, finishPackagedMain, packagedMainArguments, releasePackagedPins } from "./packaged-processes.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { observeManagedProcess } from "./process-lifecycle.mjs";
import { runExecutableSubstitution, runHolderBoundaryHolders } from "./packaged-holder-boundary-main.js";
import { establishProbeRuntimeRoot } from "./packaged-runtime-root.js";

const emit = (frame: object): void => { process.stdout.write(JSON.stringify(frame) + "\n"); };
async function run(): Promise<void> {
  const { runDirectory, mode, token, observerExecutable } = packagedMainArguments(process.argv.slice(2));
  if (process.platform !== "win32" || !/^(x64|arm64)$/u.test(process.arch) || !path.isAbsolute(runDirectory) || !/^[a-f0-9]{32}$/.test(token)) {
    throw new Error("Packaged probe requires a supported Windows architecture and an owned absolute run directory");
  }
  const resources = path.join(path.dirname(process.execPath), "resources");
  configureHostResources({ resourcePath: resources, isPackaged: true });
  // Fails closed through the top-level failure frame; no mode spawns without the root boot would establish.
  const runtimeRoot = establishProbeRuntimeRoot();
  // The independent pin inspector uses the untouched trusted package. The
  // public primitive below still launches and verifies the copied package.
  const inspector = openPackagedObserver(observerExecutable, PINS);
  const supervisorHandles: unknown[] = [];
  const containerHandles: unknown[] = [];
  const controls = createInterface({ input: process.stdin });
  const queued: string[] = [];
  let controlsClosed = false;
  let expectSupervisorLoss = false;
  let preflightRequested = false;
  let expectedCleanupError: MxcProcessCleanupError | undefined;
  const waiting = new Map<string, { resolve(): void; reject(error: Error): void }>();
  const failControl = (error: Error): void => {
    emit({ event: "failure", name: error.name, message: error.message });
    process.exitCode = 2;
    controls.close();
  };
  const command = (action: string): Promise<void> => {
    if (controlsClosed) return Promise.reject(new Error("Probe controller disconnected"));
    const index = queued.indexOf(action);
    if (index !== -1) { queued.splice(index, 1); return Promise.resolve(); }
    return new Promise((resolve, reject) => waiting.set(action, { resolve, reject }));
  };
  controls.on("line", (line) => {
    if (controlsClosed) return;
    try {
      if (line.length > 65536) throw new Error("Probe control frame exceeds bound");
      const frame = JSON.parse(line);
      if (frame?.action === "owner-challenge") { emit({ event: "owner-confirmed", nonce: frame.nonce, pid: process.pid }); return; }
      if (frame?.action === "arm-supervisor-loss" && mode === "lifetime" && frame.token === token && !expectSupervisorLoss) {
        expectSupervisorLoss = true;
        emit({ event: "supervisor-loss-armed", token });
        return;
      }
      if (!["begin", "run", "release", "dispose"].includes(frame?.action)) throw new Error("Unknown packaged probe command");
      if (frame.action === "begin" && mode === "echo") preflightRequested = frame.preflight === true;
      const waiter = waiting.get(frame.action);
      if (waiter) { waiting.delete(frame.action); waiter.resolve(); } else queued.push(frame.action);
    } catch (error) { failControl(error instanceof Error ? error : new Error(String(error))); }
  });
  controls.on("error", failControl);
  controls.once("close", () => { controlsClosed = true; for (const waiter of waiting.values()) waiter.reject(new Error("Probe controller disconnected")); waiting.clear(); });
  if (mode === "holder-boundary" || mode === "substitution") {
    const retained: unknown[] = [];
    try {
      await (mode === "holder-boundary" ? runHolderBoundaryHolders : runExecutableSubstitution)({ runDirectory, token, emit, command, inspector, retained });
    } catch (error) {
      emit({ event: "failure", name: error instanceof Error ? error.name : "Error", message: String(error instanceof Error ? error.message : error) }); process.exitCode = 2;
    } finally {
      emit({ event: "case-complete", controlsClosed });
      try { await releasePackagedPins(command, retained, inspector.close); }
      catch (error) { emit({ event: "failure", name: "HarnessHandleLifetimeError", message: String(error instanceof Error ? error.message : error) }); process.exitCode = 2; }
      controls.close(); process.stdin.destroy();
    }
    return;
  }
  const proxy = createServer((_request, response) => { response.writeHead(403); response.end(); });
  const failProxy = (error: Error): void => {
    emit({ event: "failure", name: error.name, message: error.message });
    process.exitCode = 2;
  };
  const connections = new Set<Socket>();
  proxy.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  proxy.on("connect", (_request, socket) => {
    socket.on("error", failProxy);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  const controller = new AbortController();
  const events: MxcProcessLifecycleEvent[] = [];
  const onLifecycle = (event: MxcProcessLifecycleEvent): void => {
    events.push(event); emit({ event: "lifecycle", ...event });
    if (event.type === "supervisor-started") {
      const handle = inspector.open(0x00101001, false, event.pid);
      if (!handle) throw new Error("Cannot pin the newly spawned supervisor");
      supervisorHandles.push(handle);
      const identity = inspector.identity(handle);
      emit({ event: "supervisor-pinned", pid: event.pid, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath });
    }
    if (event.type === "native-created") {
      const source = supervisorHandles[0];
      if (!source) throw new Error("Cannot transfer container without a pinned supervisor");
      const handle = inspector.duplicateProcessHandle(source, event.processHandle);
      containerHandles.push(handle);
      if (inspector.pid(handle) !== event.id) throw new Error("Transferred container PID mismatch");
      const aliveBeforeIdentity = inspector.wait(handle, 0) === 258;
      const identity = inspector.identity(handle);
      const aliveAtPinTime = aliveBeforeIdentity && inspector.wait(handle, 0) === 258;
      emit({ event: "container-pinned", pid: event.id, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath, aliveAtPinTime });
    }
    if (mode === "cancel" && event.type === "spawning") controller.abort();
  };
  let activeProcess: Awaited<ReturnType<typeof spawnMxcExtensionProcessForDiagnostics>> | undefined;
  let advertised = false;
  try {
    const listening = once(proxy, "listening");
    proxy.listen(0, "127.0.0.1");
    await listening;
    proxy.on("error", failProxy);
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture proxy address");
    const policy = buildProbeFilesystem(process.execPath, runDirectory, process.env.SYSTEMROOT);
    const lifetime = mode === "wrapped-lifetime";
    const args = [path.join(runDirectory, "fixture.mjs"), lifetime ? "lifetime" : mode, token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
    if (mode.startsWith("plugin")) args.push(path.join(resources, "app.asar", "dist", "src", "main", "plugin-child-main.js"));
    if (mode === "lifetime" || lifetime) args.push(inspector.addonPath);
    const plugin = mode.startsWith("plugin");
    const wrapped = plugin || lifetime;
    const bootstrap = path.join(resources, "windows-job", process.arch, "ave-job.exe");
    const environment = safeEnvironment(runDirectory);
    let commandLine = [process.execPath, ...args].map(windowsQuote).join(" ");
    if (wrapped) {
      const leaf = inspector.measureImageChain(process.execPath).at(-1);
      if (!leaf) throw new MxcImagePathUnverifiedError();
      commandLine = mxcHolderCommand(bootstrap, leaf.identity, windowsCommandLine(process.execPath, args));
      const home = path.join(runDirectory, "home");
      const temp = path.join(runDirectory, "temp");
      await Promise.all([mkdir(home), mkdir(temp)]);
      Object.assign(environment, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp, TMPDIR: temp });
      policy.filesystem.readonlyPaths.push(bootstrap);
    }
    const request: ContainerRequest = {
      command: commandLine,
      containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } },
      workingDirectory: runDirectory, environment, inheritDefaultEnvironment: false,
      filesystem: policy.filesystem,
      network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" }, runtimeConfig: { networkProxy: `http://127.0.0.1:${address.port}` } },
      ui: { disable: false, clipboard: "none", allowInputInjection: false },
    };
    emit({ event: "main-ready", pid: process.pid });
    advertised = true;
    // Inside the try so a refused intent still closes the controls and the loopback proxy in `finally`.
    if (plugin) assertLaunchMatchesIntent(request, { command: process.execPath, args, cwd: runDirectory });
    await command("begin");
    if (preflightRequested) {
      try { assertMxcExtensionSupervisorPreflight(request, runtimeRoot, []); }
      catch (error) {
        emit({ event: "qualification-unavailable", reason: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
    const owned = await spawnMxcExtensionProcessForDiagnostics(request, { signal: controller.signal, onLifecycle });
    activeProcess = owned;
    const finishManaged = observeManagedProcess(owned);
    emit({ event: "owned", mainPid: process.pid, id: owned.id, diagnostics: owned.diagnostics, filesystemPolicy: policy, proxyPort: address.port });
    if (mode === "cancel") {
      await owned.dispose();
      await finishManaged(TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
      emit({ event: "cancel", error: "Cancellation completed after readiness", pending: false });
      process.exitCode = 2;
    } else if (mode === "plugin" || mode === "plugin-overflow") {
      await command("run");
      emit({ event: "plugin-streams", ...await probePluginStreams(owned, runDirectory, mode === "plugin-overflow", finishManaged) });
    } else if (mode === "echo") {
      await command("run");
      const bytes = Buffer.alloc(4 * 1024 * 1024);
      for (let offset = 0; offset < bytes.length; offset++) bytes[offset] = offset % 251;
      const hash = createHash("sha256");
      let received = 0, stderr = "";
      owned.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk).slice(-4096); });
      owned.stdout.on("data", (chunk: Buffer) => { received += chunk.length; hash.update(chunk); });
      try {
        for (let offset = 0; offset < bytes.length; offset += 32768) {
          if (!owned.stdin.write(bytes.subarray(offset, offset + 32768))) await once(owned.stdin, "drain");
        }
        owned.stdin.end();
        const result = await finishManaged(TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
        await owned.dispose();
        emit({ event: "stdio", received, expected: bytes.length, sha256: hash.digest("hex"), expectedSha256: createHash("sha256").update(bytes).digest("hex"), stderr, result });
      } finally { await owned.dispose(); }
    } else {
      try {
        await finishPackagedLifetime(owned, command, finishManaged, TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs, emit, lifetime);
      } catch (error) {
        if (!expectSupervisorLoss || !(error instanceof MxcProcessCleanupError) || !(error.cause instanceof MxcSupervisorLostError)) throw error;
        expectedCleanupError = error;
      }
    }
  } catch (error) {
    const failure = error instanceof Error ? { name: error.name, message: error.message } : { name: "Error", message: String(error) };
    const stopped = events.findLast((event) => event.type === "stopped");
    if (preflightRequested && error instanceof MxcCapabilityUnavailableError) {
      emit({ event: "qualification-unavailable", reason: error.message });
    } else if (mode === "cancel" && failure.name === "MxcProcessContractError" && failure.message === "Extension start was cancelled"
        && stopped?.type === "stopped" && stopped.spawnPendingAtCancellation) {
      emit({ event: "cancel", ...failure, pending: true });
    } else if (mode === "cancel" && advertised) {
      emit({ event: "cancel", ...failure, pending: false }); process.exitCode = 2;
    } else { emit({ event: "failure", ...failure }); process.exitCode = 2; }
  } finally {
    if (activeProcess) {
      try { await activeProcess.dispose(); }
      catch (error) {
        if (error === expectedCleanupError && expectedCleanupError !== undefined) {
          const receipt = { event: "expected-supervisor-loss", token, code: "termination-unverified" } as const;
          emit(receipt);
        } else {
          emit({ event: "cleanup-failure", message: String(error) }); process.exitCode = 2;
        }
      }
    }
    // Retain exact supervisor process objects until the external observer has
    // duplicated them, even when verification or cancellation made them exit.
    let pinsReleased = false;
    if (advertised) {
      emit({ event: "case-complete", controlsClosed });
      try {
        await releasePackagedPins(command, [...supervisorHandles, ...containerHandles], inspector.close);
        pinsReleased = true;
      }
      catch (error) {
        emit({ event: "failure", name: "HarnessHandleLifetimeError", message: String(error instanceof Error ? error.message : error),
          controlsClosed, inputEnded: process.stdin.readableEnded, inputDestroyed: process.stdin.destroyed,
          cancelled: controller.signal.aborted });
        process.exitCode = 2;
      }
    }
    controls.close(); process.stdin.destroy();
    if (proxy.listening) {
      const closed = new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()));
      for (const socket of connections) socket.destroy();
      await closed;
    }
    if (pinsReleased) emit({ event: "cleanup-complete" });
  }
}
void finishPackagedMain(async () => {
  try { await run(); }
  catch (error) {
    emit({ event: "failure", name: error instanceof Error ? error.name : "Error", message: String(error instanceof Error ? error.message : error) });
    process.exitCode = 2;
  }
  return process.exitCode ?? 0;
}, process.stdout, process.exit);
