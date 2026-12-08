// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { flushSync } from "react-dom";
import { MAX_SPECULATIVE_FAILURES, useMessageQueue, type UseMessageQueueParams } from "../use-message-queue.js";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";

type SendOptions = NonNullable<Parameters<UseMessageQueueParams["onAsk"]>[2]>;
type GuideResult = { ok: true } | { ok: false; error: string };
type Outcome = "accept" | "refuse" | "reject";
/** Host refusal codes a queue send can meet. `streaming-active`: the send handler's lease admission while a turn, a session
 * mutation or a transition holds the lease. `invalid-input`: the send payload check. A `reject` outcome has no host code: the
 * renderer adapter or the transport failed the send. */
type HostRefusal = "streaming-active" | "invalid-input";
const BUSY: HostRefusal = "streaming-active";

interface Attempt {
  text: string;
  opts: SendOptions | undefined;
  auto: boolean;
  /** `withheld`: the adapter's last check before IPC declined it, so nothing reached the host. */
  state: "pending" | "accepted" | "refused" | "withheld";
  settle?: (outcome: Outcome, code?: HostRefusal) => void;
  /** Ends the adapter's preflight awaits (the API-key check); the send then reaches IPC unless withheld. */
  finishPreflight?: () => void;
}

/** Drives the hook with scripted stream frames, guide replies, holds and adapter dispositions, and checks the
 * delivery invariants on every send attempt. */
