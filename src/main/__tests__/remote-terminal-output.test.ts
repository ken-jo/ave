import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalDataEvent, TerminalExitEvent } from "../../shared/terminal-session.js";
import { RemoteTerminalOutput } from "../remote-terminal-output.js";

const shell = (tabId: string) => ({ tabId, lane: "manual" as const, terminalSessionId: "a".repeat(32) });
const MIB = 1024 * 1024;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const sent: (TerminalDataEvent | TerminalExitEvent)[] = [];
  const held = new Map<string, boolean>();
  const output = new RemoteTerminalOutput({ send: (event) => sent.push(event), hold: (tabId, value) => { held.set(tabId, value); } });
  const print = (tabId: string, chunk: string) => output.data({ ...shell(tabId), chunk });
  const shown = (tabId: string) => sent.map((event) => event.tabId === tabId && "chunk" in event ? event.chunk : "").join("");
  const open = (tabId: string) => {
    output.opening(tabId);
    output.opened(tabId, false);
  };
  output.connect(0);
  return { output, sent, held, print, shown, open };
}

describe("terminal output on its way to another computer", () => {
  it("joins what comes together and tells the end last", () => {
    const { output, sent, print, open } = setup();
    open("one");
    print("one", "a");
    print("one", "b");
    output.exit({ ...shell("one"), exitCode: 0 });
    vi.advanceTimersByTime(10);
    expect(sent).toEqual([{ ...shell("one"), chunk: "ab" }, { ...shell("one"), exitCode: 0 }]);
  });

  it("holds a flooding shell until the page confirms, loses nothing of it and leaves room for the others", () => {
    const { output, sent, held, print, shown, open } = setup();
    open("busy");
    open("quiet");
    let printed = "";
    let line = 0;
    let most = 0;
    while (printed.length < 5 * MIB) {
      if (!held.get("busy")) {
        line += 1;
        const chunk = `${String(line).padStart(1023, "0")}\n`.repeat(64);
        printed += chunk;
        print("busy", chunk);
      } else {
        output.acknowledge(sent.length);
      }
      vi.advanceTimersByTime(10);
      most = Math.max(most, printed.length - shown("busy").length);
    }
    expect(most).toBeLessThan(MIB);
    print("quiet", "$ ");
    for (let turn = 0; turn < 100; turn += 1) {
      output.acknowledge(sent.length);
      vi.advanceTimersByTime(10);
    }
    expect(shown("busy") === printed).toBe(true);
    expect(shown("quiet")).toBe("$ ");
    expect(held.get("busy")).toBe(false);
  });

  it("lets the shell run on without a page and then shows the end of it on a cleared screen", () => {
    const { output, held, print, shown, open } = setup();
    open("one");
    for (let part = 0; part < 20; part += 1) print("one", "x".repeat(64 * 1024));
    expect(held.get("one")).toBe(true);
    output.disconnect();
    expect(held.get("one")).toBe(false);
    for (let line = 0; line < 200_000; line += 1) print("one", `line ${line}\n`);
    expect(held.get("one")).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(shown("one")).toBe("");
    output.connect(0);
    for (let turn = 0; turn < 20; turn += 1) {
      vi.advanceTimersByTime(10);
      output.acknowledge(1_000);
    }
    const text = shown("one");
    expect(text.startsWith("\x1bcline ")).toBe(true);
    expect(text.endsWith("line 199999\n")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MIB + 2);
  });

  it("shows a page that comes back no more than the end, also when nothing was cut before", () => {
    const { output, print, shown, open } = setup();
    open("one");
    output.disconnect();
    const lines = Array.from({ length: 1536 }, (_, line) => `${String(line).padStart(1022, "0")}\n`);
    for (const line of lines) print("one", line);
    output.connect(0);
    for (let turn = 0; turn < 20; turn += 1) {
      vi.advanceTimersByTime(10);
      output.acknowledge(1_000);
    }
    const printed = lines.join("");
    const kept = printed.slice(-MIB);
    expect(printed.length).toBeGreaterThan(MIB);
    expect(shown("one") === `\x1bc${kept.slice(kept.indexOf("\n") + 1)}`).toBe(true);
  });

  it("sends nothing twice that the answer to the page already holds", () => {
    const { output, sent, print, shown } = setup();
    print("one", "before the page asked");
    output.opening("one");
    print("one", "in the answer");
    vi.advanceTimersByTime(10);
    expect(sent).toEqual([]);
    output.opened("one", true);
    print("one", "after it");
    vi.advanceTimersByTime(10);
    expect(shown("one")).toBe("after it");
  });

  it("keeps the first output of a new shell", () => {
    const { output, print, shown } = setup();
    output.opening("one");
    print("one", "$ ");
    output.opened("one", false);
    vi.advanceTimersByTime(10);
    expect(shown("one")).toBe("$ ");
  });

  it("notices a page that confirms nothing any more", () => {
    const { output, print, open } = setup();
    open("one");
    print("one", "$ ");
    vi.advanceTimersByTime(29_000);
    expect(output.stuck()).toBe(false);
    vi.advanceTimersByTime(2_000);
    expect(output.stuck()).toBe(true);
    output.acknowledge(1);
    expect(output.stuck()).toBe(false);
  });

  it("does not cut a character in two", () => {
    const { sent, print, open } = setup();
    open("one");
    print("one", `${"x".repeat(32 * 1024 - 1)}😀`);
    vi.advanceTimersByTime(10);
    expect(sent.map((event) => "chunk" in event && event.chunk.length)).toEqual([32 * 1024 - 1, 2]);
  });
});
