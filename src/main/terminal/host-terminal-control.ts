/** Who controls one host terminal incarnation, and which output an approved agent command may disclose.
 * The user holds control by default. One approved command acquires a generation-bound agent lease; any user input, Take over,
 * Stop, purpose or binding loss revokes it synchronously, before the user's bytes reach the shell. Agent bytes pass the
 * lease check at the final write. Output is attributed when the PTY delivers it: only bytes received while the lease held
 * control enter that command's disclosure span, and a revoked span drops its undelivered parser tail. Bytes already written
 * to the operating system cannot be retracted; nothing here claims otherwise. */
import type { HostTerminalAgentInput, HostTerminalControlMode, HostTerminalControlState, TerminalSessionRef } from "../../shared/terminal-session.js";
import { PlainTextBuffer } from "./terminal-blocks.js";
import { trackTerminalCommand, type TerminalCommandEnd } from "./terminal-command-lifetime.js";

/** Characters a disclosure span keeps; the newest are kept when a command prints more. */
const HOST_DISCLOSURE_MAX_CHARS = 96 * 1024;
/** Completed spans kept per incarnation for their requesting conversation's continuation reads. */
const MAX_RETAINED_DISCLOSURES = 8;

/** Why an agent lease ended early. `turn-ended`: the user's turn that asked for the command is over, so nothing may still be disclosed to it. */
export type HostLeaseRevocation = "user-input" | "take-over" | "stop" | "purpose" | "binding" | "turn-ended" | "closed" | "editor-unconfirmed";

/** The output one approved command disclosed to the conversation that requested it. */
export interface HostTerminalDisclosure {
  readonly requestingSessionId: string;
  /** The user turn the command was approved and typed in; only that turn may read the span. */
  readonly turnId: string;
  readonly command: string;
  readonly cwd: string;
  readonly blockId: number;
  /** `running` while the lease holds; `done` after the authenticated exit marker arrived under it; `interrupted` when the lease
   * was revoked first (the command may still run, now in the user's period, and nothing further is disclosed). */
  readonly state: "running" | "done" | "interrupted";
  readonly exitCode: number | null;
  /** The span as plain text, with the same line rules as a command block: `\n` line ends, a carriage return rewrites its line, and the padding a shell
   * draws on the cursor row before its next prompt (zsh's end-of-line mark) is not output. */
  readonly output: string;
  /** Characters the command printed under the lease, before any were dropped. */
  readonly outputChars: number;
  /** Older output was dropped to stay within {@link HOST_DISCLOSURE_MAX_CHARS}. */
  readonly truncated: boolean;
  readonly interruption?: HostLeaseRevocation | "command-mismatch";
}

interface MutableDisclosure {
  requestingSessionId: string;
  turnId: string;
  command: string;
  cwd: string;
  blockId: number;
  state: HostTerminalDisclosure["state"];
  exitCode: number | null;
  /** Tail-only: the end of a long output is what the model needs, and the head budget is zero. */
  output: PlainTextBuffer;
  interruption?: HostLeaseRevocation | "command-mismatch";
}

/** One admitted command's control. Typing checks {@link HostTerminalControl.holds} before every byte. */
export interface HostAgentLease {
  readonly generation: number;
  readonly requestingSessionId: string;
  readonly turnId: string;
  readonly command: string;
  readonly cwd: string;
  /** Aborted when the lease is revoked or released: pending typing stops at its next await. */
  readonly signal: AbortSignal;
}

interface LeaseRecord extends HostAgentLease {
  readonly abort: AbortController;
  readonly wake: AbortController;
  endCommand?: (reason: TerminalCommandEnd) => void;
  disclosure?: MutableDisclosure;
  /** Detach from the PTY output stream; `flush` is true only for an authenticated completion under the lease. */
  detach?: (flush: boolean) => void;
}

export type HostAdmission =
  | { readonly ok: true; readonly lease: HostAgentLease }
  | { readonly ok: false; readonly reason: "agent-running" | "taken-over"; readonly message: string };

export class HostTerminalControl {
  private mode: HostTerminalControlMode = "available";
  private generation = 0;
  private lease: LeaseRecord | undefined;
  private readonly disclosures: MutableDisclosure[] = [];
  private readonly listeners = new Set<(state: HostTerminalControlState) => void>();

  /** `agentInput`: whether the current shell can take agent input. */
  constructor(private agentInput: HostTerminalAgentInput) {}

