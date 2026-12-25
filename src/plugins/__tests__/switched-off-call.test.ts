import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { callWasSwitchedOff, runSwitchableCall, surroundingSwitchOff } from "../switched-off-call.js";

const state = () => ({ ends: surroundingSwitchOff()?.aborted === true, refused: callWasSwitchedOff() });

describe("the switch-off of a surrounding extension call", () => {
  it("ends the tool calls it makes, and refuses writes of its own extension only", async () => {
    const outer = new AbortController();
    const inner = new AbortController();
    await runSwitchableCall(outer.signal, async () => {
      await runSwitchableCall(inner.signal, async () => {
        outer.abort();
        expect(state()).toEqual({ ends: true, refused: false });
      });
      expect(state()).toEqual({ ends: true, refused: true });
    });
    expect(state()).toEqual({ ends: false, refused: false });
  });

  it("does not follow work that outlives the call into later calls", async () => {
    const outer = new AbortController();
    const later = await runSwitchableCall(outer.signal, async () => AsyncLocalStorage.snapshot());
    outer.abort();
    const fresh = new AbortController();
    expect(await later(() => runSwitchableCall(fresh.signal, async () => state()))).toEqual({ ends: false, refused: false });
    expect(later(surroundingSwitchOff)).toBeUndefined();
  });
});
