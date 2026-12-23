import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { LoopbackTransport } from "../../../core-protocol/loopback-transport.js";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { expectForeignFramesRefused, pageInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: never[]) => unknown>();
const electron = vi.hoisted(() => ({ focused: { id: 7 } as { id: number } | null, save: vi.fn() }));
vi.mock("electron", () => ({
  app: { getPath: () => "/nowhere", on: vi.fn() },
  ipcMain: { handle: (channel: string, handler: (...args: never[]) => unknown) => handlers.set(channel, handler) },
  dialog: { showSaveDialog: electron.save },
  BaseWindow: { getFocusedWindow: () => electron.focused, fromId: (id: number) => ({ window: id }) },
  BrowserWindow: { fromWebContents: () => null },
}));
vi.mock("../../../main/app-state.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../main/app-state.js")>()),
  mainWindowForContents: () => ({ isFocused: () => true }),
}));

import { registerBrowserWorkspaceHandlers } from "../browser-workspace.js";
import { registerDevHandlers } from "../dev.js";
import { registerDiagnosticsHandlers } from "../diagnostics.js";
import { registerHomeDocsHandlers } from "../home-docs.js";
import { registerPluginDirectoryReadGrants } from "../plugin-directory-read-grants-handler.js";
import { registerPromptHandlers } from "../prompts.js";
import { registerSessionGoalHandlers } from "../session-goal.js";
import { registerSessionTasksHandlers } from "../session-tasks.js";
import { registerSkillMemoryHandlers } from "../skill-memory.js";
import { registerTourHandlers } from "../tour.js";
import { registerUsageHandlers } from "../usage.js";

const invoke = pageInvoker(handlers);

beforeEach(() => { handlers.clear(); electron.focused = { id: 7 }; electron.save.mockReset().mockResolvedValue({ canceled: true, filePath: "" }); });

it("small domains refuse a foreign page on every registered channel and send the core nothing", async () => {
  const none = { getMainWindow: () => null } as never;
  registerBrowserWorkspaceHandlers(none, { onChanged: vi.fn(), onPageShortcut: vi.fn(), onFindResult: vi.fn(), onOpenTab: vi.fn() } as never);
  registerDevHandlers(none);
  registerDiagnosticsHandlers(none);
  registerHomeDocsHandlers();
  registerPluginDirectoryReadGrants(none);
  registerPromptHandlers(none);
  registerSessionGoalHandlers(none);
  registerSessionTasksHandlers(none);
  registerSkillMemoryHandlers(none);
  registerTourHandlers(none);
  registerUsageHandlers(none);
  await expectForeignFramesRefused(handlers, 45);
});

describe("the usage export", () => {
  it.each([[{ id: 7 }, [{ window: 7 }]], [null, []]])("asks over the focused window (%o) and writes nothing when cancelled", async (focused, parent) => {
    electron.focused = focused;
    registerUsageHandlers({} as never);
    expect(await invoke(CHANNELS.usage.exportCsv, hostFrameEvent(), [{ a: 1 }])).toEqual({ ok: false, canceled: true });
    expect(electron.save).toHaveBeenCalledExactlyOnceWith(...parent, { defaultPath: "ave-usage.csv", filters: [{ name: "CSV", extensions: ["csv"] }] });
  });
});

describe("a skill memory decision", () => {
  const decision = { scopeId: sha256Hex("scope"), action: "reject", lessonId: "7c1c6b6e-1b53-4b47-b6ec-9b9ea567c8fe", digest: sha256Hex("lesson") };

  const OTHER_LESSON = "7c1c6b6e-1b53-4b47-b6ec-9b9ea567c8ff";

  function setup(writes: (grant: () => boolean) => Promise<boolean>) {
    let focused = true;
    const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, isFocused: () => focused });
    testSurface(contents);
    securitySettingsGestures.observe(contents as never);
    const decide = vi.fn((_decision: object, grant: (...args: unknown[]) => boolean) => writes(() => grant({}, {}, false)));
    registerSkillMemoryHandlers({ conversationLoop: { deps: { skillMemory: { store: { decide } } } } } as never);
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    return { contents, decide, blur: () => { focused = false; }, run: () => invoke(CHANNELS.skillMemory.decide, { sender: contents, senderFrame: contents.mainFrame }, decision) };
  }

  it("may write again within the same decision, as long as the window stands behind it", async () => {
    const answers: boolean[] = [];
    const fixture = setup(async (grant) => { answers.push(grant(), grant()); fixture.blur(); answers.push(grant()); return true; });
    await fixture.run();
    expect(answers).toEqual([true, true, false]);
  });

  it("spends the input: the same record decides nothing a second time", async () => {
    const consume = vi.spyOn(securitySettingsGestures, "consume");
    const attest = vi.spyOn(securitySettingsGestures, "attest");
    try {
      const fixture = setup(async (grant) => grant());
      expect(await fixture.run()).toEqual({ ok: true });
      consume.mockReturnValue(consume.mock.results[0]?.value);
      attest.mockReturnValue(attest.mock.results[0]?.value);
      expect(await fixture.run()).toEqual({ ok: false });
      expect(fixture.decide).toHaveBeenCalledTimes(2);
    } finally { consume.mockRestore(); attest.mockRestore(); }
  });

  it("is refused when the window closes before the write", async () => {
    const fixture = setup(async (grant) => { fixture.contents.emit("destroyed"); return grant(); });
    expect(await fixture.run()).toEqual({ ok: false });
    expect(fixture.decide).toHaveBeenCalledOnce();
  });

  it("is refused when the core receives another decision than the person made", async () => {
    const fixture = setup(async (grant) => grant());
    const send = LoopbackTransport.prototype.send;
    const frames = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame: string) {
      return send.call(this, frame.replaceAll(decision.lessonId, OTHER_LESSON));
    });
    try { expect(await fixture.run()).toEqual({ ok: false }); } finally { frames.mockRestore(); }
    expect(fixture.decide.mock.calls[0]?.[0]).toMatchObject({ lessonId: OTHER_LESSON });
  });
});
