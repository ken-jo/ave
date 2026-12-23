import { OBSERVATION_LIMITS } from "../shared/agent-observation.js";

/** The agent tab's existing in-process page session; never a new debugging endpoint. */
export interface ScreencastTransport {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
  /** Debugger detach or target destruction. A transient empty URL during a commit is not a close. */
  onClose(listener: (reason: string) => void): () => void;
  /** Optional bounded fallback capture used only when screencast frames wedge across repeated re-arms. */
  captureFallbackFrame?(): Promise<{ data: string; width: number; height: number } | null>;
}

export interface ScreencastFrame { frame: number; data: string; width: number; height: number }

export interface ScreencastCallbacks {
  frame(frame: ScreencastFrame): void;
  /** Recovery requires live authority both at capture and at publication. */
  canRecover?(): boolean;
  /** The previous real frame stays visible but is no longer current. */
  updating(): void;
  /** Called once, when the transport closes or a command fails. */
  ended(error: Error): void;
  /** A uniform (blank or black) frame, as painted at a cross-document commit. */
  isBlank(data: string): boolean;
}

export class ScreencastClosedError extends Error {
  constructor(reason: string) {
    super(`Browser preview session closed (${reason}).`);
    this.name = "ScreencastClosedError";
  }
}

const START_PARAMS = Object.freeze({
  format: "jpeg",
  quality: OBSERVATION_LIMITS.previewJpegQuality,
  maxWidth: OBSERVATION_LIMITS.previewMaxWidth,
  maxHeight: OBSERVATION_LIMITS.previewMaxHeight,
  // A static page may paint only once; admit that first frame and cap forwarding separately.
  everyNthFrame: 1,
});

const WEDGE_REARM_THRESHOLD = 2;

/**
 * One screencast bound to one exact page session. Chromium frames are acknowledged on receipt; forwarding is bounded
 * separately by frame interval, frame size and one unrendered frame in flight.
 */
export class BrowserScreencast {
  private readonly pending = new Set<(error: Error) => void>();
  private stopEvents: (() => void) | undefined;
  private stopCloseListener: (() => void) | undefined;
  private armed = false;
  private finished = false;
  private stopAttempted = false;
  private stopSucceeded = false;
  private stopping: Promise<void> | undefined;
  private closedReason: string | undefined;
  private rearming: Promise<void> | undefined;
  private rearmAgain = false;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private consecutiveRearms = 0;
  private fallbackInFlight = false;
  private generation = 0;
  private queuedRecovery = false;
  private queued: Omit<ScreencastFrame, "frame"> | undefined;
  private inFlight: number | null = null;
  private lastSentAt = -Infinity;
  private committedAt = -Infinity;
  private hasShownFrame = false;
  private pageHidden = false;
  private frameNumber = 0;
  private lastDelivered: Omit<ScreencastFrame, "frame"> | undefined;

  constructor(private readonly transport: ScreencastTransport, private readonly callbacks: ScreencastCallbacks) {}

  start(): void {
    if (this.armed || this.finished) throw new Error("Browser preview screencast already started.");
    this.armed = true;
    this.stopEvents = this.transport.onEvent((method, params) => this.onEvent(method, params));
    this.stopCloseListener = this.transport.onClose((reason) => this.close(reason));
    if (this.finished) {
      this.releaseClose();
      return;
    }
    this.track(this.command("Page.startScreencast", START_PARAMS));
    this.watch();
  }

  /** Chromium invalidates the screencast client across cross-document commits; frames simply stop. */
  navigationCommitted(): void {
    if (!this.armed) return;
    this.generation++;
    this.queued = undefined;
    this.queuedRecovery = false;
    this.committedAt = Date.now();
    this.lastDelivered = undefined;
    this.callbacks.updating();
    this.rearm();
  }

  rendered(frame: number): void {
    if (!this.armed || frame !== this.inFlight) return;
    this.inFlight = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.flush();
  }