function makeHarness() {
  let emitFrame!: (event: ChatStreamEvent) => void;
  const attempts: Attempt[] = [];
  const violations: string[] = [];
  const rows = new Map<string, string>();
  /** The session each row was queued in; only the current session's rows must survive to the report. */
  const rowSession = new Map<string, string>();
  /** Rows the engine took as guidance; an adapter send of any of them is a duplicate. */
  const guided = new Set<string>();
  const guides: { text: string; resolve: (value: GuideResult) => void; reject: (reason: Error) => void; settled: boolean }[] = [];
  let mounted = true;
  const marks: Record<string, number> = {};
  /** Rows the user removed from the queue; they are neither sent nor lost. */
  const removed = new Set<string>();
  let blocked = false;
  let streaming = true;
  let sessionId = "session";
  let turnRunning = false;
  /** A turn this queue did not send is running (admitted, not yet done). */
  let foreignTurn = false;
  let nextPolicy: "accept" | "pend" | "preflight" = "accept";
  let composerText = "";
  /** The queue's own optimistic stream start is committed and its teardown is not. */
  let ownStreamUp = false;
  const label = (text: string) => [...rows.keys()].filter((key) => text.includes(rows.get(key) ?? "\0")).sort().join("+");

  /** The invariants at the moment a send reaches IPC. */
  const checkDispatch = (text: string, auto: boolean, self?: Attempt) => {
    if (auto && blocked) violations.push(`automatic send under hold: ${label(text)}`);
    if (auto && turnRunning && !foreignTurn) violations.push(`automatic send into the queue's own turn: ${label(text)}`);
    if (auto && foreignTurn) violations.push(`automatic send into a foreign turn: ${label(text)}`);
    if (!mounted) violations.push(`send after unmount: ${label(text)}`);
    for (const row of label(text).split("+")) if (guided.has(row)) violations.push(`row ${row} sent after guide delivery`);
    for (const other of attempts) {
      if (other === self || (other.state !== "accepted" && other.state !== "pending")) continue;
      const overlap = label(text).split("+").filter((row) => row && label(other.text).split("+").includes(row));
      if (overlap.length > 0) violations.push(`row ${overlap.join("+")} in two live or delivered sends`);
    }
  };
  const makeOnAsk = (): UseMessageQueueParams["onAsk"] => (text, _intent, opts) => {
    const auto = opts?.inputOrigin === "queue-auto";
    const policy = nextPolicy;
    nextPolicy = "accept";
    const attempt: Attempt = { text, opts, auto, state: "pending" };
    if (policy === "preflight") {
      attempts.push(attempt);
      return new Promise<void>((resolve) => {
        attempt.finishPreflight = () => {
          attempt.finishPreflight = undefined;
          if (opts?.queueDelivery?.canDispatch?.() === false) {
            attempt.state = "withheld";
            opts.onRefused?.();
          } else {
            checkDispatch(text, auto, attempt);
            attempt.state = "accepted";
            opts?.onAccepted?.();
          }
          resolve();
        };
      });
    }
    checkDispatch(text, auto);
    attempts.push(attempt);
    if (policy === "accept") {
      attempt.state = "accepted";
      opts?.onAccepted?.();
      return undefined;
    }
    let resolveDelivery!: () => void;
    let rejectDelivery!: (reason: Error) => void;
    const delivery = new Promise<void>((resolve, reject) => { resolveDelivery = resolve; rejectDelivery = reject; });
    attempt.settle = (outcome, code) => {
      if (outcome === "refuse" && code === undefined) throw new Error("a host refusal names its code");
      if (outcome === "accept") {
        if (attempt.state === "pending") attempt.state = "accepted";
        opts?.onAccepted?.();
        resolveDelivery();
      } else if (outcome === "refuse") {
        if (attempt.state === "pending") attempt.state = "refused";
        opts?.onRefused?.(code);
        resolveDelivery();
      } else {
        if (attempt.state === "pending") attempt.state = "refused";
        rejectDelivery(new Error("send failed"));
      }
    };
    return delivery;
  };

  let onAsk = makeOnAsk();
  const guide = {
    inject: vi.fn((text: string) => new Promise<GuideResult>((resolve, reject) => { guides.push({ text, resolve, reject, settled: false }); })),
    onError: vi.fn(),
  };
  const subscribeStream = (handler: (event: ChatStreamEvent) => void) => { emitFrame = handler; return () => {}; };
  type Props = { sessionId: string; streaming: boolean; blocked: boolean; onAsk: UseMessageQueueParams["onAsk"]; question: string };
  const { result, rerender, unmount } = renderHook((props: Props) => useMessageQueue({
    surface: "main", subscribeStream, composerRef: { current: null }, currentSessionId: props.sessionId,
    question: props.question, attachments: [], streaming: props.streaming, setQuestion: () => {}, setAttachments: () => {},
    onAsk: props.onAsk, guide, onAbort: vi.fn(), chatSubmitBlocked: props.blocked,
  }), { initialProps: { sessionId, streaming, blocked, onAsk, question: composerText } });
  const render = () => rerender({ sessionId, streaming, blocked, onAsk, question: composerText });
  /** Sends attempted at IPC; a send the adapter withheld before IPC is not one. */
  const dispatched = () => attempts.filter((attempt) => attempt.state !== "withheld").length;
  const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
  // A disposition policy covers only the sends that start during the next step.
  const step = async (fn: () => void) => {
    await act(async () => { fn(); await flush(); });
    // Effects run when act settles, so the policy expires only after it.
    nextPolicy = "accept";
  };
  const store = () => result.current.messageQueueStore;
  const emit = (event: ChatStreamEvent) => step(() => emitFrame(event));
  const livePending = () => attempts.filter((attempt) => attempt.state === "pending" && attempt.settle);
  const settleGuide = (outcome: Outcome) => {
    const reply = guides.find((entry) => !entry.settled);
    if (!reply) return;
    reply.settled = true;
    if (outcome === "accept") {
      for (const row of label(reply.text).split("+")) if (row) guided.add(row);
      reply.resolve({ ok: true });
    } else if (outcome === "refuse") reply.resolve({ ok: false, error: "no-active-turn" });
    else reply.reject(new Error("guide unavailable"));
  };
  const reserved = (key: string) => store().getItems().some((item) => item.text === rows.get(key) && item.handoffReservationId !== undefined);
  const handedOff = (key: string) => store().getItems().some((item) => item.text === rows.get(key) && item.handedOffAs !== undefined);

  return {
    add: (key: string) => step(() => { rows.set(key, `row-${key}-text`); rowSession.set(key, sessionId); store().add(`row-${key}-text`); }),
    toolEnd: () => emit({ type: "tool_end" }),
    /** The turn ends; as in the tile, the stream falls in a render with a fresh send callback (unless the queue's own send is up). */
    done: () => step(() => { turnRunning = false; foreignTurn = false; emitFrame({ type: "done" }); if (!ownStreamUp) { streaming = false; onAsk = makeOnAsk(); render(); } }),
    /** A turn this queue did not send is admitted. */
    admitForeign: () => step(() => {
      streaming = true; onAsk = makeOnAsk(); render();
      turnRunning = true; foreignTurn = true; emitFrame({ type: "user_message", sendRequestId: crypto.randomUUID() });
    }),
    /** The newest pending send is admitted by the host; a no-op when no send is pending. */
    admitPending: () => step(() => {
      const attempt = livePending().at(-1);
      const id = attempt?.opts?.queueDelivery?.sendRequestId;
      if (id === undefined) return;
      turnRunning = true;
      emitFrame({ type: "user_message", sendRequestId: id });
    }),
    guide: (outcome: Outcome) => step(() => settleGuide(outcome)),
    /** `between` lands once the guide reply's drain has reserved `key` (or never does), before its deferred send starts.
     * With `when: "handedOff"` it lands once the reply has settled `key` as guidance, before the reply's queued drain. */
    guideThenBeforeSend: (
      outcome: Outcome, key: string, between: "hold" | "refreshThenHold" | "admitForeign" | "unmount" | "foreignRise", when: "reserved" | "handedOff" = "reserved",
    ) => act(async () => {
      settleGuide(outcome);
      const ready = when === "reserved" ? reserved : handedOff;
      for (let i = 0; i < 16 && !ready(key); i += 1) await Promise.resolve();
      if (between === "hold") {
        blocked = true;
        flushSync(render);
      } else if (between === "refreshThenHold") {
        onAsk = makeOnAsk();
        flushSync(render);
        blocked = true;
        flushSync(render);
      } else if (between === "foreignRise") {
        // A send outside the queue reaches its optimistic streaming state; its user_message comes later.
        streaming = true;
        flushSync(render);
      } else if (between === "unmount") {
        mounted = false;
        unmount();
      } else {
        turnRunning = true; foreignTurn = true;
        emitFrame({ type: "user_message", sendRequestId: crypto.randomUUID() });
      }
      await flush();
    }),
    /** The engine reports the accepted guide text as delivered. */
    guidanceInjected: () => emit({ type: "guidance_injected", text: guides.filter((entry) => entry.settled).at(-1)?.text ?? "" }),
    /** A stray adapter send of `key`, outside the queue; the harness must flag it as a duplicate when the row was guided. */
    strayAutoSend: (key: string) => step(() => { void onAsk(rows.get(key) ?? "", undefined, { inputOrigin: "queue-auto" }); }),
    /** Removes `key` from the queue without sending it. */
    dropRow: (key: string) => step(() => { const item = store().getItems().find((entry) => entry.text === rows.get(key)); if (item) store().remove(item.id); }),
    unmount: () => step(() => { mounted = false; unmount(); }),
    setStreaming: (on: boolean) => step(() => { streaming = on; render(); }),
    /** A send outside the queue reaches its optimistic streaming state, committed with a fresh send callback. */
    foreignStartWithRefresh: () => step(() => { streaming = true; onAsk = makeOnAsk(); render(); }),
    /** The queue's own pending send commits its optimistic stream start with the tile's fresh callback; without a pending send
     * (main makes none here) there is no such render. */
    ownOptimisticRender: () => step(() => {
      if (livePending().length === 0) return;
      ownStreamUp = true;
      streaming = true; onAsk = makeOnAsk(); render();
    }),
    /** The queue's own send rolls back its optimistic stream with the tile's fresh callback; without that own start (main makes
     * none here) there is no such render. */
    ownTeardownRender: () => step(() => {
      if (!ownStreamUp) return;
      ownStreamUp = false;
      streaming = false; onAsk = makeOnAsk(); render();
    }),
    /** The stream falls in a render that also carries a fresh send callback. */
    streamFallWithRefresh: () => step(() => { streaming = false; onAsk = makeOnAsk(); render(); }),
    /** The user removes `key` from the queue. */
    removeRow: (key: string) => step(() => {
      const item = store().getItems().find((entry) => entry.text === rows.get(key));
      if (item) { removed.add(key); store().remove(item.id); }
    }),
    attemptCount: dispatched,
    foreignTurnRunning: () => foreignTurn,
    /** Records the dispatch count under `name`; rows assert marks on this branch only, not on main's floor replay. */
    mark: (name: string) => { marks[name] = dispatched(); },
    /** Records how many rows are still queued (visible, with their manual Send) under `name`. */
    markQueued: (name: string) => { marks[name] = store().getPending().length; },
    hold: (on: boolean) => step(() => { blocked = on; render(); }),
    /** The caller re-renders with a fresh send callback, as the chat tile does on every render. */
    refresh: () => step(() => { onAsk = makeOnAsk(); render(); }),
    replaceSession: () => step(() => { sessionId = `${sessionId}-next`; render(); }),
    pendNext: () => { nextPolicy = "pend"; },
    /** The next send waits in the adapter's preflight (the API-key check) until {@link finishPreflight}. */
    preflightNext: () => { nextPolicy = "preflight"; },
    finishPreflight: () => step(() => { attempts.find((attempt) => attempt.finishPreflight)?.finishPreflight?.(); }),
    /** The user sends `text` from the idle composer; with `afterIdle`, the host's idle frame lands just before, in the same tick. */
    composerSend: (text: string, { afterIdle = false }: { afterIdle?: boolean } = {}) => step(() => {
      composerText = text;
      flushSync(render);
      if (afterIdle) emitFrame({ type: "activity_idle" });
      result.current.handleComposerSend(undefined as never);
    }),
    /** Settles the newest pending send; a no-op when none is pending. */
    settle: (outcome: Outcome, code?: HostRefusal) => step(() => { livePending().at(-1)?.settle?.(outcome, code); }),
    /** The host reports the group's conversation lease free (a turn, a session mutation or a transition released it). */
    hostIdle: () => emit({ type: "activity_idle" }),
    sendNow: (key: string) => step(() => {
      const row = store().getPending().find((item) => item.text === rows.get(key));
      if (row) result.current.handleMessageQueueSendNow(row);
    }),
    report: () => {
      const accepted = attempts.filter((attempt) => attempt.state === "accepted");
      const delivered = accepted.map((attempt) => label(attempt.text));
      const items = store().getItems();
      for (const key of rows.keys()) {
        const text = rows.get(key) ?? "";
        const sent = delivered.some((entry) => entry.split("+").includes(key));
        const kept = items.some((item) => item.text === text);
        if (!sent && !kept && !guided.has(key) && !removed.has(key) && rowSession.get(key) === sessionId) violations.push(`row ${key} lost`);
        if (sent && items.some((item) => item.text === text && item.handedOffAs !== undefined)) violations.push(`row ${key} sent after guide hand-off`);
      }
      const pending = store().getPending().map((item) => label(item.text)).sort();
      const autoAttempts = attempts.filter((attempt) => attempt.auto && attempt.state !== "withheld");
      return {
        delivered, pending, violations, attempts: dispatched(), marks, guided: [...guided],
        autoDispatches: autoAttempts.length, autoAccepted: autoAttempts.filter((attempt) => attempt.state === "accepted").length,
        autoRefused: autoAttempts.filter((attempt) => attempt.state === "refused").length,
      };
    },
  };
}

