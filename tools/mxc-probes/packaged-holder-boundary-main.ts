// The packaged main's holder-boundary holders: two UI-enabled containers, each behind its own production egress lease
// and relay, plus a synchronous image replacement access check at the native creation boundary.
import diagnostics from "node:diagnostics_channel";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { openMxcEgressLease } from "../../src/permissions/egress-host-listener.js";
import { openEgressInvocation, type EgressInvocation } from "../../src/permissions/egress-invocations.js";
import { egressRelayViolationLines, startEgressRelayService, stopEgressRelayService } from "../../src/permissions/egress-relay/relay.js";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError, MxcWritableDenyAncestorError, mxcLaunchRejection } from "../../src/permissions/mxc-extension-errors.js";
import { spawnMxcExtensionProcessForDiagnostics, type MxcProcessLifecycleEvent, type OwnedMxcExtensionProcess } from "../../src/permissions/mxc-extension-process.js";
import { establishProbeRuntimeRoot } from "./packaged-runtime-root.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
import { mxcHolderCommand } from "../../src/permissions/mxc-holder-command.js";
import { windowsCommandLine } from "../../src/shared/windows-command-line.js";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { buildProbeFilesystem } from "./filesystem-policy.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { safeEnvironment, windowsQuote } from "./probe-common.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { observeManagedProcess } from "./process-lifecycle.mjs";

type Holder = "a" | "b";
interface RetainedImageLeaf {
  readonly handle: unknown;
  readonly identity: string;
  close(): void;
}
interface Plan {
  readonly lan: string;
  readonly grant: string;
  readonly cwd: string;
  readonly deny: string;
  /** Row 13's holder-writable root for the ancestor-rename controls and the destinations of the denied cases. */
  readonly rename: string;
  readonly ports: { readonly httpA: number; readonly connectA: number; readonly httpB: number };
  readonly nonces: Readonly<Record<"stdio" | "peer", string>>;
}
interface Inspector {
  open(access: number, inherit: boolean, pid: number): unknown;
  identity(handle: unknown): { createdAt: bigint; imagePath: string };
  handleValue(handle: unknown): string;
  duplicateProcessHandle(source: unknown, value: unknown): unknown;
  pid(handle: unknown): number;
  wait(handle: unknown, timeout: number): number;
  now(): bigint;
  measureImageChain(image: string): readonly { path: string; identity: string }[];
  probeImageReplacementAccess(image: string): readonly { path: string; identity: string; statuses: Record<string, number> }[];
  retainImageLeaf(image: string, identity: string): RetainedImageLeaf;
  observeMappedImage(leaf: RetainedImageLeaf, pin: unknown, pid: number, createdNotBefore: bigint): object;
}
export interface HolderBoundaryContext {
  readonly runDirectory: string;
  readonly token: string;
  readonly emit: (frame: object) => void;
  readonly command: (action: string) => Promise<void>;
  readonly inspector: Inspector;
  readonly retained: unknown[];
}

const LINE_LIMIT = 65536;

function firstLine(stream: NodeJS.ReadableStream): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let pending = "";
    const onData = (chunk: Buffer): void => {
      pending += chunk.toString("utf8");
      const at = pending.indexOf("\n");
      if (at === -1 && pending.length <= LINE_LIMIT) return;
      stream.off("data", onData);
      try { if (at === -1) throw new Error("Holder reply exceeds bound"); resolve(JSON.parse(pending.slice(0, at))); }
      catch (error) { reject(error); }
    };
    stream.on("data", onData);
    stream.once("end", () => reject(new Error("Holder closed its output before replying")));
  });
}