  /**
   * Stops forwarding at once and sends the stop command on the same session. The close listener stays until a stop
   * succeeds or the session closes, so a failed stop can be retried without reporting false success.
   */
  stop(): Promise<void> {
    if (this.stopSucceeded || (this.finished && !this.stopAttempted)) return Promise.resolve();
    if (!this.stopAttempted) {
      this.stopAttempted = true;
      this.finish(false);
    }
    if (this.closedReason !== undefined) {
      this.stopSucceeded = true;
      this.releaseClose();
      return Promise.resolve();
    }
    if (this.stopping) return this.stopping;
    const stopping = this.command("Page.stopScreencast").then(() => {
      this.stopSucceeded = true;
      this.releaseClose();
    });
    this.stopping = stopping;
    void stopping.then(() => { if (this.stopping === stopping) this.stopping = undefined; },
      () => { if (this.stopping === stopping) this.stopping = undefined; });
    return stopping;
  }

  private onEvent(method: string, params: Record<string, unknown>): void {
    if (method === "Page.screencastVisibilityChanged") {
      if (!this.armed || typeof params.visible !== "boolean") return;
      // A hidden page paints nothing; silence is expected, so the watchdog waits until the page is visible again.
      this.pageHidden = !params.visible;
      if (this.pageHidden) this.callbacks.updating();
      this.watch();
      return;
    }
    if (method !== "Page.screencastFrame") return;
    const sessionId = params.sessionId;
    if (!Number.isSafeInteger(sessionId)) { this.fail(new Error("Invalid browser preview frame acknowledgement id.")); return; }
    // Acknowledge first, independently of renderer delivery, or Chromium throttles and then stops.
    this.track(this.command("Page.screencastFrameAck", { sessionId }));
    if (!this.armed) return;
    this.consecutiveRearms = 0;
    this.stopFallbackPolling();
    this.watch();
    const data = params.data;
    const metadata = params.metadata as { deviceWidth?: unknown; deviceHeight?: unknown } | undefined;
    if (typeof data !== "string" || data.length === 0) { this.fail(new Error("Invalid browser preview frame.")); return; }
    if (data.length > OBSERVATION_LIMITS.previewMaxFrameChars) { this.callbacks.updating(); return; }
    // Decoding is needed only to protect an earlier frame during a commit; other frames are forwarded unexamined.
    if (this.hasShownFrame && Date.now() - this.committedAt < OBSERVATION_LIMITS.previewCommitBlankMs && this.callbacks.isBlank(data)) {
      this.callbacks.updating();
      return;
    }
    this.hasShownFrame = true;
    const size = (value: unknown, limit: number) => typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.min(Math.round(value), limit) : limit;
    const next = { data, width: size(metadata?.deviceWidth, 100_000), height: size(metadata?.deviceHeight, 100_000) };
    const prev = this.queued ?? this.lastDelivered;
    if (prev && prev.data === next.data && prev.width === next.width && prev.height === next.height) return;
    this.queuedRecovery = false;
    this.queued = next;
    this.flush();
  }

