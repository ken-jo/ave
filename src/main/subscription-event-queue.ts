import type { StreamEvent } from "../engine/llm/types.js";

// How much of one answer may wait to be read. A program can send a long answer in many small records faster than the conversation reads them.
const MAX_UNREAD_EVENT_BYTES = 8 * 1024 * 1024;

interface Waiter {
  readonly resolve: (result: IteratorResult<StreamEvent>) => void;
  readonly reject: (reason: Error) => void;
}

// The events of one turn between a program's callbacks and the single reader of its answer.
export class SubscriptionEventQueue implements AsyncIterable<StreamEvent> {
  private readonly unread: ({ readonly event: StreamEvent; readonly bytes: number } | undefined)[] = [];
  private head = 0;
  private unreadBytes = 0;
  private waiter: Waiter | null = null;
  private completed = false;
  private failure: Error | null = null;

  constructor(private readonly overflowError: () => Error) {}

  // False when the event did not fit; the turn has then failed.
  push(event: StreamEvent): boolean {
    if (this.completed || this.failure) return true;
    const waiter = this.takeWaiter();
    if (waiter) {
      waiter.resolve({ value: event, done: false });
      return true;
    }
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    if (this.unreadBytes + bytes > MAX_UNREAD_EVENT_BYTES) {
      this.fail(this.overflowError());
      return false;
    }
    this.unread.push({ event, bytes });
    this.unreadBytes += bytes;
    return true;
  }

  finish(): void {
    if (this.completed || this.failure) return;
    this.completed = true;
    this.takeWaiter()?.resolve({ value: undefined, done: true });
  }

  // Also after finish(): a late refusal must take back a scheduled tool call that has not been read.
  fail(error: Error): void {
    if (this.failure) return;
    this.unread.length = 0;
    this.head = 0;
    this.unreadBytes = 0;
    this.failure = error;
    this.takeWaiter()?.reject(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    return { next: () => this.next() };
  }

  private async next(): Promise<IteratorResult<StreamEvent>> {
    if (this.failure) throw this.failure;
    const next = this.unread[this.head];
    if (next) {
      // Release payloads immediately. A producer can keep the queue nonempty for the entire turn.
      this.unread[this.head++] = undefined;
      if (this.head === this.unread.length) {
        this.unread.length = 0;
        this.head = 0;
      } else if (this.head >= 1024 && this.head * 2 >= this.unread.length) {
        this.unread.splice(0, this.head);
        this.head = 0;
      }
      this.unreadBytes -= next.bytes;
      return { value: next.event, done: false };
    }
    if (this.completed) return { value: undefined, done: true };
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }

  private takeWaiter(): Waiter | null {
    const waiter = this.waiter;
    this.waiter = null;
    return waiter;
  }
}
