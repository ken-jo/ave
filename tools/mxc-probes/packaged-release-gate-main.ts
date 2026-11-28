// The packaged main's release-gate holders: two UI-enabled containers, each behind its own production egress lease
// and relay, so the host-side driver can measure contract fields 8-13 on the copied package; and the executable
// substitution case, swapped synchronously when native creation is requested.
import diagnostics from "node:diagnostics_channel";
import { lstatSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { openMxcEgressLease } from "../../src/permissions/egress-host-listener.js";
import { openEgressInvocation, type EgressInvocation } from "../../src/permissions/egress-invocations.js";
import { egressRelayViolationLines, startEgressRelayService, stopEgressRelayService } from "../../src/permissions/egress-relay/relay.js";
import { MxcImagePathUnverifiedError, mxcLaunchRejection } from "../../src/permissions/mxc-extension-errors.js";
import { spawnMxcExtensionProcessForDiagnostics, type MxcProcessLifecycleEvent, type OwnedMxcExtensionProcess } from "../../src/permissions/mxc-extension-process.js";
import { establishProbeRuntimeRoot } from "./packaged-runtime-root.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { buildProbeFilesystem } from "./filesystem-policy.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { safeEnvironment, windowsQuote } from "./probe-common.mjs";

type Holder = "a" | "b";
interface Plan {
  readonly lan: string;
  readonly grant: string;
  readonly cwd: string;
  readonly deny: string;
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
}
export interface ReleaseGateContext {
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
function pinningLifecycle(context: ReleaseGateContext, holder?: Holder, onCreating?: () => void) {
  const { emit, inspector, retained } = context;
  const supervisors: unknown[] = [];
  const tag = holder ? { holder } : {};
  return (event: MxcProcessLifecycleEvent): void => {
    emit({ event: "lifecycle", ...tag, ...event });
    if (event.type === "creating") onCreating?.();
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
      emit({ event: "container-pinned", ...tag, pid: event.id, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath });
    }
  };
}

function holderRequest(runDirectory: string, executable: string, args: readonly string[], workingDirectory: string, environmentRoot: string, proxyUrl: string,
  shape: (policy: { filesystem: { readwritePaths: string[]; deniedPaths: string[] } }) => void = () => {}): ContainerRequest {
  const policy = buildProbeFilesystem(process.execPath, runDirectory, process.env.SYSTEMROOT);
  shape(policy);
  return {
    command: [executable, ...args].map(windowsQuote).join(" "),
    containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: policy.enumeratePaths } } },
    workingDirectory, environment: safeEnvironment(environmentRoot), inheritDefaultEnvironment: false,
    filesystem: policy.filesystem,
    network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" }, runtimeConfig: { networkProxy: proxyUrl } },
    ui: { disable: false, clipboard: "none", allowInputInjection: false },
  };
}

