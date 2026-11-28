// The packaged main's release-gate holders: two UI-enabled containers, each behind its own production egress lease
// and relay, so the host-side driver can measure contract fields 8-13 on the copied package.
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import { openMxcEgressLease } from "../../src/permissions/egress-host-listener.js";
import { openEgressInvocation, type EgressInvocation } from "../../src/permissions/egress-invocations.js";
import { egressRelayViolationLines, isEgressRelayListener, startEgressRelayService, stopEgressRelayService } from "../../src/permissions/egress-relay/relay.js";
import { spawnMxcExtensionProcessForDiagnostics, type MxcProcessLifecycleEvent, type OwnedMxcExtensionProcess } from "../../src/permissions/mxc-extension-process.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { buildProbeFilesystem } from "./filesystem-policy.mjs";
// @ts-expect-error standalone probe helpers intentionally have no declaration output
import { safeEnvironment, windowsQuote } from "./probe-common.mjs";

type Holder = "a" | "b";
interface Plan {
  readonly lan: string;
  readonly grant: string;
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
  readonly onClassify: (handler: (ports: readonly number[]) => void) => void;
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

export async function runReleaseGateHolders(context: ReleaseGateContext): Promise<void> {
  const { runDirectory, token, emit, command, inspector, retained } = context;
  const plan = JSON.parse(await readFile(path.join(runDirectory, "plan.json"), "utf8")) as Plan;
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
      const policy = buildProbeFilesystem(process.execPath, runDirectory, process.env.SYSTEMROOT);
      if (holder === "a") policy.filesystem.readwritePaths.push(path.win32.normalize(plan.grant));
      const args = [path.join(directory, "fixture.mjs"), holder === "a" ? "release-gate" : "release-gate-peer", token, String(TOOL_TIMEOUT_POLICY.processGroupPollMs)];
      return {
        command: [process.execPath, ...args].map(windowsQuote).join(" "),
        containment: { type: "processcontainer", config: { filesystem: { enumeratePaths: policy.enumeratePaths } } },
        workingDirectory: directory, environment: safeEnvironment(directory), inheritDefaultEnvironment: false,
        filesystem: policy.filesystem,
        network: { egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" }, runtimeConfig: { networkProxy: proxyUrl } },
        ui: { disable: false, clipboard: "none", allowInputInjection: false },
      };
    };
    const lifecycle = (holder: Holder) => {
      const supervisors: unknown[] = [];
      return (event: MxcProcessLifecycleEvent): void => {
        emit({ event: "lifecycle", holder, ...event });
        if (event.type === "supervisor-started") {
          const handle = inspector.open(0x00101001, false, event.pid);
          if (!handle) throw new Error("Cannot pin the newly spawned supervisor");
          supervisors.push(handle); retained.push(handle);
          const identity = inspector.identity(handle);
          emit({ event: "supervisor-pinned", holder, pid: event.pid, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath });
        }
        if (event.type === "native-created") {
          const source = supervisors[0];
          if (!source) throw new Error("Cannot transfer container without a pinned supervisor");
          const handle = inspector.duplicateProcessHandle(source, event.processHandle);
          retained.push(handle);
          if (inspector.pid(handle) !== event.id) throw new Error("Transferred container PID mismatch");
          const identity = inspector.identity(handle);
          emit({ event: "container-pinned", holder, pid: event.id, handle: inspector.handleValue(handle), createdAt: identity.createdAt.toString(), imagePath: identity.imagePath });
        }
      };
    };
    context.onClassify((ports) => emit({ event: "port-classes", ports: ports.map((port) => ({ port, egress: isEgressRelayListener("127.0.0.1", port) })) }));
    emit({ event: "main-ready", pid: process.pid });
    await command("begin");
    owned.push(await spawnMxcExtensionProcessForDiagnostics(request("a", leaseA.url), { onLifecycle: lifecycle("a") }));
    owned.push(await spawnMxcExtensionProcessForDiagnostics(request("b", leaseB.url), { onLifecycle: lifecycle("b") }));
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
    emit({ event: "release-gate-results", holder, peer, asks,
      violations: { a: egressRelayViolationLines(invocations.a!.token), b: egressRelayViolationLines(invocations.b!.token) } });
    await command("dispose");
    for (const child of owned) child.stdin.end();
    await Promise.all(owned.map((child) => child.dispose()));
    await Promise.all(leases.splice(0).map((opened) => opened.close()));
    for (const invocation of Object.values(invocations)) invocation?.release();
    await stopEgressRelayService();
    emit({ event: "disposed" });
  } finally {
    await Promise.allSettled(owned.map((child) => child.dispose()));
    await Promise.allSettled(leases.map((opened) => opened.close()));
    for (const invocation of Object.values(invocations)) invocation?.release();
    await stopEgressRelayService().catch(() => {});
  }
}
