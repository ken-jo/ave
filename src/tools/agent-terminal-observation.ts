import type { CommandNotRunReason, ObservationIdentity, TerminalObservedCommand, TerminalObservationDecision, TerminalOutputAvailability } from "../shared/agent-observation.js";
import { currentAgentObservationIdentity, refusedCommandObservationIdentity } from "./agent-observation-context.js";

export interface AgentTerminalObservationInput {
  kind: "shell" | "terminal";
  command: string;
  cwd: string;
  sandbox: TerminalObservedCommand["sandbox"];
  /** The issued route, or undefined for an observation with no shell plan. */
  readonly route: TerminalObservedCommand["route"];
  tabId?: string;
  terminalSessionId?: string;
  outputAvailability?: TerminalOutputAvailability;
  /** A checked shell result stays private until revalidation: keep its output out of snapshots until {@link AgentTerminalObservationLease.releaseHeldOutput}. Requires `on-completion`. */
  outputHeld?: true;
}

export interface ObservedCommandExit extends Pick<TerminalObservedCommand, "exitCode" | "timedOut" | "signal"> {
  status?: Exclude<TerminalObservedCommand["status"], "running" | "not-run">;
}

export type ObservedCommandOutcome =
  | ({ kind: "ran" } & ObservedCommandExit)
  | { kind: "not-run"; reason: CommandNotRunReason };

export interface AgentTerminalObservationLease {
  readonly signal: AbortSignal;
  write(text: string, options?: { truncated?: boolean }): void;
  /** Settles against the issued route captured when this lease opened. */
  finish(outcome: ObservedCommandOutcome): void;
  setNextCwd?(cwd: string): void;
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
export function beginAgentTerminalObservation(input: AgentTerminalObservationInput): AgentTerminalObservationLease | undefined {
  const identity = currentAgentObservationIdentity();
  return identity ? sink?.start(identity, input) : undefined;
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
  input: Pick<AgentTerminalObservationInput, "command" | "cwd" | "route">,
  reason: CommandNotRunReason,
): void {
  const identity = refusedCommandObservationIdentity(sessionId, toolUseId);
  if (identity === undefined) return;
  sink?.start(identity, { kind: "shell", ...input, sandbox: { mode: "unconfined", detail: reason } })
    .finish({ kind: "not-run", reason });
}
