import * as os from "node:os";
import { clearIntervalSafe, clearTimeoutSafe } from "../lib/clear-timer.js";
import { createLogger } from "../lib/logger.js";
const log = createLogger("idle-scheduler");

export type IdleState =
  | "RUNNING"
  | "IDLE_SCAN"
  | "THROTTLED"
  | "PAUSED"
  | "RESUME_DELAY";

/** The scan ended only because the CPU is busy; the person is still away. */
export const CPU_BUSY_REASON = "cpu-busy";

export interface PowerMonitorLike {
  getSystemIdleTime(): Promise<number>;

  onBatteryPower?: boolean;

  on(event: string, handler: (...args: unknown[]) => void): unknown;

  removeListener?(event: string, handler: (...args: unknown[]) => void): unknown;

  off?(event: string, handler: (...args: unknown[]) => void): unknown;

  removeAllListeners(event?: string): unknown;
}

export interface IdleSchedulerOptions {

  powerMonitor?: PowerMonitorLike;
  idleThresholdSec?: number; // default 60
  cpuEmaAlpha?: number;
  cpuEmaThreshold?: number; // default 0.40
  cpuSpikeThreshold?: number; // default 0.70
  conversationCooldownMs?: number; // default 30000

  keystrokeCooldownMs?: number;
  resumeDelayMs?: number; // default 90000
  tickIntervalMs?: number; // default 1000

  logger?: (message: string) => void;
}

// State transition listener. Fires after every state change with (newState, oldState, reason). boot.ts wires this to invoke RoutineEngine.runRoutine()
// when entering IDLE_SCAN.
export type IdleStateChangeListener = (
  newState: IdleState,
  oldState: IdleState,
  reason: string,
) => void;

export class IdleSchedulerService {
  private state: IdleState = "RUNNING";

  private cpuEma = 0;
  private lastConversationAt = 0;
  private lastKeystrokeAt = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;
  private prevCpuTimes: ReturnType<typeof os.cpus> = [];

  private sampleGeneration = 0;
  private pausedForHeat = false;
  private powerSubscribed = false;
  private readonly listeners: Array<{ event: string; handler: (...args: unknown[]) => void }> = [];
  private readonly stateChangeListeners = new Set<IdleStateChangeListener>();

  private readonly idleThresholdSec: number;
  private readonly cpuEmaAlpha: number;
  private readonly cpuEmaThreshold: number;
  private readonly cpuSpikeThreshold: number;
  private readonly conversationCooldownMs: number;
  private readonly keystrokeCooldownMs: number;

  private readonly resumeDelayMs: number;
  private readonly tickIntervalMs: number;
  private readonly logger: (message: string) => void;

  constructor(private readonly opts: IdleSchedulerOptions) {
    this.idleThresholdSec = opts.idleThresholdSec ?? 60;
    this.cpuEmaAlpha = opts.cpuEmaAlpha ?? 0.1;
    this.cpuEmaThreshold = opts.cpuEmaThreshold ?? 0.4;
    this.cpuSpikeThreshold = opts.cpuSpikeThreshold ?? 0.7;
    this.conversationCooldownMs = opts.conversationCooldownMs ?? 30_000;

    this.keystrokeCooldownMs = opts.keystrokeCooldownMs ?? 10_000;
    this.resumeDelayMs = opts.resumeDelayMs ?? 90_000;
    this.tickIntervalMs = opts.tickIntervalMs ?? 1000;
    this.logger = opts.logger ?? ((msg) => log.info(msg));
    this.prevCpuTimes = os.cpus();
  }

  start(): void {
    if (this.tickTimer) return;

    const pm = this.opts.powerMonitor;
    if (pm && !this.powerSubscribed) {
      this.subscribeListener(pm, "suspend", () => this._transition("PAUSED", "suspend"));
      this.subscribeListener(pm, "resume", () => this._transition("RESUME_DELAY", "resume"));
      this.subscribeListener(pm, "on-ac", () => this._reevaluate("on-ac"));
      this.subscribeListener(pm, "on-battery", () => this._reevaluate("on-battery"));

      try {
        this.subscribeListener(pm, "thermal-state-change", (...args: unknown[]) => {
          const thermalState = args[0];
          if (thermalState === "critical" || thermalState === "serious") {
            if (this.state === "PAUSED" || this.state === "RESUME_DELAY") return;
            this.pausedForHeat = true;
            this._transition("PAUSED", `thermal-${thermalState}`);
          } else if (this.pausedForHeat && this.state === "PAUSED") {
            this._transition("RUNNING", "thermal-recovered");
          }
        });
      } catch {
        // not supported on platform
      }
      this.powerSubscribed = true;
    }

    this.tickTimer = setInterval(() => this._tick(), this.tickIntervalMs);
    this.tickTimer.unref?.();
  }

