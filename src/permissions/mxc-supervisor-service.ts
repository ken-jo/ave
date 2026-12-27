import type { Readable } from "node:stream";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { MxcExtensionChannel } from "./mxc-extension-channel.js";
import { isMxcLaunchRejection, MXC_STREAM_CHUNK_BYTES, mxcModuleDiagnostics, mxcRequestDigest } from "./mxc-extension-protocol.js";
import { MxcNativeProcess } from "./mxc-native-process.js";
import { MxcIntegrityError } from "../../scripts/lib/mxc-sdk-integrity.mjs";
import { DependencySealMismatchError, ManagedPythonUnverifiedError, MxcBaseContainmentUnavailableError, MxcBootstrapRefusedError, MxcCapabilityUnavailableError, MxcImagePathUnverifiedError, MxcInstallAclWeakError, MxcLaunchRejectedError, MxcProcessContractError, MxcProcessCleanupError, MxcSupervisorLostError, type MxcLaunchRejection } from "./mxc-extension-errors.js";
import type { MxcSupervisorRuntime } from "./mxc-supervisor-bootstrap.js";
import { assertMxcExtensionRequest, requireMxcHolderRequest } from "./mxc-extension-request.js";
import { mxcImageToken } from "./mxc-holder-command.js";
import { assertMxcStartAuthorization, type MxcStartAuthorization } from "./mxc-start-authorization.js";
import { commitUnderAdmission } from "../shared/admission-commit.js";
import type { MxcApprovedReadHold } from "./mxc-supervisor-approved-child.js";
import { isMxcApprovedReadHoldRefusal, PluginDirectoryReadGrantError } from "./plugin-directory-read-grant-types.js";

function classifyBackendFailure(error: unknown): unknown {
  return error instanceof Error && "code" in error && error.code === "backend_unavailable"
    ? new MxcBaseContainmentUnavailableError({ cause: error })
    : error;
}

// The pinned SDK reports a failed native creation call as its MxcError with that call's own operation and native code
// and the FFI status, before any lifecycle handle exists. A status the SDK raises after a handle exists carries neither.
function nativeLaunchRejection(error: unknown): MxcLaunchRejection | undefined {
  if (!(error instanceof Error) || error.name !== "MxcError") return undefined;
  const { code, operation, nativeCode, details } = error as Error & Partial<Record<"code" | "operation" | "nativeCode", unknown>> & { details?: { ffiStatus?: unknown } };
  const launch = { code, operation, nativeCode, ffiStatus: details?.ffiStatus };
  return isMxcLaunchRejection(launch) ? launch : undefined;
}

const HOLDER_START_MAGIC = Buffer.from("AVEMXC01", "ascii");

// Keep the iterator so no byte behind the startup record can be lost or
// forwarded before ready, including stderr emitted in the very same chunk.
async function readHolderStartup(stream: Readable) {
  const iterator = stream.iterator({ destroyOnReturn: false });
  const record = Buffer.alloc(12);
  let received = 0;
  while (received < record.length) {
    const next = await iterator.next();
    if (next.done) throw new MxcProcessContractError("Missing extension bootstrap startup record");
    const bytes = Buffer.from(next.value);
    const used = bytes.copy(record, received);
    received += used;
    if (received === record.length) {
      if (!record.subarray(0, HOLDER_START_MAGIC.length).equals(HOLDER_START_MAGIC)) {
        throw new MxcProcessContractError("Invalid extension bootstrap startup record");
      }
      const error = record.readUInt32LE(HOLDER_START_MAGIC.length);
      if (error !== 0) throw new MxcBootstrapRefusedError(error);
      return (async function* () {
        if (bytes.length > used) yield bytes.subarray(used);
        yield* iterator;
      })();
    }
  }
  throw new MxcProcessContractError("Missing extension bootstrap startup record");
}