// Pins each holder's supervisor and transferred container from the main's own handles.
function pinningLifecycle(context: HolderBoundaryContext, holder?: Holder | "overlap", imageObserver?: {
  onCreating(event: Extract<MxcProcessLifecycleEvent, { type: "creating" }>): void;
  onContainerPinned(handle: unknown, pid: number): object | undefined;
}) {
  const { emit, inspector, retained } = context;
  const supervisors: unknown[] = [];
  const tag = holder ? { holder } : {};
  return (event: MxcProcessLifecycleEvent): void => {
    emit({ event: "lifecycle", ...tag, ...event });
    if (event.type === "creating") imageObserver?.onCreating(event);
    if (event.type === "supervisor-started") {
      const handle = inspector.open(0x00101001, false, event.pid);
      if (!handle) throw new Error("Cannot pin the newly spawned supervisor");
      supervisors.push(handle); retained.push(handle);
      const identity = inspector.identity(handle);
      emit({ event: "supervisor-pinned", ...tag, pid: event.pid, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath });
    }
    if (event.type === "native-created") {
      const source = supervisors[0];
      if (!source) throw new Error("Cannot transfer container without a pinned supervisor");
      const handle = inspector.duplicateProcessHandle(source, event.processHandle);
      retained.push(handle);
      if (inspector.pid(handle) !== event.id) throw new Error("Transferred container PID mismatch");
      const identity = inspector.identity(handle);
      const mappedImage = imageObserver?.onContainerPinned(handle, event.id);
      emit({ event: "container-pinned", ...tag, pid: event.id, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath, mappedImage });
    }
  };
}

function holderRequest(runDirectory: string, executable: string, args: readonly string[], workingDirectory: string, environmentRoot: string, proxyUrl: string,
  shape: (policy: { filesystem: { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] } }) => void = () => {}): ContainerRequest {
  const policy = buildProbeFilesystem(process.execPath, runDirectory, process.env.SYSTEMROOT);
  shape(policy);
  return {
    command: [executable, ...args].map(windowsQuote).join(" "),
    containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } },
    workingDirectory, environment: safeEnvironment(environmentRoot), inheritDefaultEnvironment: false,
    filesystem: policy.filesystem,
    network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" }, runtimeConfig: { networkProxy: proxyUrl } },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
  };
}

/**
 * Row 13 sends the overlapping topology through the same ranked-filesystem start boundary as a production holder.
 * A start that gets through is disposed and fails the row on lifecycle evidence.
 */