export async function runReleaseGateHolders(context: ReleaseGateContext): Promise<void> {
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
      return allowed(holder, destination.host, destination.port) || { allow: false, reason: "not in the release-gate plan" };
    },
  });
  const leases: { close(): Promise<void> }[] = [];
  const owned: OwnedMxcExtensionProcess[] = [];
  try {
    const lease = async (holder: Holder) => {
      const invocation = openEgressInvocation({ kind: "worker", role: "worker", pluginId: undefined, instanceId: `release-gate-${holder}` });
      invocations[holder] = invocation;
      const opened = await openMxcEgressLease(invocation.token);
      leases.push(opened);
      return opened;
    };
    const leaseA = await lease("a"), leaseB = await lease("b");
    const request = (holder: Holder, proxyUrl: string): ContainerRequest => {
      const directory = holder === "a" ? runDirectory : path.join(runDirectory, "b");
      const args = [path.join(directory, "fixture.mjs"), holder === "a" ? "release-gate" : "release-gate-peer", token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
      // Holder A works in its own directory and holds a grant and a denied folder the host substitutes after stamping.
      return holderRequest(runDirectory, process.execPath, args, holder === "a" ? plan.cwd : directory, directory, proxyUrl, (policy) => {
        if (holder !== "a") return;
        policy.filesystem.readwritePaths.push(...[plan.grant, plan.cwd, path.dirname(plan.deny)].map((entry) => path.win32.normalize(entry)));
        policy.filesystem.deniedPaths.push(path.win32.normalize(plan.deny));
      });
    };
    emit({ event: "main-ready", pid: process.pid });
    await command("begin");
    owned.push(await spawnMxcExtensionProcessForDiagnostics(request("a", leaseA.url), { onLifecycle: pinningLifecycle(context, "a") }));
    owned.push(await spawnMxcExtensionProcessForDiagnostics(request("b", leaseB.url), { onLifecycle: pinningLifecycle(context, "b") }));
    const [holderA, holderB] = owned as [OwnedMxcExtensionProcess, OwnedMxcExtensionProcess];
    for (const child of owned) child.stderr.resume();
    emit({ event: "release-gate-holders", leases: { a: leaseA.port, b: leaseB.port }, diagnostics: holderA.diagnostics });
    await command("run");
    const replies = [firstLine(holderA.stdout), firstLine(holderB.stdout)];
    // The forged label names the other holder's attribution key; the listener must replace it with the caller's.
    const forged = `Basic ${Buffer.from(`${Buffer.from(invocations.b!.token).toString("base64")}:x`).toString("base64")}`;
    holderA.stdin.write(JSON.stringify({ nonce: plan.nonces.stdio, proxy: leaseA.url, leaseB: leaseB.port, forged }) + "\n");
    holderB.stdin.write(JSON.stringify({ nonce: plan.nonces.peer, proxy: leaseB.url }) + "\n");
    const [holder, peer] = await Promise.all(replies);
    emit({ event: "release-gate-results", holder, peer, asks, leaseArrivals: { a: accepted.get(leaseA.port) ?? 0, b: accepted.get(leaseB.port) ?? 0 },
      violations: { a: egressRelayViolationLines(invocations.a!.token), b: egressRelayViolationLines(invocations.b!.token) } });
    await command("dispose");
    for (const child of owned) child.stdin.end();
    await Promise.all(owned.map((child) => child.dispose()));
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
interface SubstitutionPlan { readonly substitute: boolean; readonly link: string; readonly decoy: string }

/**
 * Runs the fixture through `link`, a junction to the copied package. With `substitute`, the junction is swapped for one
 * to `decoy` when native creation is requested, after the request was built and before the image is opened.
 */
export async function runExecutableSubstitution(context: ReleaseGateContext): Promise<void> {
  establishProbeRuntimeRoot();
  const { runDirectory, token, emit, command } = context;
  const plan = JSON.parse(await readFile(path.join(runDirectory, "substitution.json"), "utf8")) as SubstitutionPlan;
  const proxy = createServer((_request, response) => { response.writeHead(403); response.end(); });
  proxy.on("connect", (_request, socket) => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"));
  await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve); });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture proxy address");
  let substitution: { ok: boolean; atBoundary?: boolean; error?: string } = { ok: false, error: "not-requested" };
  const swap = (): void => {
    if (!plan.substitute) return;
    try {
      renameSync(plan.link, `${plan.link}-original`);
      symlinkSync(plan.decoy, plan.link, "junction");
      substitution = { ok: true, atBoundary: lstatSync(plan.link).isSymbolicLink() && realpathSync(plan.link) === realpathSync(plan.decoy) };
    } catch (error) { substitution = { ok: false, error: (error as NodeJS.ErrnoException).code ?? String(error) }; }
  };
  const args = [path.join(runDirectory, "fixture.mjs"), "substitution", token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
  const executable = plan.substitute ? path.join(plan.link, path.basename(process.execPath)) : realpathSync.native(process.execPath);
  const request = holderRequest(runDirectory, executable, args, runDirectory, runDirectory, `http://127.0.0.1:${address.port}`);
  let owned: OwnedMxcExtensionProcess | undefined;
  let nativeCreated = false;
  const lifecycle = pinningLifecycle(context, undefined, swap);
  try {
    emit({ event: "main-ready", pid: process.pid });
    await command("begin");
    try {
      owned = await spawnMxcExtensionProcessForDiagnostics(request, { onLifecycle: (event) => { if (event.type === "native-created") nativeCreated = true; lifecycle(event); } });
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      const launch = mxcLaunchRejection(error);
      if (!nativeCreated && launch) emit({ event: "creation-refused", errorName, launch });
      const refusalCode = error instanceof MxcImagePathUnverifiedError ? error.code : undefined;
      if (!nativeCreated && refusalCode) emit({ event: "creation-refused", errorName, refusalCode });
      emit({ event: "substitution-result", created: nativeCreated, errorName, ...(launch ? { launch } : {}),
        ...(refusalCode ? { refusalCode } : {}),
        error: String(error instanceof Error ? error.message : error), substitution });
      return;
    }
    owned.stderr.resume();
    const replied = await Promise.race([firstLine(owned.stdout).then((line) => (line as { replied?: unknown })?.replied === true, () => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), REPLY_MS))]);
    emit({ event: "substitution-result", created: true, replied, substitution });
    await command("dispose");
    owned.stdin.end();
    await owned.dispose();
    emit({ event: "disposed" });
  } finally {
    await owned?.dispose().catch(() => {});
    proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}