  private flush(): void {
    if (!this.armed || !this.queued || this.flushTimer) return;
    // A frame the renderer never reported painted must not stall the preview. The timer owns that expiry: a static page
    // only repeats the queued picture, so no later frame would flush it.
    const wait = this.lastSentAt - Date.now()
      + (this.inFlight === null ? OBSERVATION_LIMITS.previewMinFrameIntervalMs : OBSERVATION_LIMITS.previewSilenceMs);
    if (wait > 0) {
      this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flush(); }, wait);
      return;
    }
    const queued = this.queued;
    this.queued = undefined;
    if (this.queuedRecovery && !this.callbacks.canRecover?.()) return;
    this.lastDelivered = queued;
    this.frameNumber += 1;
    this.inFlight = this.frameNumber;
    this.lastSentAt = Date.now();
    this.callbacks.frame({ frame: this.frameNumber, ...queued });
  }

  private watch(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = undefined;
    if (this.pageHidden) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      if (!this.armed || this.pageHidden) return;
      this.rearm();
      this.consecutiveRearms += 1;
      if (this.consecutiveRearms >= WEDGE_REARM_THRESHOLD) {
        this.scheduleFallbackCapture(true);
      }
      this.watch();
    }, OBSERVATION_LIMITS.previewSilenceMs);
  }

  private scheduleFallbackCapture(immediate: boolean): void {
    if (!this.armed || this.pageHidden || typeof this.transport.captureFallbackFrame !== "function") return;
    if (immediate) {
      this.stopFallbackPolling();
      void this.runFallbackCapture();
      return;
    }
    if (this.fallbackTimer) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      void this.runFallbackCapture();
    }, OBSERVATION_LIMITS.previewMinFrameIntervalMs);
  }

  private async runFallbackCapture(): Promise<void> {
    if (!this.armed || this.pageHidden || this.fallbackInFlight || typeof this.transport.captureFallbackFrame !== "function") return;
    if (!this.callbacks.canRecover?.()) return;
    const generation = this.generation;
    this.fallbackInFlight = true;
    try {
      const captured = await this.transport.captureFallbackFrame();
      if (!captured || !this.armed || this.generation !== generation || !this.callbacks.canRecover() || this.pageHidden || this.consecutiveRearms < WEDGE_REARM_THRESHOLD) return;
      if (!captured.data || captured.data.length > OBSERVATION_LIMITS.previewMaxFrameChars) return;
      this.hasShownFrame = true;
      const next = {
        data: captured.data,
        width: Math.min(Math.max(1, Math.round(captured.width)), 100_000),
        height: Math.min(Math.max(1, Math.round(captured.height)), 100_000),
      };
      const prev = this.queued ?? this.lastDelivered;
      if (!prev || prev.data !== next.data || prev.width !== next.width || prev.height !== next.height) {
        this.queuedRecovery = true;
        this.queued = next;
        this.flush();
      }
    } catch (error) {
      if (!(error instanceof ScreencastClosedError)) {
        console.warn("[browser-screencast] wedge fallback capture failed", error);
      }
    } finally {
      this.fallbackInFlight = false;
      if (this.armed && !this.pageHidden && this.consecutiveRearms >= WEDGE_REARM_THRESHOLD) {
        this.scheduleFallbackCapture(false);
      }
    }
  }

  private stopFallbackPolling(): void {
    if (this.fallbackTimer) clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }

  private rearm(): void {
    if (this.rearming) { this.rearmAgain = true; return; }
    const run = async (): Promise<void> => {
      do {
        this.rearmAgain = false;
        await this.command("Page.stopScreencast");
        if (!this.armed) return;
        await this.command("Page.startScreencast", START_PARAMS);
      } while (this.rearmAgain && this.armed);
    };
    const current = run();
    this.rearming = current;
    this.track(current.finally(() => { if (this.rearming === current) this.rearming = undefined; }));
  }

  /** Every command settles when the session closes, with a clear closed error instead of a later timeout. */
  private command(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closedReason !== undefined) return Promise.reject(new ScreencastClosedError(this.closedReason));
    return new Promise((resolve, reject) => {
      const settle = (error: Error) => { this.pending.delete(settle); reject(error); };
      this.pending.add(settle);
      this.transport.send(method, params).then((value) => { this.pending.delete(settle); resolve(value); }, (error: unknown) => {
        settle(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private track(work: Promise<unknown>): void {
    work.then(undefined, (error: unknown) => {
      if (error instanceof ScreencastClosedError) return; // close() already ended this preview with the same error.
      this.fail(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private close(reason: string): void {
    if (this.closedReason !== undefined) return;
    this.closedReason = reason;
    const error = new ScreencastClosedError(reason);
    for (const reject of [...this.pending]) reject(error);
    this.pending.clear();
    this.releaseClose();
    this.fail(error);
  }

  private releaseClose(): void {
    this.stopCloseListener?.();
    this.stopCloseListener = undefined;
  }

  private fail(error: Error): void {
    if (this.finished) return;
    this.finish(true);
    this.callbacks.ended(error);
  }

  private finish(releaseClose: boolean): void {
    this.finished = true;
    this.armed = false;
    this.queued = undefined;
    this.lastDelivered = undefined;
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.stopFallbackPolling();
    this.watchdog = undefined;
    this.flushTimer = undefined;
    this.stopEvents?.();
    this.stopEvents = undefined;
    // A failure ends everything; a normal stop keeps listening for close until its command settles.
    if (releaseClose) this.releaseClose();
  }
}