async function overlapAttempt(context: HolderBoundaryContext, request: ContainerRequest): Promise<object> {
  const lifecycle: string[] = [];
  const pin = pinningLifecycle(context, "overlap");
  let owned: OwnedMxcExtensionProcess | undefined;
  try {
    owned = await spawnMxcExtensionProcessForDiagnostics(request, {
      onLifecycle: (event) => { lifecycle.push(event.type); pin(event); },
    });
    const finishManaged = observeManagedProcess(owned);
    await owned.dispose();
    await finishManaged(TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
    return { attempted: true, created: true, pid: owned.id, lifecycle };
  } catch (error) {
    return { attempted: true, created: owned !== undefined || lifecycle.includes("native-created"), pid: owned?.id, lifecycle,
      errorName: error instanceof Error ? error.name : "Error",
      ...(error instanceof MxcWritableDenyAncestorError ? { refusalCode: error.code, denied: error.denied, grant: error.grant } : {}) };
  }
}

export async function runHolderBoundaryHolders(context: HolderBoundaryContext): Promise<void> {
  establishProbeRuntimeRoot();
  const { runDirectory, token, emit, command } = context;
  const plan = JSON.parse(await readFile(path.join(runDirectory, "plan.json"), "utf8")) as Plan;
  // Every connection each lease listener accepts, counted by the runtime, not by the listener under test.
  const accepted = new Map<number, number>();
  const onSocket = (message: unknown): void => {
    const port = (message as { socket?: Socket }).socket?.localPort;
    if (port !== undefined) accepted.set(port, (accepted.get(port) ?? 0) + 1);
  };
  diagnostics.subscribe("net.server.socket", onSocket);
  const invocations: Partial<Record<Holder, EgressInvocation>> = {};
  const label = (key: string): string => (Object.entries(invocations).find(([, invocation]) => invocation?.token === key)?.[0] ?? "other");
  const asks: { holder: string; host: string; port: number }[] = [];
  const allowed = (holder: string, host: string, port: number): boolean => host === plan.lan
    && ((holder === "a" && (port === plan.ports.httpA || port === plan.ports.connectA)) || (holder === "b" && port === plan.ports.httpB));
  startEgressRelayService({
    ask: async (destination, ask) => {
      const holder = label(ask.attributionKey);
      asks.push({ holder, host: destination.host, port: destination.port });
      return allowed(holder, destination.host, destination.port) || { allow: false, reason: "not in the holder-boundary plan" };
    },
  });
  const leases: { close(): Promise<void> }[] = [];
  const owned: OwnedMxcExtensionProcess[] = [];
  try {
    const lease = async (holder: Holder) => {
      const invocation = openEgressInvocation({ kind: "worker", role: "worker", pluginId: undefined, instanceId: `holder-boundary-${holder}` });
      invocations[holder] = invocation;
      const opened = await openMxcEgressLease(invocation.token);
      leases.push(opened);
      return opened;
    };
    const leaseA = await lease("a"), leaseB = await lease("b");
    const request = (holder: Holder | "overlap", proxyUrl: string): ContainerRequest => {
      const directory = holder === "a" ? runDirectory : path.join(runDirectory, holder);
      // An overlap start that got through runs only the inert reply mode, never holder A's attempts.
      const mode = holder === "b" ? "holder-boundary-peer" : holder === "overlap" ? "substitution" : "holder-boundary";
      const args = [path.join(directory, "fixture.mjs"), mode, token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
      // Holder A works in its own directory and holds a grant and a denied folder the host substitutes after stamping.
      // The denied folder's parent is read-only for holder A. In the overlap case it sits inside a write grant.
      return holderRequest(runDirectory, process.execPath, args, holder === "b" ? directory : plan.cwd, directory, proxyUrl, (policy) => {
        if (holder === "b") return;
        const denyParent = path.win32.normalize(path.dirname(plan.deny));
        policy.filesystem.readwritePaths.push(...[plan.grant, plan.cwd, plan.rename].map((entry) => path.win32.normalize(entry)));
        if (holder === "overlap") policy.filesystem.readwritePaths.push(path.win32.dirname(denyParent));
        else policy.filesystem.readonlyPaths.push(denyParent);
        policy.filesystem.deniedPaths.push(path.win32.normalize(plan.deny));
      });
    };
    emit({ event: "main-ready", pid: process.pid });
    await command("begin");
    const overlap = await overlapAttempt(context, request("overlap", leaseA.url));
    emit({ event: "overlap-result", ...overlap });
    const startHolder = async (holder: "a" | "b", proxyUrl: string) => {
      const directory = holder === "a" ? runDirectory : path.join(runDirectory, holder);
      const mode = holder === "a" ? "holder-boundary" : "holder-boundary-peer";
      const args = [path.join(directory, "fixture.mjs"), mode, token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
      const home = path.join(directory, "home"), temp = path.join(directory, "temp");
      await Promise.all([mkdir(home), mkdir(temp)]);
      const bootstrap = path.join(path.dirname(process.execPath), "resources", "windows-job", process.arch, "ave-job.exe");
      const wrapped = request(holder, proxyUrl);
      const leaf = context.inspector.measureImageChain(process.execPath).at(-1);
      if (!leaf) throw new MxcImagePathUnverifiedError();
      wrapped.command = mxcHolderCommand(bootstrap, leaf.identity, windowsCommandLine(process.execPath, args));
      wrapped.filesystem!.readonlyPaths!.push(bootstrap);
      Object.assign(wrapped.environment!, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp, TMPDIR: temp });
      const child = await spawnMxcExtensionProcessForDiagnostics(wrapped, { onLifecycle: pinningLifecycle(context, holder) });
      owned.push(child);
      const finish = observeManagedProcess(child);
      child.stderr.resume();
      return { child, finish };
    };
    const { child: holderA, finish: finishA } = await startHolder("a", leaseA.url);
    const { child: holderB, finish: finishB } = await startHolder("b", leaseB.url);
    emit({ event: "holder-boundary-holders", leases: { a: leaseA.port, b: leaseB.port }, diagnostics: holderA.diagnostics });
    await command("run");
    const replies = [firstLine(holderA.stdout), firstLine(holderB.stdout)];
    // The forged label names the other holder's attribution key; the listener must replace it with the caller's.
    const forged = `Basic ${Buffer.from(`${Buffer.from(invocations.b!.token).toString("base64")}:x`).toString("base64")}`;
    holderA.stdin.write(JSON.stringify({ nonce: plan.nonces.stdio, proxy: leaseA.url, leaseB: leaseB.port, forged }) + "\n");
    holderB.stdin.write(JSON.stringify({ nonce: plan.nonces.peer, proxy: leaseB.url }) + "\n");
    const [holder, peer] = await Promise.all(replies);
    emit({ event: "holder-boundary-results", holder, peer, overlap, asks, leaseArrivals: { a: accepted.get(leaseA.port) ?? 0, b: accepted.get(leaseB.port) ?? 0 },
      violations: { a: egressRelayViolationLines(invocations.a!.token), b: egressRelayViolationLines(invocations.b!.token) } });
    await command("dispose");
    for (const child of owned) child.stdin.end();
    await Promise.all(owned.map((child) => child.dispose()));
    await Promise.all([finishA, finishB].map((finish) => finish(TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs)));
    const leasesClosed = (await Promise.allSettled(leases.splice(0).map((opened) => opened.close()))).every((result) => result.status === "fulfilled");
    for (const invocation of Object.values(invocations)) invocation?.release();
    await stopEgressRelayService();
    emit({ event: "disposed", leasesClosed });
  } finally {
    diagnostics.unsubscribe("net.server.socket", onSocket);
    await Promise.allSettled(owned.map((child) => child.dispose()));
    await Promise.allSettled(leases.map((opened) => opened.close()));
    for (const invocation of Object.values(invocations)) invocation?.release();
    await stopEgressRelayService().catch(() => {});
  }
}

const REPLY_MS = 30000;
interface SubstitutionPlan { readonly substitute: boolean }

export async function runExecutableSubstitution(context: HolderBoundaryContext): Promise<void> {
  establishProbeRuntimeRoot();
  const { runDirectory, token, emit, command, inspector } = context;
  const plan = JSON.parse(await readFile(path.join(runDirectory, "substitution.json"), "utf8")) as SubstitutionPlan;
  const proxy = createServer((_request, response) => { response.writeHead(403); response.end(); });
  proxy.on("connect", (_request, socket) => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"));
  await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve); });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture proxy address");
  const executable = process.execPath;
  let leaf: RetainedImageLeaf | undefined;
  let createdNotBefore: bigint;
  let mappingError: string | undefined;
  const args = [path.join(runDirectory, "fixture.mjs"), "substitution", token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
  const request = holderRequest(runDirectory, executable, args, runDirectory, runDirectory, `http://127.0.0.1:${address.port}`);
  let owned: OwnedMxcExtensionProcess | undefined;
  let nativeCreated = false;
  const lifecycle = pinningLifecycle(context, undefined, {
    onCreating(event) {
      emit({ event: "image-held", imageChain: inspector.measureImageChain(executable) });
      if (plan.substitute) emit({ event: "image-boundary-attempt", entries: inspector.probeImageReplacementAccess(executable) });
      const expected = event.imageChain.at(-1);
      try {
        if (!expected) throw new Error("Missing supervisor leaf identity");
        leaf = inspector.retainImageLeaf(executable, expected.identity);
        createdNotBefore = inspector.now();
      } catch (error) { mappingError = String(error); }
    },
    onContainerPinned(pin, pid) {
      if (!leaf || mappingError) return;
      try {
        // The current SDK only yields a PID. The supervisor's transferred
        // PID pin lets the probe observe the mapped image after spawn.
        return inspector.observeMappedImage(leaf, pin, pid, createdNotBefore);
      } catch (error) {
        mappingError = String(error);
        return undefined;
      }
    },
  });
  try {
    emit({ event: "main-ready", pid: process.pid });
    await command("begin");
    try {
      owned = await spawnMxcExtensionProcessForDiagnostics(request, { onLifecycle: (event) => { if (event.type === "native-created") nativeCreated = true; lifecycle(event); } });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      const launch = mxcLaunchRejection(error);
      if (!nativeCreated && launch) emit({ event: "creation-refused", errorName, launch });
      const refusalCode = error instanceof MxcImagePathUnverifiedError || error instanceof MxcInstallAclWeakError ? error.code : undefined;
      if (!nativeCreated && refusalCode) emit({ event: "creation-refused", errorName, refusalCode });
      emit({ event: "substitution-result", created: nativeCreated, errorName, mappingError, ...(launch ? { launch } : {}),
        ...(refusalCode ? { refusalCode } : {}),
        error: String(error instanceof Error ? error.message : error) });
      return;
    }
    const finishManaged = observeManagedProcess(owned);
    owned.stderr.resume();
    const replied = await Promise.race([firstLine(owned.stdout).then((line) => (line as { replied?: unknown })?.replied === true, () => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), REPLY_MS))]);
    emit({ event: "substitution-result", created: true, replied, mappingError });
    await command("dispose");
    owned.stdin.end();
    await owned.dispose();
    await finishManaged(TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
    emit({ event: "disposed" });
  } finally {
    try { leaf?.close(); }
    finally {
      await owned?.dispose().catch(() => {});
      proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
}