type Harness = ReturnType<typeof makeHarness>;
/** Automatic sends allowed for one debt once the speculative allowance is spent: max(main, 1) + 2. */
const speculativeBound = (mainAttempts: number) => Math.max(mainAttempts, 1) + 2;

interface Row {
  name: string;
  script: (h: Harness) => Promise<void>;
  /** Accepted sends on origin/main for the same script (measured; the floor). */
  main: string[];
  /** Accepted sends required now. */
  expected: string[];
  /** Send attempts allowed, where the row bounds retries. */
  maxAttempts?: number;
  /** Rows still pending at the end, where the drain's scope decides them. */
  pending?: string[];
  /** Attempt counts at named checkpoints on this branch (main's floor replay does not assert them). */
  marks?: Record<string, number>;
}

/** Turn 1 hands A to a guide and ends; turn 2 is admitted and ends while that guide reply is outstanding. */
const olderGuideBehindNewerTurn = async (h: Harness, rowsDuringTurn2: string[] = []) => {
  await h.add("A");
  await h.toolEnd();
  await h.done();
  await h.admitForeign();
  for (const key of rowsDuringTurn2) await h.add(key);
  await h.done();
};

const rows: Row[] = [
  // Original #883 symptom: the older guide reply settles after the newer turn completed with B queued.
  ...(["accept", "refuse", "reject"] as const).map((outcome): Row => ({
    name: `symptom: older guide ${outcome} after newer turn completes`,
    script: async (h) => { await olderGuideBehindNewerTurn(h, ["B"]); await h.guide(outcome); },
    main: [],
    expected: outcome === "accept" ? ["B"] : ["A+B"],
  })),
  {
    name: "symptom: hold across the older guide reply, released after",
    script: async (h) => {
      await h.add("A"); await h.toolEnd(); await h.done(); await h.admitForeign(); await h.add("B");
      await h.hold(true); await h.done(); await h.guide("accept"); await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
  },
  // rv1 / rv6 / rv7 / rv8 P3: the older guide reserved the only row through both completions.
  ...(["accept", "refuse", "reject"] as const).map((outcome): Row => ({
    name: `P3 sole reserved row: older guide ${outcome}`,
    script: async (h) => { await olderGuideBehindNewerTurn(h); await h.guide(outcome); },
    main: [],
    // Only the older guide's batch was owed at the newer done; as on main, its reply drains nothing.
    expected: [],
    pending: outcome === "accept" ? [] : ["A"],
  })),
  // rv2: B is added after the newer completion; only the guide's row is owed.
  ...(["refuse", "reject", "accept"] as const).map((outcome): Row => ({
    name: `rv2: row added after the newer done, older guide ${outcome}`,
    script: async (h) => { await olderGuideBehindNewerTurn(h); await h.add("B"); await h.guide(outcome); },
    main: [],
    expected: [],
    pending: outcome === "accept" ? ["B"] : ["A", "B"],
  })),
  {
    name: "rv2: hold starts after the newer done, older guide refuses, then release",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h); await h.add("B"); await h.hold(true); await h.guide("refuse");
      await h.hold(false);
    },
    main: [],
    expected: [],
    pending: ["A", "B"],
  },
  // rv1 review P2-5 (rv2): the same hold order with the guide accepting or failing.
  ...(["accept", "reject"] as const).map((outcome): Row => ({
    name: `rv2: hold starts after the newer done, older guide ${outcome}, then release`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h); await h.add("B"); await h.hold(true); await h.guide(outcome); await h.hold(false);
    },
    main: [],
    expected: [],
    pending: outcome === "accept" ? ["B"] : ["A", "B"],
  })),
  // rv1 review P2-1: the guide's own turn ended with its batch reserved; B arrives and a hold starts before the reply.
  ...(["accept", "reject"] as const).map((outcome): Row => ({
    name: `same-turn guide ${outcome} under a hold that starts after done, late B`,
    script: async (h) => {
      await h.admitForeign(); await h.add("A"); await h.toolEnd(); await h.done(); await h.add("B");
      await h.hold(true); await h.guide(outcome); await h.hold(false);
    },
    main: outcome === "accept" ? ["B"] : ["A+B"],
    expected: outcome === "accept" ? ["B"] : ["A+B"],
    pending: [],
  })),
  // rv2 review P2-1: the hold commits after the same-turn reply settles A and before the reply's queued drain.
  {
    name: "same-turn guide accept, hold committed before the reply's drain, late B",
    script: async (h) => {
      await h.admitForeign(); await h.add("A"); await h.toolEnd(); await h.done(); await h.add("B");
      await h.guideThenBeforeSend("accept", "A", "hold", "handedOff");
      expect(h.attemptCount()).toBe(0);
      await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  // rv3 review P2-1: a callback refresh lands between the same-turn reply's settlement and the hold.
  {
    name: "same-turn guide accept, callback refresh then hold before the reply's drain, late B",
    script: async (h) => {
      await h.admitForeign(); await h.add("A"); await h.toolEnd(); await h.done(); await h.add("B");
      await h.guideThenBeforeSend("accept", "A", "refreshThenHold", "handedOff");
      expect(h.attemptCount()).toBe(0);
      await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  // rv3 review P2-2: the early send of A is in its adapter when a foreign send starts streaming; the refusal must not retry
  // across that start.
  {
    name: "older guide refusal: foreign start during the early send's adapter call, then refusal",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h); await h.setStreaming(false);
      h.pendNext(); await h.guide("refuse");
      h.mark("early"); await h.foreignStartWithRefresh(); await h.settle("refuse", BUSY);
      // No retry across the foreign start: at most the first attempt, and none at its admission.
      const attempts = h.attemptCount();
      expect(attempts).toBeLessThanOrEqual(1);
      await h.admitForeign();
      expect(h.attemptCount()).toBe(attempts);
      h.mark("admitted");
      await h.done();
    },
    main: ["A"],
    expected: ["A"],
    pending: [],
    marks: { early: 0, admitted: 0 },
  },
  // rv4 review P2: the queue's own refused send tears its stream down while a foreign request still awaits admission.
  {
    name: "older guide refusal: foreign start survives a falling edge before its admission",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h); await h.setStreaming(false);
      h.pendNext(); await h.guide("refuse");
      await h.foreignStartWithRefresh(); await h.settle("refuse", BUSY); await h.setStreaming(false); await h.refresh();
      h.mark("beforeAdmission");
      await h.admitForeign(); await h.done();
    },
    main: ["A"],
    expected: ["A"],
    pending: [],
    marks: { beforeAdmission: 0 },
  },
  // rv3 review P3: the early launch is cancelled by a foreign start that ends unadmitted; the payment is refused as busy, and the
  // lease's release (the host idle signal) pays it before the callback refresh.
  {
    name: "older guide drain: cancelled by a foreign start that falls, refused, then callback refresh",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      await h.guideThenBeforeSend("accept", "B", "foreignRise");
      expect(h.attemptCount()).toBe(0);
      h.pendNext(); await h.setStreaming(false); await h.settle("refuse", BUSY); await h.hostIdle(); await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  // rv1 review P2-2: the older guide's drain reserved B; a hold or a newer admission lands before its deferred send.
  {
    name: "older guide drain: hold lands before the deferred send",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      await h.guideThenBeforeSend("accept", "B", "hold");
      expect(h.attemptCount()).toBe(0);
      await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  {
    name: "older guide drain: newer admission lands before the deferred send",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      await h.guideThenBeforeSend("accept", "B", "admitForeign");
      expect(h.attemptCount()).toBe(0);
      await h.done();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  {
    name: "older guide drain: unmount lands before the deferred send",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      await h.guideThenBeforeSend("accept", "B", "unmount");
    },
    main: [],
    expected: [],
    pending: ["B"],
    maxAttempts: 0,
  },
  // rv2 review P2-2: a send outside the queue starts streaming after the reservation and before the deferred adapter call.
  {
    name: "older guide drain: foreign rising edge lands before the deferred send",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      await h.guideThenBeforeSend("accept", "B", "foreignRise");
      expect(h.attemptCount()).toBe(0);
      await h.admitForeign();
      expect(h.attemptCount()).toBe(0);
      await h.done();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
  },
  // rv5 review P2: a foreign request holds the turn across the refused queue request's own stream teardown.
  {
    name: "older guide refusal after B is removed: no dispatch across a pending foreign start",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.removeRow("B"); await h.streamFallWithRefresh();
      h.pendNext(); await h.guide("refuse");
      h.mark("settled");
      await h.foreignStartWithRefresh(); await h.settle("refuse", BUSY); await h.setStreaming(false);
      h.mark("beforeAdmission");
      await h.admitForeign(); await h.done();
    },
    main: ["A"],
    expected: ["A"],
    pending: [],
    marks: { settled: 0, beforeAdmission: 0 },
  },
  {
    name: "older guide accept with B retained: foreign start pending across the refused send's fall",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.streamFallWithRefresh();
      h.pendNext(); await h.guide("accept");
      h.mark("settled");
      h.pendNext(); await h.foreignStartWithRefresh();
      h.pendNext(); await h.settle("refuse", BUSY);
      await h.setStreaming(false); await h.settle("refuse", BUSY);
      h.mark("beforeAdmission");
      await h.admitForeign(); await h.done();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
    marks: { settled: 1, beforeAdmission: 1 },
  },
  // rv6 review P2: a same-session host mutation holds the lease with no turn frames. No render pays the busy-refused early
  // payment; the host's idle signal when the mutation ends does.
  {
    name: "older guide accept with B pending: busy through the early send, own render, refresh after the lease clears",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.streamFallWithRefresh();
      h.pendNext(); await h.guide("accept");
      await h.ownOptimisticRender();
      h.pendNext(); await h.settle("refuse", BUSY); await h.settle("refuse", BUSY);
      await h.setStreaming(false);
      h.mark("beforeRelease");
      await h.hostIdle(); await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
    marks: { beforeRelease: 1 },
  },
  // rv7 review P2: the refused early send's own teardown carries a fresh callback while the lease still refuses.
  ...(["after", "before"] as const).map((order): Row => ({
    name: `older guide accept with B pending: own teardown with a fresh callback ${order} the early send settles, refresh after the lease clears`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.streamFallWithRefresh();
      h.pendNext(); await h.guide("accept");
      await h.ownOptimisticRender();
      if (order === "before") { h.pendNext(); await h.ownTeardownRender(); }
      h.pendNext(); await h.settle("refuse", BUSY);
      if (order === "after") { h.pendNext(); await h.ownTeardownRender(); }
      await h.settle("refuse", BUSY);
      h.mark("beforeRelease");
      await h.hostIdle(); await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    pending: [],
    marks: { beforeRelease: 1 },
  })),
  // rv1 review P2-3: B's own turn ends, a different turn is admitted and C queued, then B's adapter accepts.
  {
    name: "accepted send does not continue into a newer running turn",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitPending(); await h.done();
      await h.admitForeign(); await h.add("C"); await h.settle("accept");
      expect(h.attemptCount()).toBe(1);
      await h.done();
    },
    main: ["B", "C"],
    expected: ["B", "C"],
    pending: [],
  },
  // rv1 review P2-4: the queue unmounts with the same session still selected.
  {
    name: "unmount: older guide accepts afterwards",
    script: async (h) => { await olderGuideBehindNewerTurn(h, ["B"]); await h.unmount(); await h.guide("accept"); },
    main: [],
    expected: [],
    pending: ["B"],
  },
  {
    name: "unmount: older guide fails afterwards",
    script: async (h) => { await olderGuideBehindNewerTurn(h, ["B"]); await h.unmount(); await h.guide("reject"); },
    main: [],
    expected: [],
    pending: ["A", "B"],
  },
  {
    name: "unmount: an in-flight send accepts afterwards",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.add("C"); await h.unmount(); await h.settle("accept");
    },
    main: [],
    expected: ["B"],
    pending: ["C"],
  },
  // rv3: the resumed send is admitted, B is queued during its turn, and that turn's done precedes the send's settlement.
  ...([false, true] as const).map((held): Row => ({
    name: `rv3: resumed send's own done arrives before it settles${held ? " under a hold" : ""}`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h);
      h.pendNext(); await h.guide("refuse");
      await h.admitPending(); await h.add("B");
      if (held) await h.hold(true);
      await h.done(); await h.settle("accept");
      if (held) await h.hold(false);
    },
    main: ["A+B"],
    // No early payment of A: B joins it at the resumed turn's done, as on main.
    expected: ["A+B"],
  })),
  // rv4: a different turn is admitted and completes while the resumed send is unadmitted; the send is then refused.
  ...([false, true] as const).map((held): Row => ({
    name: `rv4: newer turn completes during an unadmitted resumed send, then refusal${held ? " (hold released before)" : ""}`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h);
      h.pendNext(); await h.guide("refuse");
      await h.admitForeign(); await h.add("B");
      if (held) await h.hold(true);
      await h.done();
      if (held) await h.hold(false);
      await h.settle("refuse", BUSY);
    },
    main: ["A+B"],
    expected: ["A+B"],
  })),
  // rv5a: refused Send Now while a hold catches the running turn's done.
  {
    name: "rv5: refused Send Now under a hold keeps the interrupted turn's drain",
    script: async (h) => {
      await h.add("A"); await h.add("B");
      h.pendNext(); await h.sendNow("A");
      await h.hold(true); await h.done(); await h.settle("refuse", BUSY); await h.hold(false);
    },
    main: ["A+B"],
    expected: ["A+B"],
  },
  {
    name: "rv5: refused Send Now from a running admitted turn, its done under a hold",
    script: async (h) => {
      await h.admitForeign(); await h.add("A"); await h.add("B");
      h.pendNext(); await h.sendNow("A");
      await h.hold(true); await h.done(); await h.settle("refuse", BUSY); await h.hold(false);
    },
    main: ["A+B"],
    expected: ["A+B"],
    pending: [],
  },
  // rv5b: same-turn guide, B pending at done, C added before the guide accepts.
  {
    name: "rv5: same-turn guide accepts with B pending at done and C added after",
    script: async (h) => {
      await h.add("A"); await h.toolEnd(); await h.add("B"); await h.done(); await h.add("C"); await h.guide("accept");
    },
    main: ["B+C"],
    expected: ["B+C"],
  },
  // rv6: the resumed send is refused before admission; a later callback refresh pays the drain.
  ...(["refuse", "reject"] as const).map((outcome): Row => ({
    name: `rv6: resumed send ${outcome === "refuse" ? "refused" : "failed"}, then callback refresh`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle(outcome, outcome === "refuse" ? BUSY : undefined);
      // A busy refusal's lease frees before main's refresh admits B.
      if (outcome === "refuse") await h.hostIdle();
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
  })),
  // rv7: the callback refresh (and the send's own optimistic streaming edge) lands while the resumed send is pending.
  ...(["refuse", "reject"] as const).map((outcome): Row => ({
    name: `rv7: callback refresh during the resumed send, then ${outcome === "refuse" ? "refusal" : "failure"}`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept");
      // A busy refusal's lease frees before main's refresh admits B, while the refused send is still in flight.
      if (outcome === "refuse") await h.hostIdle();
      await h.refresh(); await h.settle(outcome, outcome === "refuse" ? BUSY : undefined);
    },
    main: ["B"],
    expected: ["B"],
  })),
  {
    name: "rv7: the resumed send's own rising streaming edge, refusal, then callback refresh",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      h.pendNext(); await h.guide("accept"); h.mark("early"); await h.setStreaming(true); await h.settle("refuse", BUSY); await h.hostIdle(); await h.refresh();
      // The refused send's optimistic stream ends (the adapter finishes its streaming request on every outcome).
      await h.setStreaming(false);
      h.mark("retry");
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: 2,
    marks: { early: 1, retry: 2 },
  },
  {
    name: "rv7: the resumed send's own rising streaming edge, callback refresh, then refusal",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      h.pendNext(); await h.guide("accept"); h.mark("early"); await h.setStreaming(true); await h.hostIdle(); await h.refresh(); await h.settle("refuse", BUSY);
      await h.setStreaming(false);
      h.mark("retry");
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: 2,
    marks: { early: 1, retry: 2 },
  },
  // rv8: a newer turn is admitted and finishes while the resumed send holds B; the send is then settled.
  {
    name: "rv8: newer turn finishes during the resumed send, then refusal",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitForeign(); await h.done(); await h.settle("refuse", BUSY);
    },
    main: ["B"],
    expected: ["B"],
  },
  {
    name: "rv8: newer turn still running at refusal, then finishes",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitForeign(); await h.settle("refuse", BUSY); await h.done();
    },
    main: ["B"],
    expected: ["B"],
  },
  {
    name: "rv8: newer turn finishes during the resumed send, then acceptance",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitForeign(); await h.done(); await h.settle("accept");
    },
    main: ["B"],
    expected: ["B"],
  },
  {
    name: "rv8: hold closed at refusal, released after",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitForeign(); await h.hold(true); await h.done();
      await h.settle("refuse", BUSY); await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
  },
  // An explicit send is admitted after the interrupted turn's closing done; its own turn still runs when the send resolves.
  ...([false, true] as const).map((held): Row => ({
    name: `admitted Send Now does not drain into its own running turn${held ? " (hold caught the closing done)" : ""}`,
    script: async (h) => {
      await h.add("A"); await h.add("B");
      h.pendNext(); await h.sendNow("A");
      if (held) await h.hold(true);
      await h.done();
      if (held) await h.hold(false);
      await h.admitPending(); await h.settle("accept"); await h.done();
    },
    main: ["A", "B"],
    expected: ["A", "B"],
  })),
  {
    name: "bound: a refused resumed send is retried once, not on every callback refresh",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext(); await h.refresh(); await h.settle("refuse", BUSY);
      await h.refresh(); await h.refresh();
    },
    main: [],
    expected: [],
    maxAttempts: 2,
  },
  // Residual: a turn is admitted between the idle signal and the payment it starts. Both busy refusals use up the speculative
  // allowance, so the debt waits like main's held drain: the first refresh pays it once and later triggers send nothing. Upper
  // bound: max(main, 1) + 2 dispatches.
  {
    name: "residual: busy twice spends the allowance; the next refresh pays it",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext(); await h.hostIdle(); await h.settle("refuse", BUSY);
      h.mark("waiting");
      await h.refresh(); await h.refresh(); await h.refresh();
      h.mark("afterRefreshes");
      await h.hostIdle();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(1),
    marks: { waiting: 2, afterRefreshes: 3 },
  },
  // A non-busy host refusal is not owed again: the same input would be refused the same way.
  {
    name: "non-busy refusal of the resumed send is not retried",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", "invalid-input");
      h.pendNext(); await h.refresh(); await h.settle("refuse", "invalid-input");
      await h.hostIdle(); await h.refresh();
    },
    main: [],
    expected: [],
    maxAttempts: 1,
    pending: ["B"],
  },
  // rv9 review P2: an owned child's approval holds the queue while the early send awaits the adapter's API-key check.
  {
    name: "rv9: hold lands during the early send's preflight",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.preflightNext(); await h.guide("accept");
      await h.hold(true); await h.finishPreflight();
      h.mark("held");
      await h.refresh();
      h.mark("refreshedUnderHold");
      await h.hold(false);
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: 1,
    marks: { held: 0, refreshedUnderHold: 0 },
  },
  // rv9 review P2: the idle frame lands while a refused composer send is still settling; no host work follows it.
  ...([false, true] as const).map((sameTick): Row => ({
    name: `rv9: idle frame during a refused composer send${sameTick ? ", in the tick that starts it" : ""}`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext();
      if (sameTick) await h.composerSend("typed", { afterIdle: true });
      else { await h.composerSend("typed"); await h.hostIdle(); }
      h.mark("beforeSettlement");
      await h.settle("refuse", BUSY);
      h.mark("settled");
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: 3,
    marks: { beforeSettlement: 2, settled: 3 },
  })),
  // rv9 review P2: the early send's own optimistic commit is latched; the transport fails it and its replay, then recovers.
  {
    name: "rv9: two uncoded failures after an own optimistic commit, then a refresh after recovery",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]); await h.setStreaming(false);
      h.pendNext(); await h.guide("accept"); await h.ownOptimisticRender();
      h.pendNext(); await h.settle("reject");
      await h.settle("reject");
      h.mark("recovered");
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(1),
    marks: { recovered: 2 },
  },
  // Bound: uncoded failures stop after a fixed count, however many callback refreshes follow.
  {
    name: "bound: persistent uncoded failures are not retried on every callback refresh",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept");
      // Fail every send and refresh after each; the budget, not the script, decides how many sends there are.
      for (let failed = 0; h.attemptCount() > failed && failed <= MAX_SPECULATIVE_FAILURES + 1; failed++) {
        await h.settle("reject"); h.pendNext(); await h.refresh();
      }
      // Later refreshes still fail (main sends here, once).
      for (let i = 0; i < 2; i += 1) { h.pendNext(); await h.refresh(); await h.settle("reject"); }
      h.mark("final");
    },
    main: [],
    expected: [],
    maxAttempts: speculativeBound(1),
    pending: ["B"],
    marks: { final: MAX_SPECULATIVE_FAILURES + 1 },
  },
  // rv10: every speculative send fails during the outage, each one's own render latching the next. Main sends nothing before
  // recovery, so its held drain pays on the independent refresh after it; the used-up allowance must leave that payment.
  ...([false, true] as const).map((persists): Row => ({
    name: `rv10: uncoded failures spend the allowance during an outage, then ${persists ? "the failure persists" : "one refresh after recovery"}`,
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept");
      for (let i = 0; i <= MAX_SPECULATIVE_FAILURES; i += 1) {
        h.pendNext(); await h.ownOptimisticRender();
        h.pendNext(); await h.settle("reject");
      }
      h.mark("outage");
      if (persists) { h.pendNext(); await h.refresh(); await h.settle("reject"); }
      await h.refresh(); await h.refresh();
    },
    main: persists ? [] : ["B"],
    expected: persists ? [] : ["B"],
    maxAttempts: speculativeBound(1),
    marks: { outage: MAX_SPECULATIVE_FAILURES },
    ...(persists ? { pending: ["B"] } : {}),
  })),
  // rv10 P3: a busy refusal and uncoded failures share one allowance.
  {
    name: "rv10: busy refusal, one idle frame, then uncoded failures, then recovery",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext(); await h.hostIdle();
      for (let i = 0; i < MAX_SPECULATIVE_FAILURES; i += 1) {
        h.pendNext(); await h.ownOptimisticRender();
        h.pendNext(); await h.settle("reject");
      }
      h.mark("outage");
      await h.refresh(); await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(1),
    marks: { outage: MAX_SPECULATIVE_FAILURES },
  },
  // rv11 (1a): a lease-only idle frame is not a trigger main has; it must not fire the send that would spend main's payment.
  {
    name: "rv11: lease-only idle frame after the allowance is spent, then a refresh after recovery",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext(); await h.hostIdle(); await h.settle("refuse", BUSY);
      h.pendNext(); await h.hostIdle(); await h.settle("reject");
      h.mark("spent");
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(1),
    marks: { spent: 2 },
  },
  // rv11 (2): an explicit send that is never admitted leaves the earlier debt; the next refresh pays it, not the settlement.
  {
    name: "rv11: refused Send Now after the allowance is spent, then a refresh after recovery",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.settle("refuse", BUSY);
      h.pendNext(); await h.hostIdle(); await h.settle("refuse", BUSY);
      h.pendNext(); await h.sendNow("B"); await h.settle("reject");
      h.mark("manualRefused");
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(2),
    marks: { manualRefused: 3 },
  },
  // rv11 residual (1b): the second failed send's own teardown commits after it settles, during the outage, and is taken for a
  // refresh. B is not dropped: it stays queued with its manual Send, which delivers it once.
  {
    name: "rv11 residual: the failed send's own teardown pays the held drain during an outage; B stays queued and manual Send delivers it once",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept");
      h.pendNext(); await h.ownOptimisticRender();
      h.pendNext(); await h.settle("reject");
      h.pendNext(); await h.ownOptimisticRender(); await h.settle("reject");
      h.pendNext(); await h.ownTeardownRender(); await h.settle("reject");
      await h.refresh();
      h.markQueued("queuedBeforeManual");
      await h.sendNow("B");
      await h.refresh();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: speculativeBound(1) + 1, // and the manual Send
    marks: { queuedBeforeManual: 1 },
  },
  // A newer turn admitted during a speculative send supersedes its debt, as an admission clears main's held drain: the failed
  // send is not replayed into that turn, and the turn's own done drains B.
  {
    name: "rv11: newer turn admitted during the early send, then an uncoded failure",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept");
      await h.admitForeign();
      h.pendNext(); await h.settle("reject");
      await h.refresh();
      h.mark("beforeDone");
      await h.done();
    },
    main: ["B"],
    expected: ["B"],
    maxAttempts: 2,
    marks: { beforeDone: 1 },
  },
  {
    name: "rv8: session replaced before refusal",
    script: async (h) => {
      await olderGuideBehindNewerTurn(h, ["B"]);
      h.pendNext(); await h.guide("accept"); await h.admitForeign(); await h.replaceSession(); await h.done();
      await h.settle("refuse", BUSY);
    },
    main: [],
    expected: [],
  },
];

