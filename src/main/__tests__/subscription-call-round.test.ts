import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../../engine/llm/types.js";
import { SubscriptionAnswer } from "../subscription-answer.js";
import { SubscriptionEventQueue } from "../subscription-event-queue.js";
import { CALL_QUIET_MS, CALL_REPLY_MS, CALL_SILENCE_LIMIT_MS, SubscriptionCallRound, type SubscriptionCallRoundOptions } from "../subscription-call-round.js";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", () => ({ createLogger: () => ({ warn }) }));

describe("SubscriptionCallRound", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] }); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(options: Partial<SubscriptionCallRoundOptions> = {}) {
    const delivered: (readonly StreamEvent[])[] = [];
    const state = { blocked: false };
    const fail = vi.fn();
    const stopProgram = vi.fn(async () => undefined);
    const round = new SubscriptionCallRound({
      deliver: (calls) => { delivered.push(calls); }, blocked: () => state.blocked, fail, stopProgram, ...options,
    });
    let count = 0;
    const call = (name: string, programCallId?: string) => {
      const held = round.hold({ id: `own-${++count}`, name, input: { n: count }, ...(programCallId ? { programCallId } : {}) });
      held.catch(() => undefined);
    };
    const shown = () => delivered.map((calls) => calls.map((event) => event.type === "tool_call"
      ? `${event.name}${event.invalidInput ? `:${event.invalidInput.reason}` : ""}` : event.type));
    return { round, call, delivered, shown, state, fail, stopProgram };
  }

  it("hands over all calls in the order of the answer, whatever order the bridge saw", async () => {
    const h = setup({ announcedOnly: () => true });
    for (const id of ["a", "b", "c"]) h.round.announce(id, `read_${id}`);
    for (const id of ["c", "a", "b"]) h.call(`read_${id}`, id);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toEqual([]);
    h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read_a", "read_b", "read_c"]]);
    expect(h.stopProgram).toHaveBeenCalledTimes(1);
    expect(() => h.call("read_d")).toThrow();
  });

  it("names a call that never arrives and one the program settled itself", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.round.announce("b", "write"); h.call("read", "a"); h.round.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.delivered).toEqual([]);
    h.round.settle("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read", "write:not-run"]]);
  });

  it("does not wait without end for a call that never arrives", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.round.end();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.shown()).toEqual([["read:not-run"]]);
  });

  it("runs no call of a cut answer", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.call("read", "a"); h.round.end(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read:not-run"]]);
  });

  it("runs neither a call the answer does not hold nor one of an abandoned try", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("old", "write"); h.call("write", "old"); h.round.restart();
    h.round.announce("new", "read"); h.call("read", "new"); h.call("write", "extra"); h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read"]]);
  });

  it("does not run a call under the id of a call to another tool", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.call("write", "a"); h.round.end();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.shown()).toEqual([["read:not-run"]]);
  });

  it("ends the turn when only calls arrived that the answer does not hold", async () => {
    const h = setup({ announcedOnly: () => true });
    h.call("write", "extra"); h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.delivered).toEqual([]);
    expect(h.fail).toHaveBeenCalledTimes(1);
  });

  it("refuses the same call when the program hands it over again", async () => {
    const h = setup({ endsByQuiet: true });
    h.call("write", "a");
    expect(() => h.call("write", "a")).toThrow("subscription-host-tool-repeated");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS);
    expect(h.shown()).toEqual([["write"]]);
  });

  it("waits a quiet time after the last sign of life where no end is known", async () => {
    const h = setup({ endsByQuiet: true });
    h.call("read");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS - 1);
    h.call("list");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS - 1);
    h.round.seen();
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS - 1);
    expect(h.stopProgram).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.shown()).toEqual([["read", "list"]]);
  });

  it("names a call that arrives while the program stops, and runs it not", async () => {
    let stopped: () => void = () => undefined;
    const h = setup({ endsByQuiet: true, stopProgram: () => new Promise<void>((resolve) => { stopped = resolve; }) });
    h.call("read");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS);
    expect(() => h.call("write")).toThrow();
    stopped();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read", "write:not-run"]]);
  });

  it("does not wait for a program that does not stop", async () => {
    const h = setup({ endsByQuiet: true, stopProgram: () => new Promise<void>(() => undefined) });
    h.call("read");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS + 500);
    expect(h.shown()).toEqual([["read"]]);
  });

  it("does not take silence for the end of the answer", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.call("read", "a");
    await vi.advanceTimersByTimeAsync(CALL_SILENCE_LIMIT_MS - 1);
    expect(h.stopProgram).not.toHaveBeenCalled();
    h.round.announce("b", "write"); h.call("write", "b"); h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read", "write"]]);
    expect(h.delivered).toHaveLength(1);
  });

  it("ends the turn when the end never comes, and names the calls that did not run", async () => {
    const queue = new SubscriptionEventQueue(() => new Error("overflow"));
    const deliver = vi.fn();
    const answer = new SubscriptionAnswer({
      announcedOnly: () => true, blocked: () => false, deliver, stopProgram: () => undefined, fail: () => queue.fail(new Error("dead")),
    });
    answer.call("a", "write"); answer.hold({ id: "own", name: "write", input: {}, programCallId: "a" }).catch(() => undefined);
    const seen: StreamEvent[] = [];
    const read = (async () => { for await (const event of answer.read(queue, () => false)) seen.push(event); })();
    const failed = expect(read).rejects.toThrow("dead");
    await vi.advanceTimersByTimeAsync(CALL_SILENCE_LIMIT_MS);
    await failed;
    expect(deliver).not.toHaveBeenCalled();
    expect(answer.handedOver).toBe(false);
    expect(seen).toMatchObject([{ type: "tool_call", name: "write", input: {}, invalidInput: { reason: "not-run" } }]);
  });

  it("gives a silent program a reply, and still runs the call when its answer ends", async () => {
    const h = setup({ announcedOnly: () => true, resultsFollowTheEnd: true });
    h.round.announce("a", "read");
    const replied = vi.fn();
    void h.round.hold({ id: "own-a", name: "read", input: {}, programCallId: "a" }).catch(replied);
    await vi.advanceTimersByTimeAsync(CALL_REPLY_MS - 1);
    expect(replied).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(replied).toHaveBeenCalledTimes(1);
    expect(h.fail).not.toHaveBeenCalled();
    h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["read"]]);
  });

  it("never runs a call that got a reply beside a later one, even if the program does not say that it broke off", async () => {
    const h = setup({ announcedOnly: () => true, resultsFollowTheEnd: true });
    h.round.announce("old", "write"); h.call("write", "old");
    await vi.advanceTimersByTimeAsync(CALL_REPLY_MS);
    h.round.announce("new", "write"); h.call("write", "new"); h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["write:not-run", "write"]]);
  });

  it("drops and answers the calls of a broken try, so that a call that writes runs once", async () => {
    const h = setup({ announcedOnly: () => true });
    h.round.announce("old", "write");
    const old = h.round.hold({ id: "own-old", name: "write", input: {}, programCallId: "old" });
    const answered = expect(old).rejects.toThrow("subscription-host-tool-unavailable");
    h.round.restart();
    await answered;
    h.round.announce("new", "write"); h.call("write", "new"); h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toEqual([["write"]]);
  });

  it("logs a refused call by its name only", async () => {
    warn.mockClear();
    const h = setup({ announcedOnly: () => true });
    h.round.announce("a", "read"); h.call("read", "a"); h.call("write", "foreign");
    expect(() => h.round.hold({ id: "own", name: "read", input: { secret: "s" }, programCallId: "a" })).toThrow();
    h.round.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(() => h.call("late", "c")).toThrow();
    expect(warn.mock.calls.map(([data]) => data)).toEqual([{ tools: ["read"] }, { tools: ["write"] }, { tools: ["late"] }]);
  });

  it("says whether the program told that these are all calls", async () => {
    const deliver = vi.fn();
    for (const byQuiet of [true, false]) {
      const h = setup({ endsByQuiet: true, deliver });
      h.round.announce("a", "read"); h.call("read", "a");
      if (!byQuiet) h.round.end();
      await vi.advanceTimersByTimeAsync(CALL_QUIET_MS);
    }
    expect(deliver.mock.calls.map(([, mayMiss]) => mayMiss)).toEqual([true, false]);
  });

  it.each(["known end", "quiet time"])("hands over nothing when the person stops just before (%s)", async (path) => {
    const h = setup({ endsByQuiet: true });
    h.round.announce("a", "read"); h.call("read", "a"); h.call("write", "b");
    if (path === "known end") h.round.end();
    else await vi.advanceTimersByTimeAsync(CALL_QUIET_MS - 1);
    h.state.blocked = true;
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS);
    expect(h.delivered).toEqual([]);
    expect(h.fail).toHaveBeenCalledTimes(1);
  });

  it("names the calls that no longer fit", async () => {
    const h = setup({ endsByQuiet: true });
    for (let index = 0; index < 66; index++) h.call("read");
    await vi.advanceTimersByTimeAsync(CALL_QUIET_MS);
    expect(h.shown()[0]?.filter((name) => name === "read")).toHaveLength(64);
    expect(h.shown()[0]?.filter((name) => name === "read:not-run")).toHaveLength(2);
  });
});