  stop(): void {
    this.sampleGeneration++;
    this.tickTimer = clearIntervalSafe(this.tickTimer);
    this.resumeTimer = clearTimeoutSafe(this.resumeTimer);
    const pm = this.opts.powerMonitor;
    if (pm && this.powerSubscribed) {
      // 구독한 리스너만 제거하여 공유 powerMonitor에 영향 최소화
      for (const { event, handler } of this.listeners) {
        const detach = pm.removeListener ?? pm.off;
        if (typeof detach === "function") {
          try {
            detach.call(pm, event, handler);
          } catch {
            // ignore
          }
        }
      }
      this.listeners.length = 0;
      this.powerSubscribed = false;
    }
  }

  // ConversationLoop가 turn 완료 시 호출
  signalConversation(): void {
    this.sampleGeneration++;
    this.lastConversationAt = Date.now();
    if (this.state === "IDLE_SCAN") {
      this._transition("RUNNING", "conversation");
    }
  }

  // Renderer/IPC가 keystroke 감지 시 호출
  signalKeystroke(): void {
    this.sampleGeneration++;
    this.lastKeystrokeAt = Date.now();
    if (this.state === "IDLE_SCAN") {
      this._transition("THROTTLED", "keystroke");
    }
  }

  getState(): IdleState {
    return this.state;
  }

  addStateChangeListener(listener: IdleStateChangeListener): () => void {
    this.stateChangeListeners.add(listener);
    return () => {
      this.stateChangeListeners.delete(listener);
    };
  }

  getMetrics(): {
    state: IdleState;
    cpuEma: number;

    lastConversationAt: number;
    lastKeystrokeAt: number;
  } {
    return {
      state: this.state,
      cpuEma: this.cpuEma,

      lastConversationAt: this.lastConversationAt,
      lastKeystrokeAt: this.lastKeystrokeAt,
    };
  }

  // 테스트 전용: 내부 tick을 수동 호출. 실제 setInterval 없이 단위 테스트 가능. 프로덕션 코드는 start()를 사용할 것.
  _testTick(): Promise<void> {
    return this._tick();
  }

  // 테스트 전용: 상태 강제 전이.
  _testForceTransition(newState: IdleState, reason = "test"): void {
    this._transition(newState, reason);
  }

  // 테스트 전용: cpuEma 강제 설정.
  _testSetCpuEma(value: number): void {
    this.cpuEma = value;
  }

  // 테스트 전용: 대화/키 마지막 시각 강제 설정.
  _testSetLastConversation(ts: number): void {
    this.lastConversationAt = ts;
  }

  // 테스트 전용: 조건 재평가 트리거.
  _testReevaluate(reason = "test"): Promise<void> {
    return this._reevaluate(reason);
  }

  private subscribeListener(
    pm: PowerMonitorLike,
    event: string,
    handler: (...args: unknown[]) => void,
  ): void {
    pm.on(event, handler);
    this.listeners.push({ event, handler });
  }

  private _tick(): Promise<void> {
    this._updateCpuEma();
    return this._reevaluate("tick");
  }

  private _updateCpuEma(): void {
    // os.cpus()의 idle/total 차이로 간이 CPU 사용률 계산
    const now = os.cpus();
    let totalDelta = 0;
    let idleDelta = 0;
    for (let i = 0; i < now.length; i++) {
      const prev = this.prevCpuTimes[i];
      if (!prev) continue;
      const nowTotal = Object.values(now[i].times).reduce((a, b) => a + b, 0);
      const prevTotal = Object.values(prev.times).reduce((a, b) => a + b, 0);
      totalDelta += nowTotal - prevTotal;
      idleDelta += now[i].times.idle - prev.times.idle;
    }
    if (totalDelta > 0) {
      const usage = 1 - idleDelta / totalDelta;
      // EMA (α 기본 0.1, 5분 window 근사)
      this.cpuEma = this.cpuEma * (1 - this.cpuEmaAlpha) + usage * this.cpuEmaAlpha;
    }
    this.prevCpuTimes = now;
  }

