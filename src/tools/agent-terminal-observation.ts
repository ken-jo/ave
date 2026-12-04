import type { CommandNotRunReason, CommandRoute, ObservationIdentity, TerminalObservedCommand, TerminalObservationDecision, TerminalOutputAvailability } from "../shared/agent-observation.js";
import { currentAgentObservationIdentity, refusedCommandObservationIdentity, requireObservedCommandRoute } from "./agent-observation-context.js";

export type AgentTerminalObservationInput = {
  command: string;
  cwd: string;
  sandbox: TerminalObservedCommand["sandbox"];
  tabId?: string;
  terminalSessionId?: string;
  outputAvailability?: TerminalOutputAvailability;
  /** A checked shell result stays private until revalidation: keep its output out of snapshots until {@link AgentTerminalObservationLease.releaseHeldOutput}. Requires `on-completion`. */
  outputHeld?: true;
} & ({ kind: "shell"; readonly route: CommandRoute } | { kind: "terminal"; readonly route: undefined });

export interface ObservedCommandExit extends Pick<TerminalObservedCommand, "exitCode" | "timedOut" | "signal" | "cleanupUnverified"> {
  status?: Exclude<TerminalObservedCommand["status"], "running" | "not-run">;
}

/** Pre-handoff evidence permits `not-run`. After handoff, `ran` with a null exit code means there was no exit report. */
export type ObservedCommandOutcome =
  | ({ kind: "ran" } & ObservedCommandExit)
  | { kind: "not-run"; reason: CommandNotRunReason };

export interface AgentTerminalObservationLease {
  readonly signal: AbortSignal;
  write(text: string, options?: { truncated?: boolean }): void;
  /** Settles against the issued route captured when this lease opened. */
  finish(outcome: ObservedCommandOutcome): void;
  setNextCwd?(cwd: string): void;
  markBackground?(shellId: string, holdsHostGit?: boolean): void;
  bindEgress(token: string, attribution?: TerminalObservationDecision["attribution"]): void;
  /** After the command finished: publish held output if the result was validated, otherwise discard it. Only for `outputHeld` leases. */
  releaseHeldOutput(validated: boolean): void;
  revoke(): void;
}

export type AgentTerminalEgressDecision = Omit<TerminalObservationDecision, "kind" | "attribution" | "ts">;

export interface AgentTerminalObservationSink {
  start(identity: ObservationIdentity, input: AgentTerminalObservationInput): AgentTerminalObservationLease;
  egress(token: string, decision: AgentTerminalEgressDecision): void;
  releaseSessions(ended: (sessionId: string) => boolean): void;
}

let sink: AgentTerminalObservationSink | undefined;

/** Installed only by the local desktop observation owner. */
export function setAgentTerminalObservationSink(value: AgentTerminalObservationSink | undefined): void {
  sink = value;
}

/** Tool metadata, terminal lanes and output markers cannot create model-turn authority. */
export function beginAgentTerminalObservation(input: Extract<AgentTerminalObservationInput, { kind: "terminal" }>): AgentTerminalObservationLease | undefined {
  const identity = currentAgentObservationIdentity();
  return identity ? sink?.start(identity, input) : undefined;
}

type ShellObservationInput = Pick<AgentTerminalObservationInput, "command" | "cwd" | "outputAvailability" | "outputHeld">;

function openShellObservation(identity: ObservationIdentity, input: ShellObservationInput, route: CommandRoute) {
  const sandbox: TerminalObservedCommand["sandbox"] = route.kind === "contained"
    ? { mode: "isolated", detail: "filesystem/process confinement" }
    : route.kind === "disposable" ? { mode: "disposable", detail: "disposable-container" }
      : { mode: "unconfined", detail: route.reason };
  return sink?.start(identity, { kind: "shell", ...input, route, sandbox });
}

export function beginShellCommandObservation(input: ShellObservationInput): AgentTerminalObservationLease | undefined {
  const identity = currentAgentObservationIdentity();
  return identity && sink ? openShellObservation(identity, input, requireObservedCommandRoute()) : undefined;
}

export function observeAgentTerminalEgressDecision(token: string | undefined, decision: AgentTerminalEgressDecision): void {
  if (token !== undefined) sink?.egress(token, decision);
}

export function releaseAgentTerminalObservationSessions(ended: (sessionId: string) => boolean): void {
  sink?.releaseSessions(ended);
}

/** A policy refusal has a terminal block but never enters the effect observation scope. */
export function observeRefusedShellCommand(
  sessionId: string | undefined, toolUseId: string,
  input: Pick<ShellObservationInput, "command" | "cwd">, route: CommandRoute,
  reason: CommandNotRunReason,
): void {
  const identity = refusedCommandObservationIdentity(sessionId, toolUseId);
  if (identity === undefined) return;
  openShellObservation(identity, input, route)?.finish({ kind: "not-run", reason });
}