describe("queue owed-drain event orders", () => {
  it.each(rows)("$name", async ({ script, main, expected, maxAttempts, pending: stillPending, marks: expectedMarks }) => {
    const h = makeHarness();
    await script(h);
    const { delivered, pending, violations, attempts, marks } = h.report();
    expect(violations).toEqual([]);
    const sent = new Set(delivered.flatMap((entry) => entry.split("+")));
    expect(main.flatMap((entry) => entry.split("+")).filter((row) => row && !sent.has(row))).toEqual([]);
    expect(delivered).toEqual(expected);
    if (maxAttempts !== undefined) expect(attempts).toBeLessThanOrEqual(maxAttempts);
    if (stillPending !== undefined) expect(pending).toEqual(stillPending);
    if (expectedMarks !== undefined) expect(marks).toEqual(expectedMarks);
  });
});

describe("queue owed-drain harness", () => {
  it("flags an adapter send of a row the engine took as guidance", async () => {
    const h = makeHarness();
    await h.add("A"); await h.toolEnd(); await h.guide("accept"); await h.guidanceInjected(); await h.strayAutoSend("A");
    expect(h.report().violations).toContain("row A sent after guide delivery");
  });

  it("flags a row queued after a session replacement and then lost", async () => {
    const h = makeHarness();
    await h.add("A"); await h.replaceSession(); await h.add("C"); await h.dropRow("C");
    expect(h.report().violations).toEqual(["row C lost"]);
  });
});

