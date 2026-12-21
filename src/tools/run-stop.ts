interface RunCall {
  acting: boolean;
  abort: AbortController;
  refusal?: (content: string) => void;
}

/** The first stop wins. Only calls already acting and the call reporting a refusal may finish. */
export class RunStop {
  private readonly inFlight = new Set<RunCall>();
  private stoppedBy?: Promise<string>;

  constructor(private readonly refusalText: string, private readonly onIdle: () => void) {}

  stopped(): Promise<string> | undefined {
    return this.stoppedBy;
  }

  private stopRun(reason: Promise<string>, cause: Error, refusedCall?: RunCall): boolean {
    if (this.stoppedBy !== undefined) return false;
    this.stoppedBy = reason;
    for (const call of this.inFlight) {
      if (!call.acting && call !== refusedCall) call.abort.abort(cause);
    }
    return true;
  }

  interrupt(reason: string, cause: Error): void {
    this.stopRun(Promise.resolve(reason), cause);
    if (this.inFlight.size === 0) this.onIdle();
  }

  refused(reason: string): void {
    this.stopRun(Promise.resolve(reason), new Error(reason));
  }

  /** Stop siblings at the refusal decision, before the refusing call returns its final text. */
  begin() {
    const call: RunCall = { acting: false, abort: new AbortController() };
    if (this.stoppedBy !== undefined) call.abort.abort(new Error("this script was stopped"));
    this.inFlight.add(call);
    return {
      signal: call.abort.signal,
      acting() { if (!call.abort.signal.aborted) call.acting = true; },
      refused: () => {
        if (call.refusal !== undefined) return;
        let settle!: (content: string) => void;
        const reason = new Promise<string>((resolve) => { settle = resolve; });
        if (this.stopRun(reason, new Error("a host refusal stopped this script"), call)) call.refusal = settle;
      },
      settled: (content: string) => { call.refusal?.(content || this.refusalText); },
      end: () => {
        // A refused call that ended without a result still releases the calls waiting on its text.
        call.refusal?.(this.refusalText);
        this.inFlight.delete(call);
        if (this.inFlight.size === 0) this.onIdle();
      },
    };
  }
}