/** One container incarnation per supervisor. All dependencies are host-owned. */
export async function serveMxcSupervisor(channel: MxcExtensionChannel, liveness: Readable,
  bootstrap: () => Promise<MxcSupervisorRuntime>, onFatal: () => void, requireRelease = false): Promise<void> {
  let owned: MxcNativeProcess | undefined;
  let processPin: ReturnType<MxcSupervisorRuntime["pinProcess"]> | undefined;
  let releaseImage: (() => void) | undefined;
  let releaseDirectory: (() => void) | undefined;
  let releaseDataDirectory: (() => void) | undefined;
  const approvedReadDirectories: MxcApprovedReadHold[] = [];
  let isLifetimeJobDrained: MxcSupervisorRuntime["isLifetimeJobDrained"];
  const assertApprovedReadHoldersReleased = () => {
    if (owned && approvedReadDirectories.length > 0 && !isLifetimeJobDrained?.()) {
      throw new MxcProcessCleanupError("Approved directory read holders remain unverified");
    }
  };
  let admissionAuthorization: { resolve(authorized: boolean | MxcStartAuthorization): void } | undefined;
  let nativeObservation: { id: number; resolve(): void } | undefined;
  let ownerLost = false;
  let starting: Promise<{ exitCode: number; timedOut: boolean } | null> | undefined;
  let creationStarted = false;
  let launchRejection: { error: unknown; launch: MxcLaunchRejection } | undefined;
  let spawnPending = false;
  let forwarding = false;
  let spawnPendingAtCancellation = false;
  let stopping = false;
  let commonBackendAbsent = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let resolveTerminal!: (result: { exitCode: number; timedOut: boolean } | null) => void;
  let rejectTerminal!: (error: unknown) => void;
  const terminal = new Promise<{ exitCode: number; timedOut: boolean } | null>((resolve, reject) => {
    resolveTerminal = resolve; rejectTerminal = reject;
  });
  const stop = (): void => {
    if (stopping) return;
    spawnPendingAtCancellation = spawnPending;
    stopping = true;
    admissionAuthorization?.resolve(false); admissionAuthorization = undefined;
    watchdog = setTimeout(onFatal, TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
    if (owned) void owned.dispose({ drainOutput: !forwarding }).catch(rejectTerminal);
    else if (!starting) resolveTerminal(null);
  };
  const handleOwnerLoss = (): void => {
    ownerLost = true;
    // Loss releases an outstanding observation even after connected cancellation
    // requested teardown. A matching acknowledgement in flight remains valid.
    nativeObservation?.resolve();
    stop();
  };
  const fail = (error: unknown): void => { stop(); rejectTerminal(error); };
  const handleLivenessError = (error: Error): void => { handleOwnerLoss(); fail(error); };
  const handleLivenessData = (): void => fail(new MxcProcessContractError("Unexpected supervisor liveness data"));
  liveness.once("end", handleOwnerLoss); liveness.once("close", handleOwnerLoss);
  liveness.once("error", handleLivenessError);
  liveness.on("data", handleLivenessData);
  liveness.resume();
  if (liveness.readableEnded || liveness.destroyed) handleOwnerLoss();

  const forward = async (stream: AsyncIterable<Buffer>, type: "stdout" | "stderr"): Promise<void> => {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length; offset += MXC_STREAM_CHUNK_BYTES) {
        await channel.send({ type, data: bytes.subarray(offset, offset + MXC_STREAM_CHUNK_BYTES).toString("base64") });
      }
    }
  };
  const controls = (async () => {
    for await (const frame of channel.frames()) {
      switch (frame.type) {
        case "start": {
          if (starting || stopping) throw new MxcProcessContractError("Supervisor start is not available");
          assertMxcExtensionRequest(frame.request);
          const wrapped = /\\ave-job\.exe$/iu.test(mxcImageToken(frame.request.command)?.image ?? "")
            ? requireMxcHolderRequest(frame.request) : undefined;
          starting = (async () => {
            const runtime = await bootstrap();
            if (stopping) return null;
            // Hold the admitted image before either SDK call and through native creation.
            let image: ReturnType<MxcSupervisorRuntime["holdExecutable"]>;
            try { image = runtime.holdExecutable(frame.request.command); }
            catch (cause) {
              if (cause instanceof MxcImagePathUnverifiedError || cause instanceof MxcInstallAclWeakError) throw cause;
              throw new MxcImagePathUnverifiedError({ cause });
            }
            if (!image) throw new MxcImagePathUnverifiedError();
            let original: ReturnType<MxcSupervisorRuntime["holdExecutable"]> | undefined;
            let dependency: ReturnType<MxcSupervisorRuntime["inspectDependency"]> | undefined;
            releaseImage = () => { original?.release(); image.release(); };
            if (wrapped?.ownerApprovedMcp && (frame.sealedDependency || frame.managedPythonImage)) {
              throw new MxcProcessContractError("Invalid MCP holder image authorization");
            }
            if (wrapped !== undefined && !wrapped.ownerApprovedMcp && frame.pathRuntimeImage === undefined) {
              try {
                if (frame.sealedDependency !== undefined) {
                  dependency = runtime.inspectDependency(frame.sealedDependency);
                  if (dependency.chain.at(-1)?.identity !== wrapped.imageIdentity) throw new MxcImagePathUnverifiedError();
                } else {
                  original = frame.managedPythonImage === undefined
                    ? runtime.holdExecutable(wrapped.originalLine)
                    : runtime.holdExecutable(wrapped.originalLine, frame.managedPythonImage, frame.managedPythonImageSha256);
                  if (original?.chain.at(-1)?.identity !== wrapped.imageIdentity) throw new MxcImagePathUnverifiedError();
                }
              } catch (cause) {
                if (cause instanceof DependencySealMismatchError) throw cause;
                if (frame.managedPythonImage !== undefined) throw new ManagedPythonUnverifiedError();
                if (cause instanceof MxcImagePathUnverifiedError || cause instanceof MxcInstallAclWeakError) throw cause;
                throw new MxcImagePathUnverifiedError({ cause });
              }
            }
            const sdkRequest = { ...frame.request, command: image.command };
            const probe = (() => {
              try { return runtime.sdk.probe(sdkRequest); }
              catch (error) { throw classifyBackendFailure(error); }
            })();
            // Start evidence (contract fields 1-5): each value is what this start observed, reported on its ready frame.
            const baseContainerReady = probe.tier === "base-container" && probe.needsDaclAugmentation === false;
            const ancestorQueriesSupported = probe.probes.baseContainerSupportsEnumeratePaths === true;
            if (!baseContainerReady) {
              commonBackendAbsent = probe.probes.baseContainerApiPresent === false;
              throw new MxcBaseContainmentUnavailableError();
            }
            if (!ancestorQueriesSupported) {
              throw new MxcCapabilityUnavailableError("Required native containment is unavailable");
            }
            runtime.auditModules();
            if (stopping) return null;
            const authorized = new Promise<boolean | MxcStartAuthorization>((resolve) => { admissionAuthorization = { resolve }; });
            const originalImageChain = dependency?.chain ?? original?.chain;
            await channel.send({ type: "creating", imageChain: image.chain,
              ...(originalImageChain === undefined ? {} : { originalImageChain }) });
            // No native creation until the owner revalidates admitted roots after
            // bootstrap/probing and acknowledges over the authenticated channel.
            const release = await authorized;
            if (!release) return null;
            if (stopping) return null;
            // A single argument is deliberate: telemetry options are never passed.
            const requestDigest = mxcRequestDigest(frame.request);
            let nativePending!: ReturnType<MxcSupervisorRuntime["sdk"]["spawn"]>;
            try {
              const authorization = release === true ? undefined : assertMxcStartAuthorization(release);
              const holdApprovedReadDirectory = authorization?.approvedReadHolds?.length
                ? await runtime.prepareApprovedReadDirectoryHold?.()
                : undefined;
              if (stopping) return null;
              commitUnderAdmission(() => {
                if (release === true) {
                  if (requireRelease) throw new MxcProcessContractError("Missing extension authorization at native creation");
                  return;
                }
                const { cwdHold, dataHold, approvedReadHolds } = assertMxcStartAuthorization(release);
                if (cwdHold !== undefined) {
                  releaseDirectory = runtime.holdDirectory?.(cwdHold);
                  if (releaseDirectory === undefined) throw new MxcProcessContractError("Missing supervisor working directory hold");
                }
                if (dataHold !== undefined) {
                  releaseDataDirectory = runtime.holdDirectory?.(dataHold);
                  if (releaseDataDirectory === undefined) throw new MxcProcessContractError("Missing supervisor marketplace data hold");
                }
                for (const source of approvedReadHolds ?? []) {
                  const directory = holdApprovedReadDirectory?.(source);
                  if (!directory) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
                  approvedReadDirectories.push(directory);
                  isLifetimeJobDrained = runtime.isLifetimeJobDrained;
                }
                assertMxcStartAuthorization(release);
              }, () => {
                if (dependency) {
                  try { dependency.verifyBeforeLaunch(); }
                  catch (cause) {
                    // Only a completed comparison can establish a seal mismatch. An unreadable tree is unverified.
                    if (cause instanceof DependencySealMismatchError || cause instanceof MxcImagePathUnverifiedError
                      || cause instanceof MxcInstallAclWeakError) throw cause;
                    throw new MxcImagePathUnverifiedError({ cause });
                  }
                  if (release !== true) assertMxcStartAuthorization(release);
                }
                creationStarted = true;
                spawnPending = true;
                nativePending = runtime.sdk.spawn(sdkRequest).catch((error: unknown) => {
                  const launch = nativeLaunchRejection(error);
                  if (launch) launchRejection = { error, launch };
                  throw classifyBackendFailure(error);
                })
                  .finally(() => { spawnPending = false; });
              });
            } catch (error) {
              spawnPending = false;
              throw error;
            }
            // Keep adopting a late handle even if the notification channel fails.
            // The failure requests teardown while the native promise remains owned.
            const spawning = Promise.resolve().then(() => channel.send({ type: "spawning" }));
            void spawning.catch(fail);
            const native = await nativePending;
            owned = new MxcNativeProcess(native);
            for (const directory of approvedReadDirectories) directory.assertCurrent();
            processPin = runtime.pinProcess(owned.id);
            await spawning;
            const observed = new Promise<void>((resolve) => {
              nativeObservation = { id: owned!.id, resolve };
              // A connected cancelling parent still needs the process pin;
              // only owner loss bypasses a later observation.
              if (ownerLost) resolve();
            });
            await channel.send({ type: "native-created", id: owned.id, processHandle: processPin.value });
            // The parent duplicates the retained process object synchronously
            // before acknowledging. Owner loss releases the wait for teardown.
            await observed;
            processPin.close(); processPin = undefined;
            // Bootstrap verified the installed payload before loading it; this audit covers what is loaded after native creation.
            const nativeModules = runtime.auditModules();
            if (stopping) {
              await owned.dispose();
              return null;
            }
            let workloadStderr: AsyncIterable<Buffer> = owned.stderr;
            if (wrapped !== undefined) {
              const startup = readHolderStartup(owned.stderr);
              // A failed native wait can leave the pipe open. A successful wait
              // can beat the pipe read for a short workload, so still read its record.
              workloadStderr = await Promise.race([startup, owned.completion.then(() => startup)]);
            }
            if (stopping) {
              await owned.dispose();
              return null;
            }
            releaseDirectory?.(); releaseDirectory = undefined;
            releaseImage?.(); releaseImage = undefined;
            await channel.send({ type: "ready", id: owned.id, nodeVersion: process.versions.node, ...mxcModuleDiagnostics(nativeModules), ownerHandle: runtime.ownerHandle,
              requestDigest, startEvidence: {
                installedPayloadVerified: Array.isArray(nativeModules),
                baseContainerReady,
                // The SDK created a native process for the request this digest names.
                exactRequestAccepted: owned.id > 0,
                // Created under the request's UI policy and attached; runtime initialisation inside it is not observed here.
                uiEnabledRuntimeStarted: frame.request.ui?.disable === false && owned.state !== "cleanup-failed",
                ancestorQueriesSupported,
              } });
            forwarding = true;
            const stdout = forward(owned.stdout, "stdout"), stderr = forward(workloadStderr, "stderr");
            void stdout.catch(fail); void stderr.catch(fail);
            try {
              const result = await owned.completion;
              await Promise.all([stdout, stderr]);
              await owned.dispose({ drainOutput: false });
              return result;
            } catch (error) {
              // Stop forwarding into a failed parent while native teardown drains locally.
              owned.stdout.resume(); owned.stderr.resume();
              await owned.dispose();
              throw error;
            }
          })().catch(async (error: unknown) => {
            if (owned) await owned.dispose();
            throw error;
          });
          void starting.then(resolveTerminal, fail);
          break;
        }
        case "spawn-authorized": {
          if (stopping) break;
          if (!admissionAuthorization) throw new MxcProcessContractError("Unexpected spawn authorization");
          const authorization = admissionAuthorization; admissionAuthorization = undefined;
          authorization.resolve(frame.releasePath && frame.releaseDigest ? { path: frame.releasePath, digest: frame.releaseDigest } : true);
          break;
        }
        case "stdin":
          if (stopping) break;
          if (!owned || stopping || owned.stdin.writableEnded) throw new MxcProcessContractError("Supervisor input is not available");
          await new Promise<void>((resolve, reject) => owned!.stdin.write(Buffer.from(frame.data, "base64"),
            (error) => error && !stopping ? reject(error) : resolve()));
          break;
        case "stdin-end":
          if (stopping) break;
          if (!owned || stopping || owned.stdin.writableEnded) throw new MxcProcessContractError("Supervisor input is not available");
          owned.stdin.end();
          break;
        case "stop": stop(); break;
        case "native-observed": {
          if (!nativeObservation || frame.id !== nativeObservation.id) throw new MxcProcessContractError("Unexpected native process observation receipt");
          const observation = nativeObservation; nativeObservation = undefined; observation.resolve();
          break;
        }
        default: throw new MxcProcessContractError("Unexpected supervisor control frame");
      }
    }
  })().finally(handleOwnerLoss);
  void controls.catch(fail);
  try {
    const result = await terminal;
    assertApprovedReadHoldersReleased();
    if (result) await channel.send({ type: "exit", ...result });
    else await channel.send({ type: "stopped", spawnPendingAtCancellation });
    await channel.end();
  } catch (cause) {
    stop();
    const backendLoss = commonBackendAbsent ? "common" : cause instanceof MxcIntegrityError && cause.cause === undefined ? "extension" : undefined;
    let failure = cause;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        starting?.catch((error: unknown) => {
          if (error instanceof MxcProcessCleanupError) throw error;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(creationStarted
            ? new MxcProcessCleanupError("Supervisor cleanup is unverified")
            : new MxcSupervisorLostError("Supervisor startup did not settle")), TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
        }),
      ]);
      if (creationStarted && (!owned || owned.state !== "terminated")) {
        // Only the creation call's own rejection, as the terminal cause with no process adopted, certifies no creation.
        const rejected = !owned && launchRejection?.error === cause ? launchRejection : undefined;
        failure = rejected
          ? new MxcLaunchRejectedError("Native creation was refused before any process existed", rejected.launch, { cause })
          : new MxcProcessCleanupError("Supervisor cleanup is unverified", { cause });
      }
      assertApprovedReadHoldersReleased();
    } catch (error) {
      failure = error;
    } finally { clearTimeout(timer); }
    const code = failure instanceof MxcLaunchRejectedError ? "launch-rejected"
      : failure instanceof MxcImagePathUnverifiedError || failure instanceof MxcInstallAclWeakError
        || failure instanceof ManagedPythonUnverifiedError || failure instanceof DependencySealMismatchError ? failure.code
      : failure instanceof PluginDirectoryReadGrantError && isMxcApprovedReadHoldRefusal(failure.code) ? failure.code
      : failure instanceof MxcProcessCleanupError ? "cleanup-unverified"
      : failure instanceof MxcIntegrityError ? "integrity"
      : failure instanceof MxcCapabilityUnavailableError ? "capability-unavailable"
      : failure instanceof MxcSupervisorLostError ? "supervisor-lost" : "contract";
    try {
      // Every other error receipt certifies that creation never began or native
      // termination and disposal completed; cleanup failure has its own code, and a
      // refused creation call carries its native failure on top of it.
      const message = failure instanceof Error ? failure.message.slice(0, 1024) : "Supervisor failed";
      await channel.send(failure instanceof MxcLaunchRejectedError ? { type: "error", code: "launch-rejected", message, launch: failure.launch }
        : failure instanceof MxcBootstrapRefusedError ? { type: "error", code: failure.code, message, win32Status: failure.win32Status }
        : isMxcApprovedReadHoldRefusal(code) ? { type: "error", code, message }
        : backendLoss ? { type: "error", code: code as "contract" | "integrity" | "capability-unavailable" | "cleanup-unverified" | "supervisor-lost", backendLoss, message }
        : { type: "error", code: code as Exclude<typeof code, "launch-rejected">, message });
      await channel.end();
    } catch { /* The parent may already be gone; process exit closes the native job. */ }
    throw failure;
  } finally {
    processPin?.close();
    if (!spawnPending && (!creationStarted || owned?.state === "terminated" || launchRejection !== undefined)) {
      releaseDirectory?.();
      releaseImage?.();
    }
    if (!creationStarted || owned?.state === "terminated" || launchRejection !== undefined) {
      releaseDataDirectory?.();
      for (const directory of approvedReadDirectories.splice(0).reverse()) directory.release();
    }
    clearTimeout(watchdog);
    liveness.off("end", handleOwnerLoss); liveness.off("close", handleOwnerLoss); liveness.off("error", handleLivenessError); liveness.off("data", handleLivenessData);
    channel.input.destroy();
  }
}
