import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_CHAT_FOCUS_SETTLE_MS, holdNewChatFocus } from "../new-chat-focus-hold.js";

describe("holdNewChatFocus", () => {
  let transcript: HTMLDivElement;
  let composer: HTMLTextAreaElement;
  let button: HTMLButtonElement;
  let release: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    transcript = document.createElement("div");
    transcript.textContent = "earlier text";
    composer = document.createElement("textarea");
    button = document.createElement("button");
    document.body.append(transcript, composer, button);
    composer.focus();
  });
  afterEach(() => {
    release?.();
    release = undefined;
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  const hold = (canRestore = () => true) => {
    release = holdNewChatFocus(composer, { canRestore, pressReleasesWithin: () => transcript });
  };
  // Focus leaving for nothing, as a press on a spot that cannot take focus does; the restore runs in a microtask.
  const dropFocus = async () => {
    composer.blur();
    await Promise.resolve();
  };

  it("puts focus that falls to the body back until the window closes", async () => {
    hold();
    await vi.advanceTimersByTimeAsync(NEW_CHAT_FOCUS_SETTLE_MS - 1);
    await dropFocus();
    expect(document.activeElement).toBe(composer);
  });

  it("leaves focus that falls to the body once the window has closed", async () => {
    hold();
    await vi.advanceTimersByTimeAsync(NEW_CHAT_FOCUS_SETTLE_MS);
    await dropFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("ends for good when focus moves to a real element", async () => {
    hold();
    button.focus();
    expect(document.activeElement).toBe(button);
    composer.focus();
    await dropFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("ends on a press inside the chat's own content", async () => {
    hold();
    transcript.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await dropFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps holding through a press outside the chat's content", async () => {
    hold();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await dropFocus();
    expect(document.activeElement).toBe(composer);
  });

  it("does not restore once the chat is no longer the place for focus", async () => {
    hold(() => false);
    await dropFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("stops when disposed", async () => {
    hold();
    release?.();
    await dropFocus();
    expect(document.activeElement).toBe(document.body);
  });
});
