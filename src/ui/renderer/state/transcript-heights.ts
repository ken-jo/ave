import type { TranscriptTurn } from "../hooks/use-transcript-turns.js";

const ESTIMATE = 300;
const CANVAS = 4_000_000;
const LIMIT = 8192;

// A Fenwick tree stores only corrections to uniform segment estimates. A leaf
// covers 32 addresses. Neither the tree nor the measurement cache owns a row.
export class TranscriptHeights {
  private readonly corrections = new Map<number, number>();
  private sums = new Float64Array(0);
  private count = 0;

  resize(count: number) {
    if (this.count === count) return;
    this.count = count;
    const blocks = Math.ceil(count / 32);
    if (blocks >= this.sums.length || blocks + 4096 < this.sums.length) {
      this.sums = new Float64Array(blocks + 1024);
      for (const [index, value] of this.corrections) this.add(index, value);
    }
    for (const index of this.corrections.keys()) if (index >= count) this.forget(index);
  }

  private add(index: number, delta: number) {
    for (let i = (index >>> 5) + 1; i < this.sums.length; i += i & -i) this.sums[i] += delta;
  }

  has(index: number) {
    return this.corrections.has(index);
  }

  // Paging can renumber every row without changing the mounted turns.
  // Carry measurements only for the exact surviving immutable slices. A
  // replay or a changed neighbour must get a fresh layout estimate.
  movePage(previous: readonly TranscriptTurn[], next: readonly TranscriptTurn[]) {
    const measured = new Map<TranscriptTurn["entries"], { from: number; height: number }>();
    for (const [i, delta] of this.corrections) {
      const turn = previous[i];
      if (turn && i < previous.length - 1) measured.set(turn.entries, { from: i, height: ESTIMATE + delta });
    }
    this.corrections.clear();
    this.sums.fill(0);
    this.resize(next.length);
    for (let i = 0; i < next.length - 1 && measured.size; i++) {
      const turn = next[i];
      const old = measured.get(turn.entries);
      if (!old) continue;
      const { from, height } = old;
      const prior = previous[from];
      measured.delete(turn.entries);
      if (prior.identity === turn.identity && prior.messageKey === turn.messageKey
        && prior.followsAnswer === turn.followsAnswer && prior.active === turn.active
        && previous[from + 1].entries === next[i + 1].entries) {
        this.measure(i, height);
      }
    }
  }

  forget(index: number) {
    const old = this.corrections.get(index);
    if (old !== undefined) {
      this.add(index, -old);
      this.corrections.delete(index);
    }
  }

  measure(index: number, height: number) {
    if (index < 0 || index >= this.count || !(height > 0) || !Number.isFinite(height)) return false;
    const delta = height - ESTIMATE;
    if (Math.abs((this.corrections.get(index) ?? 0) - delta) < 0.25) return false;
    this.forget(index);
    if (this.corrections.size >= LIMIT) this.forget(this.corrections.keys().next().value ?? 0);
    this.corrections.set(index, delta);
    this.add(index, delta);
    return true;
  }

  top(index: number) {
    let sum = index * ESTIMATE;
    for (let i = index >>> 5; i > 0; i -= i & -i) sum += this.sums[i];
    for (let i = index & ~31; i < index; i++) sum += this.corrections.get(i) ?? 0;
    return sum;
  }

  address(pixel: number) {
    let block = 0;
    let sum = 0;
    for (let bit = 2 ** Math.floor(Math.log2(this.sums.length)); bit >= 1; bit /= 2) {
      const next = block + bit;
      if (next < this.sums.length && next * 32 <= this.count
        && sum + this.sums[next] + next * 32 * ESTIMATE <= pixel) {
        sum += this.sums[next];
        block = next;
      }
    }
    let i = block * 32;
    sum += i * ESTIMATE;
    while (i < this.count) {
      sum += ESTIMATE + (this.corrections.get(i) ?? 0);
      if (sum > pixel) break;
      i++;
    }
    return Math.max(0, Math.min(i, this.count - 1));
  }

  // A row to keep stays mounted with every row between it and the view.
  range(pixel: number, height: number, origin: number, lead: number, keep?: number, paintAhead = height) {
    const total = this.top(this.count);
    const y = Math.max(0, Math.min(total - height, pixel));
    const max = Math.max(0, total - CANVAS);
    const rebase = y < origin + CANVAS / 5 || y + height > origin + CANVAS * 0.8;
    const base = Math.max(0, Math.min(max, rebase ? y - CANVAS / 2 : origin));
    // The sticky window holds the last painted frame across longer jumps. Only
    // the direction of motion needs additional rows beyond that painted margin.
    const margin = Math.min(height, paintAhead);
    const first = Math.min(keep ?? Infinity, this.address(y - Math.max(margin, -lead * height)));
    const end = Math.min(this.count, Math.max(keep ?? 0, this.address(y + height + Math.max(margin, lead * height))) + 1);
    return { first, end, base, before: Math.max(0, this.top(first) - base),
      after: Math.max(0, Math.min(total, base + CANVAS) - this.top(end)) };
  }
}