  setPwshEditorReady(ready: boolean): void {
    const input = ready ? "supported" : "powershell";
    if (input === this.agentInput) return;
    this.agentInput = input;
    this.changed();
  }

  state(): HostTerminalControlState {
    return {
      mode: this.mode,
      generation: this.generation,
      agentInput: this.agentInput,
      ...(this.lease === undefined ? {} : { command: this.lease.command, typed: this.lease.disclosure !== undefined }),
    };
  }

  onChange(listener: (state: HostTerminalControlState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Acquire the one agent lease for an approved command. Refused while another lease holds or after a take-over that was not handed back. */
  admit(requestingSessionId: string, turnId: string, command: string, cwd: string): HostAdmission {
    if (this.mode === "agent") return { ok: false, reason: "agent-running", message: "another approved agent command still holds this terminal" };
    if (this.mode === "taken-over") {
      return { ok: false, reason: "taken-over", message: "the user took over this terminal; they must hand it back before the agent can type again" };
    }
    const abort = new AbortController();
    this.generation += 1;
    const lease: LeaseRecord = { generation: this.generation, requestingSessionId, turnId, command, cwd, abort, signal: abort.signal, wake: new AbortController() };
    this.lease = lease;
    this.mode = "agent";
    this.changed();
    return { ok: true, lease };
  }

  /** The conversation the live lease types for, if one holds. */
  leaseSession(): string | undefined {
    return this.lease?.requestingSessionId;
  }

  /** True only while `lease` is the live lease. The final PTY write chokepoint asks this for every agent byte. */
  holds(lease: HostAgentLease): boolean {
    return this.lease !== undefined && this.lease === lease && this.lease.generation === this.generation && this.mode === "agent";
  }

  /** Start the lease's disclosure span at the block Enter opens. `attach` subscribes to that block's output and returns its detach. */
  beginDisclosure(lease: HostAgentLease, blockId: number, attach: (append: (text: string) => void) => (flush: boolean) => void): void {
    const record = this.liveRecord(lease);
    if (!record || record.disclosure) throw new Error("Host terminal disclosure requires the live lease before Enter.");
    const disclosure: MutableDisclosure = {
      requestingSessionId: record.requestingSessionId, turnId: record.turnId, command: record.command, cwd: record.cwd, blockId,
      state: "running", exitCode: null, output: new PlainTextBuffer(0, HOST_DISCLOSURE_MAX_CHARS),
    };
    record.disclosure = disclosure;
    this.retain(disclosure);
    record.detach = attach((text) => {
      // Attribution at receipt: output that arrives after a revocation belongs to the user's period.
      if (this.lease !== record || disclosure.state !== "running") return;
      disclosure.output.append(text);
    });
    this.changed();
  }

  /** The block's authenticated exit marker arrived while the lease held: flush its delivered tail, record the exit code, return control to the user. */
  complete(lease: HostAgentLease, exitCode: number | null): void {
    const record = this.liveRecord(lease);
    if (!record?.disclosure) return;
    record.detach?.(true);
    record.disclosure.state = "done";
    record.disclosure.exitCode = exitCode;
    this.endLease(record, "available");
  }

  /** The shell ran something other than the approved line: stop disclosure at once, as for a revocation. */
  mismatch(lease: HostAgentLease): void {
    const record = this.liveRecord(lease);
    if (!record) return;
    this.closeSpan(record, "command-mismatch");
    this.endLease(record, "taken-over");
  }

  /** Release an unused lease and return the generation of that release. */
  abandon(lease: HostAgentLease): number | undefined {
    const record = this.liveRecord(lease);
    if (!record || record.disclosure) return undefined;
    return this.endLease(record, "available");
  }

  /** Revoke the live lease, if any. Synchronous: callers forward user bytes only after this returns. Returns the revoked lease.
   * With no lease the generation still moves, so an approval card pending for this terminal no longer matches it and types nothing. */
  revoke(reason: HostLeaseRevocation): HostAgentLease | undefined {
    const record = this.lease;
    if (!record) {
      if (reason === "closed" && this.mode !== "available") {
        this.mode = "available";
        this.generation += 1;
        this.changed();
      } else if (reason !== "closed" && reason !== "turn-ended") {
        this.generation += 1;
        // Every keystroke lands here; the strip shows the mode, which did not change, so only explicit actions announce.
        if (reason !== "user-input") this.changed();
      }
      return undefined;
    }
    this.closeSpan(record, reason);
    this.endLease(record, reason === "closed" || reason === "turn-ended" ? "available" : "taken-over");
    return record;
  }

  /** The block the live lease pressed Enter for, if it has. */
  typedBlock(): number | undefined {
    return this.lease?.disclosure?.blockId;
  }

  /** The shell identified this block as the approved command in the approved directory. */
  authenticatedBlock(lease: HostAgentLease, windowId: number, ref: TerminalSessionRef): void {
    const record = this.liveRecord(lease);
    if (!record?.disclosure || record.endCommand) return;
    const { wake, turnId, requestingSessionId: sessionId } = record;
    record.endCommand = trackTerminalCommand({
      windowId, sessionId, turnId, tabId: ref.tabId, terminalSessionId: ref.terminalSessionId, blockId: record.disclosure.blockId,
    }, () => wake.abort());
  }

  /** The tool can begin waiting before or after the first authenticated marker. Latch a wake for this exact lease only. */
  foregroundWake(sessionId: string, turnId: string, blockId: number): AbortSignal | undefined {
    const lease = this.lease;
    return lease?.requestingSessionId === sessionId && lease.turnId === turnId && lease.disclosure?.blockId === blockId
      ? lease.wake.signal : undefined;
  }

  /** End `lease` because its user turn is over; a lease already gone is left alone. */
  endTurn(lease: HostAgentLease): void {
    if (this.holds(lease)) this.revoke("turn-ended");
  }

  /** Hand control back after a take-over. Allowed only at a fresh empty attested prompt; it enables the next admission and resumes nothing. */
  handBack(promptReady: boolean): { ok: true } | { ok: false; reason: "not-taken-over" | "prompt-not-ready"; message: string } {
    if (this.mode !== "taken-over") return { ok: false, reason: "not-taken-over", message: "the terminal is not taken over" };
    if (!promptReady) {
      return { ok: false, reason: "prompt-not-ready", message: "clear or run the line first; hand back needs an empty prompt" };
    }
    this.mode = "available";
    this.generation += 1;
    this.changed();
    return { ok: true };
  }

  /** The span `blockId` disclosed to `requestingSessionId` in user turn `turnId`, never another conversation's or another turn's. */
  disclosure(requestingSessionId: string, turnId: string, blockId: number): HostTerminalDisclosure | undefined {
    const found = this.disclosures.find((entry) => entry.blockId === blockId && entry.requestingSessionId === requestingSessionId
      && entry.turnId === turnId);
    return found === undefined ? undefined : snapshot(found);
  }

  private liveRecord(lease: HostAgentLease): LeaseRecord | undefined {
    return this.holds(lease) ? this.lease : undefined;
  }

  private closeSpan(record: LeaseRecord, reason: HostLeaseRevocation | "command-mismatch"): void {
    // Undelivered parser and redaction tails are discarded, so a token split at the revocation cannot carry user-period bytes.
    record.detach?.(false);
    record.detach = undefined;
    if (record.disclosure && record.disclosure.state === "running") {
      record.disclosure.state = "interrupted";
      record.disclosure.interruption = reason;
    }
  }

  private endLease(record: LeaseRecord, mode: HostTerminalControlMode): number {
    record.detach = undefined;
    this.lease = undefined;
    this.mode = mode;
    this.generation += 1;
    const generation = this.generation;
    record.endCommand?.(record.disclosure?.interruption ?? "done");
    record.abort.abort(new Error("host terminal agent lease ended"));
    this.changed();
    return generation;
  }

  private retain(disclosure: MutableDisclosure): void {
    this.disclosures.push(disclosure);
    while (this.disclosures.length > MAX_RETAINED_DISCLOSURES) this.disclosures.shift();
  }

  private changed(): void {
    const state = this.state();
    for (const listener of [...this.listeners]) listener(state);
  }
}

function snapshot(entry: MutableDisclosure): HostTerminalDisclosure {
  return {
    requestingSessionId: entry.requestingSessionId, turnId: entry.turnId, command: entry.command, cwd: entry.cwd, blockId: entry.blockId,
    state: entry.state, exitCode: entry.exitCode, output: entry.output.text(), outputChars: entry.output.chars(), truncated: entry.output.truncated(),
    ...(entry.interruption === undefined ? {} : { interruption: entry.interruption }),
  };
}
