import type { TerminalDataEvent, TerminalExitEvent } from "../shared/terminal-session.js";
import { TERMINAL_REPLAY_MAX_BYTES } from "../shared/terminal-session.js";

/** Output under way that the page has not confirmed. More than this waits here, so other answers never queue behind a flood. */
const UNDER_WAY_CHARS = 256 * 1024;
const PIECE_CHARS = 32 * 1024;
/** Above it the shell is held, as with a slow terminal; the program in it waits. */
const HOLD_ABOVE_CHARS = 512 * 1024;
const RELEASE_BELOW_CHARS = 128 * 1024;
const JOIN_MS = 5;
/** Dropping the oldest output copies all that is kept, so without a page it waits until as much again has come. */
const CUT_ABOVE_CHARS = 2 * TERMINAL_REPLAY_MAX_BYTES;
/** A page that has confirmed nothing for so long is not there any more, and its shells must not stand still for it. */
const STUCK_MS = 30_000;
/** Clears a terminal before output whose beginning was dropped. */
const RESET = "\x1bc";

interface Tab {
  info?: Omit<TerminalDataEvent, "chunk">;
  /** Its page has asked for it and has no answer yet; the answer may hold what waits here. */
  opening: boolean;
  waiting: string;
  /** Output before `waiting` was dropped. */
  cut: boolean;
  held: boolean;
  exit?: TerminalExitEvent;
}

/** The first characters of a text, never half of a pair. */
function head(text: string, size: number): string {
  const code = text.charCodeAt(size - 1);
  return text.slice(0, text.length > size && code >= 0xd800 && code <= 0xdbff ? size - 1 : size);
}

/** The last output worth keeping, from the start of a line, as the replay of a terminal does. */
function tail(text: string): string {
  const kept = text.slice(-TERMINAL_REPLAY_MAX_BYTES);
  return kept.slice(kept.indexOf("\n") + 1);
}

/**
 * Terminal output on its way to a page. A connected page sets the pace: beyond what it confirms, the shell is held. Without a page the
 * shell runs on, and only the end of what it prints is kept. A terminal that the page has not asked for sends nothing: the answer to that
 * brings what it shows.
 */
export class RemoteTerminalOutput {
  private readonly tabs = new Map<string, Tab>();
  private underWay: { readonly at: number; readonly size: number; readonly since: number }[] = [];
  private connected = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly io: {
    /** Puts an event on the stream and gives its place there. */
    readonly send: (event: TerminalDataEvent | TerminalExitEvent) => number;
    readonly hold: (tabId: string, held: boolean) => void;
  }) {}

  data({ chunk, ...info }: TerminalDataEvent): void {
    const tab = this.tabs.get(info.tabId);
    if (!tab) return;
    tab.info = info;
    tab.waiting += chunk;
    this.settle(tab);
    this.soon();
  }

  /** Follows the last output of its shell. */
  exit(event: TerminalExitEvent): void {
    const tab = this.tabs.get(event.tabId);
    if (!tab) return;
    tab.exit = event;
    this.soon();
  }

  /** The page asks for this terminal, with what it shows now. */
  opening(tabId: string): void {
    this.close(tabId);
    this.tabs.set(tabId, { opening: true, waiting: "", cut: false, held: false });
  }

  /** The answer is on its way. `replayed`: it holds everything printed until now. */
  opened(tabId: string, replayed: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.opening = false;
    if (replayed) {
      tab.waiting = "";
      tab.cut = false;
      this.settle(tab);
    }
    this.soon();
  }

  close(tabId: string): void {
    if (this.tabs.get(tabId)?.held) this.io.hold(tabId, false);
    this.tabs.delete(tabId);
  }

  /** Whether the page has stopped confirming. */
  stuck(): boolean {
    const [oldest] = this.underWay;
    return oldest !== undefined && Date.now() - oldest.since > STUCK_MS;
  }

  /** The stream goes on after `from`; what was sent later is sent again by it. */
  connect(from: number): void {
    if (!this.connected) for (const tab of this.tabs.values()) this.cut(tab, TERMINAL_REPLAY_MAX_BYTES);
    this.connected = true;
    this.acknowledge(from);
  }

  disconnect(): void {
    this.connected = false;
    for (const [tabId, tab] of this.tabs) this.settle(tab, tabId);
  }

  acknowledge(at: number): void {
    this.underWay = this.underWay.filter((sent) => sent.at > at);
    this.soon();
  }

  /** Another page begins, or the window is gone. */
  clear(): void {
    this.disconnect();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.underWay = [];
    this.tabs.clear();
  }

  /** Keeps the end of what waits, once that is longer than `above`. */
  private cut(tab: Tab, above: number): void {
    if (tab.waiting.length <= above) return;
    tab.waiting = tail(tab.waiting);
    tab.cut = true;
  }

  private settle(tab: Tab, tabId = tab.info?.tabId): void {
    if (!this.connected) this.cut(tab, CUT_ABOVE_CHARS);
    const held = this.connected && tab.waiting.length > (tab.held ? RELEASE_BELOW_CHARS : HOLD_ABOVE_CHARS);
    if (held === tab.held || tabId === undefined) return;
    tab.held = held;
    this.io.hold(tabId, held);
  }

  private soon(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, JOIN_MS);
  }

  private flush(): void {
    let room = UNDER_WAY_CHARS - this.underWay.reduce((sum, { size }) => sum + size, 0);
    // A piece of each in turn, so that one busy shell leaves room for the others.
    for (let sent = true; this.connected && sent;) {
      sent = false;
      for (const [tabId, tab] of this.tabs) {
        if (tab.opening) continue;
        if (tab.waiting && tab.info && room > 0) {
          const piece = head(tab.waiting, PIECE_CHARS);
          tab.waiting = tab.waiting.slice(piece.length);
          const at = this.io.send({ ...tab.info, chunk: tab.cut ? RESET + piece : piece });
          tab.cut = false;
          this.underWay.push({ at, size: piece.length, since: Date.now() });
          room -= piece.length;
          sent = true;
          this.settle(tab);
        }
        if (!tab.waiting && tab.exit) {
          this.io.send(tab.exit);
          this.tabs.delete(tabId);
        }
      }
    }
  }
}
