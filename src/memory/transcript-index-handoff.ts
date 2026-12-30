import { check } from "./transcript-index-format.js";

const READY = 0, WRITING = 1, STOPPED = 2;

// One transferred segment at a time. Only the dedicated synchronous scanner can
// block, and only when it needs the slot again or must read newly staged bytes.
export class SegmentHandoff {
  constructor(readonly state: Int32Array = new Int32Array(new SharedArrayBuffer(4))) {}

  checkActive() {
    check(Atomics.load(this.state, 0) !== STOPPED, "stale");
  }
  drain() {
    if (Atomics.load(this.state, 0) === WRITING) Atomics.wait(this.state, 0, WRITING);
    this.checkActive();
  }
  claim() {
    this.drain();
    check(Atomics.compareExchange(this.state, 0, READY, WRITING) === READY, "stale");
  }
  complete() {
    // A late write cannot undo cancellation, including before the worker waits.
    if (Atomics.compareExchange(this.state, 0, WRITING, READY) === WRITING) Atomics.notify(this.state, 0);
  }
  stop() {
    Atomics.store(this.state, 0, STOPPED);
    Atomics.notify(this.state, 0);
  }
}