/** Seeded random orders over the harness's events. The host is up, down (uncoded failures) or busy (it refuses while another
 * turn holds the lease, and admits only when free). Outage orders start after a guide reply with the host down and use only
 * events that can chain failed sends. Each order ends with recovery: guide replies arrive, the hold lifts, the host is up, the
 * running turn ends and independent refreshes follow; any row still queued is then sent manually. Deliveries against main are
 * compared outside CI by replaying seeds on main's hook; here every order must keep the invariants, deliver every row once in
 * the end, and fail at most MAX_SPECULATIVE_FAILURES + 1 automatic sends between two events that can open a debt (main's
 * counts are not known here; the rows check max(main, 1) + 2). */
describe("queue owed-drain seeded orders", () => {
  const OPS = [
    "settle", "settle", "settle", "refresh", "refresh", "ownOptimistic", "ownTeardown", "idle", "idle",
    "up", "down", "busy", "down", "sendNow", "done", "admitForeign", "add",
    "guideAccept", "guideRefuse", "guideReject", "holdOn", "holdOff", "toolEnd",
  ] as const;
  type Op = (typeof OPS)[number];
  const SEED = 20261208;
  const CASES = 1200;
  const LENGTH = 14;
  /** Failed automatic sends for one debt: its speculative allowance, then the held payment. */
  const WINDOW_BOUND = MAX_SPECULATIVE_FAILURES + 1;
  const random = (seed: number) => {
    let x = seed >>> 0 || 1;
    return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 0x100000000; };
  };
  /** Outage orders: only the triggers and settlements that can chain failed sends, with the host down at the start. */
  const OUTAGE_OPS = ["settle", "settle", "refresh", "ownOptimistic", "ownTeardown", "idle", "down", "busy"] as const satisfies readonly Op[];
  const OUTAGE_CASES = 400;
  const orderFor = (seed: number, pool: readonly Op[] = OPS): Op[] => {
    const next = random(seed);
    return Array.from({ length: LENGTH }, () => pool[Math.floor(next() * pool.length)] ?? "settle");
  };

  async function run(ops: readonly Op[], outage = false) {
    const h = makeHarness();
    let host: "up" | "down" | "busy" = outage ? "down" : "up";
    const keys = ["A", "B"];
    /** Failed automatic sends since the last event that can open a debt (a turn end, a guide reply or a hold release). */
    let since = 0;
    let worst = 0;
    const track = async (opensDebt: boolean, event: () => Promise<void>) => {
      if (opensDebt) since = h.report().autoRefused;
      await event();
      worst = Math.max(worst, h.report().autoRefused - since);
    };
    const settle = async () => {
      if (host === "up" && h.foreignTurnRunning()) await h.settle("refuse", BUSY);
      else if (host === "up") { await h.admitPending(); await h.settle("accept"); }
      else if (host === "busy") await h.settle("refuse", BUSY);
      else await h.settle("reject");
    };
    await olderGuideBehindNewerTurn(h, ["B"]);
    if (outage) { h.pendNext(); await track(true, () => h.guide("accept")); }
    for (const op of ops) {
      h.pendNext();
      const opensDebt = op === "done" || op === "guideAccept" || op === "guideRefuse" || op === "guideReject" || op === "holdOff";
      await track(opensDebt, async () => {
        if (op === "settle") await settle();
        else if (op === "refresh") await h.refresh();
        else if (op === "ownOptimistic") await h.ownOptimisticRender();
        else if (op === "ownTeardown") await h.ownTeardownRender();
        else if (op === "idle") await h.hostIdle();
        else if (op === "up" || op === "down" || op === "busy") host = op;
        else if (op === "sendNow") await h.sendNow(keys.at(-1) ?? "B");
        else if (op === "done") await h.done();
        else if (op === "admitForeign") await h.admitForeign();
        else if (op === "add") { const key = `C${keys.length}`; keys.push(key); await h.add(key); }
        else if (op === "guideAccept" || op === "guideRefuse" || op === "guideReject") {
          await h.guide(op === "guideAccept" ? "accept" : op === "guideRefuse" ? "refuse" : "reject");
        } else if (op === "holdOn") await h.hold(true);
        else if (op === "holdOff") await h.hold(false);
        else await h.toolEnd();
      });
    }
    host = "up";
    for (let i = 0; i < 3; i += 1) {
      await track(true, () => h.guide("accept")); await track(true, () => h.guide("accept"));
      await track(true, () => h.hold(false)); await track(false, settle); await track(true, () => h.done()); await track(false, settle);
      for (const event of [() => h.refresh(), settle, () => h.hostIdle(), settle]) await track(false, event);
    }
    for (const key of h.report().pending.flatMap((entry) => entry.split("+"))) { await h.sendNow(key); await settle(); }
    return { final: h.report(), worst };
  }

  it(`keeps the invariants on ${CASES + OUTAGE_CASES} seeded orders`, async () => {
    const failures: string[] = [];
    for (let i = 0; i < CASES + OUTAGE_CASES; i += 1) {
      const seed = SEED + i;
      const outage = i >= CASES;
      const { final, worst } = await run(orderFor(seed, outage ? OUTAGE_OPS : OPS), outage);
      // A row added while the queue's own send is in flight goes out right after that send is admitted, as on main.
      const violations = final.violations.filter((violation) => !violation.startsWith("automatic send into the queue's own turn"));
      if (violations.length > 0) failures.push(`seed ${seed}: ${violations.join("; ")}`);
      if (final.pending.length > 0) failures.push(`seed ${seed}: still queued after manual Send: ${final.pending.join(",")}`);
      if (worst > WINDOW_BOUND) failures.push(`seed ${seed}: ${worst} failed automatic sends for one debt`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