  private _transition(newState: IdleState, reason: string): void {
    this.sampleGeneration++;
    if (this.state === newState) return;
    const old = this.state;
    this.state = newState;
    if (old === "PAUSED") this.pausedForHeat = false;
    this.logger(`[idle-scheduler] ${old} → ${newState} (${reason})`);

    // Notify listeners (boot.ts wires the RoutineEngine handoff here). Swallow listener errors — scheduler must never throw.
    for (const listener of this.stateChangeListeners) {
      try {
        listener(newState, old, reason);
      } catch (err) {
        this.logger(`[idle-scheduler] stateChangeListener threw: ${(err as Error).message}`);
      }
    }

    if (newState === "RESUME_DELAY") {
      this.resumeTimer = clearTimeoutSafe(this.resumeTimer);
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        this._transition("RUNNING", "resume-delay-end");
        this._reevaluate("post-resume");
      }, this.resumeDelayMs);
    }
  }

  private async _reevaluate(_reason: string): Promise<void> {
    const generation = ++this.sampleGeneration;
    // PAUSED/RESUME_DELAY는 자동 재평가에서 빠지지 않음 — 명시적 transition 필요
    if (this.state === "PAUSED" || this.state === "RESUME_DELAY") return;

    const pm = this.opts.powerMonitor;

    // CPU spike 감지 (10초 평균 상회) → THROTTLED
    if (this.state === "IDLE_SCAN" && this.cpuEma > this.cpuSpikeThreshold) {
      this._transition("THROTTLED", `${CPU_BUSY_REASON} ${this.cpuEma.toFixed(2)}`);
      return;
    }

    // Battery 저전력 + unplugged → PAUSED
    if (pm && pm.onBatteryPower === true) {
      // battery level은 Electron API 직접 지원 없음 — onBatteryPower만 신뢰. 저배터리 강제 정지는 HostApi.getBatteryLevel() 등 후속 확장 시 추가. 현 단계: onBattery이면 IDLE_SCAN 진입 차단 (배터리 보호).
      if (this.state === "IDLE_SCAN") {
        this._transition("RUNNING", "on-battery");
        return;
      }
    }

    // idle 조건 평가
    let idleSec = 0;
    try {
      if (pm) idleSec = await pm.getSystemIdleTime();
    } catch (error) {
      this.logger(`Idle sampling failed: ${String(error)}`);
      return;
    }
    if (generation !== this.sampleGeneration) return;
    const conversationOk =
      this.lastConversationAt === 0 ||
      Date.now() - this.lastConversationAt > this.conversationCooldownMs;
    const cpuOk = this.cpuEma < this.cpuEmaThreshold;
    const onAC = !pm || pm.onBatteryPower !== true;
    const idleOk = idleSec >= this.idleThresholdSec;

    const conditionsMet = idleOk && cpuOk && conversationOk && onAC;

    if (conditionsMet && this.state !== "IDLE_SCAN") {
      this._transition(
        "IDLE_SCAN",
        `idle idleSec=${idleSec} cpuEma=${this.cpuEma.toFixed(2)} convOk=${conversationOk} onAC=${onAC}`,
      );
    } else if (!conditionsMet && this.state === "IDLE_SCAN") {
      // 조건 불충족 시 RUNNING 복귀 (THROTTLED는 별도 트리거)
      // A busy CPU ends the scan but not the work it started: a model on this machine is itself the load.
      this._transition("RUNNING", idleOk && conversationOk && onAC ? CPU_BUSY_REASON : "conditions no longer met");
    } else if (this.state === "THROTTLED") {
      // THROTTLED 상태에서 일정 시간 keystroke 없고 조건 충족 시 IDLE_SCAN 재진입. cycle 1 MED: keystrokeCooldownMs 전용 상수 사용 (기존: conversationCooldownMs 재사용).
      const sinceKey = Date.now() - this.lastKeystrokeAt;
      if (sinceKey > this.keystrokeCooldownMs && conditionsMet) {
        this._transition("IDLE_SCAN", "throttle-cooled");
      }
    }
  }
}
