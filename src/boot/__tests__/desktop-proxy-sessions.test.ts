import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

const app = new EventEmitter();
vi.mock("electron", () => ({ app, session: { get defaultSession() { throw new Error("no session exists yet"); } } }));

it("keeps every session from downloading a spelling dictionary, also when no proxy is entered", async () => {
  const { desktopProxy } = await import("../desktop-proxy-sessions.js");
  desktopProxy();
  desktopProxy();
  const added = { setSpellCheckerLanguages: vi.fn(), setProxy: vi.fn() };
  app.emit("session-created", added);
  expect(added.setSpellCheckerLanguages).toHaveBeenCalledExactlyOnceWith([]);
  expect(added.setProxy).not.toHaveBeenCalled();
});
