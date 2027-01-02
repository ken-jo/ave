import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findNoticeSentences } from "../../__tests__/support/notice-sentences.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { deliverNotice, postNotice } from "../../boot/desktop-loopback.js";
import * as markdown from "../../shared/strip-markdown.js";
import { en, type MessageCatalogKey } from "../../i18n/messages/en.js";
import { ko } from "../../i18n/messages/ko.js";
import { capTitle, notificationBodyPreview } from "../../shared/notification-preview.js";
import { NOTIFICATION_BODY_MAX_CHARS } from "../../shared/notification-types.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
// Audit notification metadata, never the body, which may contain PII.
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import {
  NotificationService,
  IPC_NOTIFICATION_TOAST,
  IPC_NOTIFICATION_CLICKED,
  NOTIFICATION_KINDS,
  __test,
} from "../notification-service.js";

interface MockWindow {
  isDestroyed: () => boolean;
  isFocused: () => boolean;
  isMinimized: () => boolean;
  show: () => void;
  focus: () => void;
  restore: () => void;
  webContents: { send: (channel: string, payload: unknown) => void; isDestroyed: () => boolean; on: (...args: unknown[]) => void; once: (...args: unknown[]) => void };
}

let notificationLogs: ReturnType<typeof collectPermissionEvents>;
beforeEach(() => { notificationLogs = collectPermissionEvents(); });
afterEach(() => notificationLogs.restore());

function makeMockWindow(opts: {
  destroyed?: boolean;
  focused?: boolean;
  minimized?: boolean;
} = {}): MockWindow & {
  show: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  webContents: { send: ReturnType<typeof vi.fn>; isDestroyed: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; once: ReturnType<typeof vi.fn> };
} {
  return {
    isDestroyed: vi.fn(() => opts.destroyed ?? false),
    isFocused: vi.fn(() => opts.focused ?? false),
    isMinimized: vi.fn(() => opts.minimized ?? false),
    show: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    webContents: { send: vi.fn(), isDestroyed: vi.fn(() => opts.destroyed ?? false), on: vi.fn((..._args: unknown[]) => undefined), once: vi.fn((..._args: unknown[]) => undefined) },
  };
}

function createService(
  win: MockWindow | null,
  notificationFactory: ConstructorParameters<typeof NotificationService>[0]["notificationFactory"],
  options: Omit<ConstructorParameters<typeof NotificationService>[0], "getMainWindow" | "notificationFactory"> = {},
) {
  const service = new NotificationService({
    getMainWindow: () => win as unknown as Electron.BrowserWindow,
    notificationFactory,
    isReady: () => true,
    isTestEnv: () => false,
    ...options,
  });
  if (win && !win.isDestroyed()) service.setHistorySubscriber(win.webContents as unknown as Electron.WebContents, true);
  return service;
}

interface FactoryCall {
  title: string;
  body: string;
  silent: boolean;
  urgency: "normal" | "critical" | "low";
  show: ReturnType<typeof vi.fn>;
  clickHandler?: () => void;
}

function makeNotificationFactoryStub(): {
  factory: NonNullable<ConstructorParameters<typeof NotificationService>[0]["notificationFactory"]>;
  calls: FactoryCall[];
} {
  const calls: FactoryCall[] = [];
  const factory: NonNullable<ConstructorParameters<typeof NotificationService>[0]["notificationFactory"]> = (opts) => {
    const entry: FactoryCall = {
      ...opts,
      show: vi.fn(),
    };
    calls.push(entry);
    return {
      show: entry.show,
      on: (event, handler) => {
        if (event === "click") entry.clickHandler = handler;
      },
    };
  };
  return { factory, calls };
}

function makeActivationRegistrationStub(): {
  register: NonNullable<ConstructorParameters<typeof NotificationService>[0]["notificationActivationRegistration"]>;
  getHandler: () => ((details: Electron.ActivationArguments) => void) | undefined;
} {
  let handler: ((details: Electron.ActivationArguments) => void) | undefined;
  const register = vi.fn((next: (details: Electron.ActivationArguments) => void) => {
    handler = next;
  });
  return {
    register,
    getHandler: () => handler,
  };
}

// Notice texts that are no sentence of the catalog: a person's or a model's own words, a name or a path, capped at delivery.
// The value names the catalog sentences such a text can still hold.
const ownWords: Record<string, MessageCatalogKey[]> = {
  "src/alerts/service.ts: formatPluginNotificationTitle( (key, vars) => translate(this.deps.locale(), key, vars), pluginId, pluginDisplayName, rendered.title, )": ["alerts.pluginNotificationTitle", "alerts.pluginNotificationIdOnly"],
  "src/alerts/service.ts: rendered.notificationBody": [],
  "src/alerts/service.ts: rendered.title": [],
  "src/boot/conversation.ts: postNotice(notificationService, cue)": [], // hands a notice on
  "src/boot/desktop-loopback.ts: deliverNotice(service, cue)": [], // hands a notice on
  "src/boot/desktop-loopback.ts: service.deliver(notification as unknown as FireOptions)": [], // hands a notice on
  "src/boot/steps/hook-system-wiring.ts: policy.leftOut.join(\", \")": [],
  "src/boot/steps/hook-system-wiring.ts: policy.unreadable": [],
  "src/boot/steps/routines-wiring.ts: routine.notificationBody": [],
  "src/boot/steps/routines-wiring.ts: routine.notificationTitle": [],
  "src/boot/steps/routines-wiring.ts: routine.title": [],
  "src/engine/turn/run-turn.ts: result.text": [],
  "src/ipc/domains/plugins.ts: appMessageSource(serverId)": [],
  "src/ipc/domains/plugins.ts: body": [],
  "src/ipc/domains/plugins.ts: title.trim()": [],
  "src/main/ask-user-question-gate.ts: req.questions[0].question": [],
  "src/main/shutdown-routines.ts: routine.notificationBody": [],
  "src/main/shutdown-routines.ts: routine.notificationTitle": [],
  "src/main/shutdown-routines.ts: routine.title": [],
  "src/permissions/approval-gate.ts: this.notificationBody(fullReq)": [],
  "src/tools/invocation-ledger.ts: lifecycle.fire(new LedgerDenial(reason ?? entry.denyReasons[0]?.reason ?? \"\"))": [], // no notice
  "src/ui/renderer/preview/terminal-attention.ts: label(tabId)": ["mainPanels.terminalNotificationTitle"],
  "src/ui/renderer/preview/terminal-attention.ts: message": [],
};

const damagedFile = (key: string): string => ["%USERPROFILE%", ".ave", ({
  routines: "routine\\routines.json", skills: "skills\\approvals.json", replay: "a2a-remote\\exact-send-replay.json",
  remote: "a2a-remote\\client-state.json", device: "tailnet\\own-device-admission.json",
}[/^storageRecovery\.([a-z]+)Damaged/u.exec(key)?.[1] ?? ""] ?? "unknown store ".repeat(9))].join("\\");

describe("NotificationService — body truncation", () => {
  const notices = findNoticeSentences();

  it("knows where every notice in the source takes its text from", () => {
    expect([...notices.unresolved].sort()).toEqual(Object.keys(ownWords).sort());
  });

  it("reports a notice text that it cannot follow", () => {
    const directory = mkdtempSync(join(tmpdir(), "notice-sentences-"));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "new-notice.ts");
    writeFileSync(path, `postNotice(s, { kind: "system", title: t("be_hooks.faultyOffTitle"), body: "Raw words" });
      service.fire({ kind: "system", title: wording(), ...(a ? { body: t("be_hooks.faultyBody") } : { body: t(missing) }) }); postNotice(s, built);`);
    const found = findNoticeSentences([path]);
    expect([...found.titles, ...found.bodies]).toEqual(["be_hooks.faultyOffTitle", "be_hooks.faultyBody"]);
    expect([...found.unresolved].map((entry) => entry.slice(entry.indexOf(": ") + 2))).toEqual(["\"Raw words\"", "wording()", "missing", "postNotice(s, built)"]);
  });

  it("keeps bilingual notification titles and bodies within the preview limit", () => {
    const keys = new Set([...notices.titles, ...notices.bodies, ...Object.values(ownWords).flat()] as MessageCatalogKey[]);
    for (const locale of ["en", "ko"] as const) {
      const catalog = locale === "en" ? en : ko;
      for (const key of keys) {
        const recovery = key.startsWith("storageRecovery.");
        const hook = (key.startsWith("be_hooks.") || key.startsWith("be_permissionRules.notice")) && (key.endsWith("Title") || key.endsWith("Body"));
        const damaged = recovery && /Damaged(?:Title)?$/u.test(key);
        const value = hook ? catalog[key].replace("{name}", "x".repeat(40))
          : damaged ? catalog[key].replace("{file}", damagedFile(key)) : catalog[key];
        const label = `${locale} ${key}`;
        const title = key.endsWith("Title") || key === "alerts.pluginNotificationIdOnly";
        const preview = title ? capTitle(value) : notificationBodyPreview(value);
        expect(preview, label).toBe(value);
        // A notice that names a file has both lines: each is capped by itself.
        if (damaged) continue;
        if (recovery && title) {
          const body = catalog[key.slice(0, -5) as MessageCatalogKey] ?? catalog["storageRecovery.saved"];
          expect([...`${value} ${body}`].length, label).toBeLessThanOrEqual(NOTIFICATION_BODY_MAX_CHARS);
        }
        if (recovery && !title) {
          const heading = catalog[`${key}Title` as MessageCatalogKey];
          expect(heading, label).toBeTruthy();
          expect([...`${heading} ${value}`].length, label).toBeLessThanOrEqual(NOTIFICATION_BODY_MAX_CHARS);
        }
      }
    }
  });

  it("caps body at 80 chars and appends ellipsis", () => {
    const long = "x".repeat(120);
    const result = __test.truncateBody(long);
    // Codepoint length: 80 base + 1 ellipsis = 81 codepoints.
    expect([...result].length).toBe(81);
    expect(result.endsWith("…")).toBe(true);
  });

  it("leaves short bodies untouched", () => {
    const short = "짧은 응답";
    expect(__test.truncateBody(short)).toBe(short);
  });

  it("strips C0 control chars and DEL (M1)", () => {
    const dirty = "hello\r\n\x1b[31mworld\x1b[0m\x07\x7fend";
    expect(__test.truncateBody(dirty)).toBe("hello[31mworld[0mend");
  });

  it("L5: strips C1 control chars (0x80–0x9F) — Windows toast XML safety", () => {
    // C1 range (\x80–\x9F) can surprise Windows toast XML just like C0 range.
    const dirty = "start\x80mid\x9fend";
    expect(__test.stripControlChars(dirty)).toBe("startmidend");
  });

  it("collapses ANSI/CR/LF to a clean single-line string (M1)", () => {
    const dirty = "line1\nline2\r\nline3";
    expect(__test.truncateBody(dirty)).toBe("line1line2line3");
  });

  it("UTF-16 surrogate-safe truncation: emoji at boundary stays whole (L1)", () => {
    // 79 chars + 4-byte emoji at codepoint 80. Without surrogate-safe slicing, `string.slice(0, 80)` would split the emoji's surrogate pair.
    const padding = "x".repeat(79);
    const emoji = "\u{1F389}"; // 🎉 — code-point 0x1F389, surrogate pair in UTF-16.
    const input = padding + emoji + "rest";
    const result = __test.truncateBody(input);
    // Should contain the whole emoji (or none of it), never a lone surrogate.
    const codepoints = [...result];
    expect(codepoints.length).toBe(81); // 80 + ellipsis
    // Emoji at position 79 (0-indexed) should be intact.
    expect(codepoints[79]).toBe(emoji);
  });
});

describe("NotificationService — the file of a notice and its full text", () => {
  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "notice-file-"));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
    const home = join(root, "home");
    mkdirSync(join(home, "store"), { recursive: true });
    vi.stubEnv("AVE_HOME", home);
    const win = makeMockWindow({ focused: true });
    const service = createService(win, makeNotificationFactoryStub().factory);
    const post = (file?: string, body = "Body") => {
      service.fire({ kind: "system", title: "Title", body, bypassFocusGate: true, ...(file !== undefined ? { file } : {}) });
      return win.webContents.send.mock.lastCall?.[1] as { id: string; hasFile?: true; body: string; detail?: string };
    };
    return { root, home, service, post };
  };

  it("keeps the path in main and knows when the file is gone", () => {
    const { home, service, post } = fixture();
    const copy = join(home, "store", "record.json.damaged.bak");
    writeFileSync(copy, "{");
    const payload = post(copy);
    expect(payload.hasFile).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(home);
    expect(service.noticeFile(payload.id)).toBe(copy);
    expect(service.noticeFile("main:999")).toBeUndefined();
    expect(service.noticeFile(post().id)).toBeUndefined();
    rmSync(copy);
    expect(service.noticeFile(payload.id)).toBeNull();
  });

  it("offers no file outside Ave's home, and none that is missing or the home itself", () => {
    const { root, home, service, post } = fixture();
    writeFileSync(join(root, "outside.json"), "{}");
    for (const path of [join(root, "outside.json"), join(home, "..", "outside.json"), join(home, "store", "missing.json"), home]) {
      const payload = post(path);
      expect(payload.hasFile, path).toBeUndefined();
      expect(service.noticeFile(payload.id), path).toBeUndefined();
    }
  });

  it("follows no link, neither at the file nor at a folder above it", () => {
    const { root, home, service, post } = fixture();
    const folder = join(home, "store");
    const copy = join(folder, "copy.json");
    writeFileSync(copy, "{}");
    const { id } = post(copy);
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "copy.json"), "{}");
    rmSync(folder, { recursive: true });
    symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir");
    expect(service.noticeFile(id)).toBeNull();
    if (process.platform === "win32") return;
    rmSync(folder);
    mkdirSync(folder);
    symlinkSync(join(outside, "copy.json"), copy);
    expect(service.noticeFile(id)).toBeNull();
  });

  it("forgets the file with its notice after fifty newer ones", () => {
    const { home, service, post } = fixture();
    const copy = join(home, "store", "copy.json");
    writeFileSync(copy, "{}");
    const { id } = post(copy);
    for (let more = 0; more < 49; more += 1) post();
    expect(service.noticeFile(id)).toBe(copy);
    post();
    expect(service.noticeFile(id)).toBeUndefined();
  });

  it("sends the full text only where the short one was cut, with an end", () => {
    const { post } = fixture();
    expect(post(undefined, "가".repeat(80)).detail).toBeUndefined();
    expect(post(undefined, "가".repeat(81))).toMatchObject({ body: `${"가".repeat(80)}…`, detail: "가".repeat(81) });
    expect(post(undefined, "가".repeat(700)).detail).toBe(`${"가".repeat(600)}…`);
  });
});

describe("NotificationService — routing decision", () => {
  let factoryStub: ReturnType<typeof makeNotificationFactoryStub>;

  beforeEach(() => {
    factoryStub = makeNotificationFactoryStub();
  });

  it.each(["direct", "close"])("delivers both notices to the renderer before the next microtask (%s)", async action => {
    const state = { focused: true, destroyed: false };
    const win = makeMockWindow(state);
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => !state.destroyed });
    const cue = { kind: "system" as const, title: "A", body: "Body" };
    const first = postNotice(svc, cue);
    const second = deliverNotice(svc, { ...cue, title: "B" });
    await Promise.resolve();
    if (action === "direct") svc.fire({ ...cue, title: "direct" });
    else state.destroyed = true;
    await Promise.all([first, second]);
    const titles = win.webContents.send.mock.calls.map(([, payload]) => payload.title);
    expect(titles).toEqual(action === "direct" ? ["A", "B", "direct"] : ["A", "B"]);
    expect(factoryStub.calls).toHaveLength(0);
  });

  it("focused, non-minimized system notification → in-app toast IPC", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    const svc = createService(win, factoryStub.factory, {
      isAnyWindowFocused: () => true, // multi-window probe: main is focused
    });
    svc.fire({
      kind: "system",
      title: "동기화 완료",
      body: "hello world",
      contextRef: { sessionId: "s-1" },
    });
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.objectContaining({
        kind: "system",
        title: "동기화 완료",
        body: "hello world",
        contextRef: { sessionId: "s-1" },
      }),
    );
    expect(factoryStub.calls.length).toBe(0);
    // Audit: gate=in-app
    expect(notificationLogs.events[0]).toMatchObject({ event: "notification_created", gate: "in-app", kind: "system" });
    expect(JSON.stringify(notificationLogs.events)).not.toMatch(/hello world|동기화 완료/);
  });

  describe.each([
    { label: "focused", focused: true, minimized: false, osCount: 0 },
    { label: "unfocused", focused: false, minimized: false, osCount: 1 },
    { label: "minimized", focused: false, minimized: true, osCount: 1 },
  ])("$label history delivery", ({ focused, minimized, osCount }) => {
    it.each(["system", "routine", "plugin", "alert", "turn-end"] as const)("records %s exactly once with the existing payload", (kind) => {
      const win = makeMockWindow({ focused, minimized });
      const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => focused });
      const contextRef = { sessionId: "history-session" };
      const surface = testSurface(win.webContents);
      expect(svc.deliver({ kind, title: "Event", body: "Record body", contextRef, sticky: true }))
        .toEqual({ accepted: true, toast: surface });
      expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_NOTIFICATION_TOAST, {
        id: expect.any(String), createdAt: expect.any(Number), kind, title: "Event", body: "Record body", contextRef, sticky: true,
      });
      expect(factoryStub.calls).toHaveLength(osCount);
      if (osCount > 0) expect(factoryStub.calls[0].show).toHaveBeenCalledOnce();
      const fired = notificationLogs.events
        .filter((entry) => entry.event === "notification_created");
      expect(fired).toEqual([expect.objectContaining({ kind, gate: osCount > 0 ? "os" : "in-app" })]);
      expect(notificationLogs.events.every((entry) => !JSON.stringify(entry).includes("Record body"))).toBe(true);
    });
  });

  it("records a markdown answer as a one-line plain preview", () => {
    const win = makeMockWindow({ focused: false });
    const svc = createService(win, () => { throw new Error("notification backend unavailable"); }, {  });
    svc.deliver({ kind: "system", title: "Done", body: ["**Ave 요약 (5줄)**", "1. **종합** 브라우저", "```ts", "run()", "```"].join("\n") });
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_NOTIFICATION_TOAST,
      expect.objectContaining({ body: "Ave 요약 (5줄) 종합 브라우저 run()" }));
  });

  it("retains an unfocused history recipient without accepting a failed OS delivery", () => {
    const win = makeMockWindow({ focused: false });
    const svc = createService(win, () => { throw new Error("notification backend unavailable"); }, {  });
    // Renderer receipt cannot prove visibility; callers must not acknowledge a pending notice after its OS delivery failed.
    const surface = testSurface(win.webContents);
    expect(svc.deliver({ kind: "system", title: "Event", body: "History survives" }))
      .toEqual({ accepted: false, toast: surface });
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_NOTIFICATION_TOAST, expect.objectContaining({ body: "History survives" }));
    expect(notificationLogs.events[0])
      .toMatchObject({ event: "notification_created", gate: "in-app" });
  });

  it("does not acknowledge a forced OS notice merely because the alive renderer accepted its record", () => {
    const win = makeMockWindow({ focused: true });
    const osFactory = vi.fn(() => { throw new Error("notification backend unavailable"); });
    const svc = createService(win, osFactory, { isAnyWindowFocused: () => true });
    const surface = testSurface(win.webContents);
    expect(svc.deliver({ kind: "system", title: "Boundary repaired", body: "Review the repaired boundary", bypassFocusGate: true }))
      .toEqual({ accepted: false, toast: surface });
    expect(osFactory).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_NOTIFICATION_TOAST,
      expect.objectContaining({ kind: "system", title: "Boundary repaired" }));
    expect(notificationLogs.events[0])
      .toMatchObject({ event: "notification_created", gate: "in-app" });
  });

  it("still delivers an OS notification when a background history send fails", () => {
    const win = makeMockWindow({ focused: false });
    win.webContents.send.mockImplementation(() => { throw new Error("window destroyed during delivery"); });
    const svc = createService(win, factoryStub.factory, {  });
    expect(svc.deliver({ kind: "system", title: "Event", body: "OS survives" })).toEqual({ accepted: true });
    expect(factoryStub.calls).toHaveLength(1);
    expect(factoryStub.calls[0].show).toHaveBeenCalledOnce();
  });

  it.each(["approval", "ask-user"] as const)("handles a focused %s with its card and preserves OS delivery when unfocused", (kind) => {
    const win = makeMockWindow({ focused: true });
    let focused = true;
    const clock = vi.spyOn(performance, "now").mockReturnValue(100_000);
    try {
      const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => focused });
      const notice = { kind, title: "Request", body: "private request body" };
      expect(svc.deliver(notice)).toEqual({ accepted: true });
      expect(win.webContents.send).not.toHaveBeenCalled();
      expect(factoryStub.calls).toHaveLength(0);
      const logs = notificationLogs.events;
      expect(logs[0]).toMatchObject({
        event: "notification_created", kind, gate: "in-app", surface: "card",
      });
      expect(JSON.stringify(logs[0])).not.toContain(notice.body);
      if (kind === "approval") {
        // Card handling still consumes the existing approval cooldown.
        expect(svc.deliver(notice)).toEqual({ accepted: false });
        expect(logs[1]).toMatchObject({ event: "notification_suppressed", reasonCode: "cooldown" });
      }
      focused = false;
      clock.mockReturnValue(103_000);
      expect(svc.deliver(notice)).toEqual({ accepted: true });
      expect(factoryStub.calls).toHaveLength(1);
      expect(factoryStub.calls[0].show).toHaveBeenCalledOnce();
      expect(win.webContents.send).not.toHaveBeenCalled();
      expect(logs.at(-1)).toMatchObject({ event: "notification_created", kind, gate: "os" });
    } finally { clock.mockRestore(); }
  });

  it("records a focused completion without an OS cue or OS cooldown consumption", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    let anyFocused = true;
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => anyFocused });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);

    svc.fire({
      kind: "turn-end",
      title: "응답 완료",
      body: "hello world",
      contextRef: { sessionId: "s-1" },
    });

    expect(win.webContents.send).toHaveBeenCalledWith(IPC_NOTIFICATION_TOAST, expect.objectContaining({ kind: "turn-end", body: "hello world" }));
    expect(factoryStub.calls.length).toBe(0);
    const suppressedLog = notificationLogs.events[0];
    const suppressed = suppressedLog;
    expect(suppressed).toMatchObject({
      event: "notification_suppressed",
      kind: "turn-end",
      reasonCode: "foreground",
    });
    expect(JSON.stringify(suppressedLog)).not.toContain("hello world");

    anyFocused = false;
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 1_000);
    svc.fire({
      kind: "turn-end",
      title: "응답 완료",
      body: "hello world",
      contextRef: { sessionId: "s-1" },
    });

    expect(factoryStub.calls.length).toBe(1);
    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("system notifications route through the same in-app toast path", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });

    svc.fire({
      kind: "system",
      title: "Ave reference 업데이트 사용 가능",
      body: "~/.ave/AGENTS.md.new 를 검토해 병합하거나 삭제하세요.",
    });

    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.objectContaining({
        kind: "system",
        title: "Ave reference 업데이트 사용 가능",
      }),
    );
    const log = notificationLogs.events[0];
    expect(log.kind).toBe("system");
  });

  it("minimized window → OS notification path", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const svc = createService(win, factoryStub.factory, {  });
    svc.fire({
      kind: "approval",
      title: "승인 필요",
      body: "long body".repeat(20),
      contextRef: { approvalId: "a-1" },
      urgent: true,
    });
    expect(win.webContents.send).not.toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.anything(),
    );
    expect(factoryStub.calls.length).toBe(1);
    const call = factoryStub.calls[0];
    expect(call.title).toBe("승인 필요");
    expect(call.silent).toBe(true);
    expect(call.urgency).toBe("critical");
    // body capped
    expect(call.body.length).toBe(81);
    // Audit: gate=os (parsed JSON, not substring — see critic iter 1 finding).
    const log = notificationLogs.events[0];
    const parsed = log;
    expect(parsed.gate).toBe("os");
    expect(parsed.kind).toBe("approval");
  });

  it("blurred (non-focused) window → OS path", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const svc = createService(win, factoryStub.factory, {  });
    svc.fire({
      kind: "ask-user",
      title: "질문 도착",
      body: "어떤 작업을 원하시나요?",
    });
    expect(factoryStub.calls.length).toBe(1);
    expect(factoryStub.calls[0].silent).toBe(true); // not urgent → silent
    expect(factoryStub.calls[0].urgency).toBe("normal");
  });

  it("destroyed window → falls through to OS path (focused returns false)", () => {
    const win = makeMockWindow({ destroyed: true, focused: true });
    const svc = createService(win, factoryStub.factory, {  });
    svc.fire({ kind: "routine", title: "wakeup 완료", body: "morning briefing" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(factoryStub.calls.length).toBe(1);
  });

  it("approval kind defaults urgent=true (urgency=critical) and leaves its sound to the approval-needed signal", () => {
    const win = makeMockWindow({ focused: false });
    const svc = createService(win, factoryStub.factory, {  });
    svc.fire({ kind: "approval", title: "승인 필요", body: "do thing?" });
    expect(factoryStub.calls[0].silent).toBe(true);
    expect(factoryStub.calls[0].urgency).toBe("critical");
  });
});

describe("NotificationService — quiet flags", () => {
  it("isTestEnv true → no-op (no audit, no IPC, no factory call)", () => {
    const win = makeMockWindow({ focused: true });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isTestEnv: () => true });
    svc.fire({ kind: "turn-end", title: "x", body: "y" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(factoryStub.calls.length).toBe(0);
    expect(notificationLogs.events.length).toBe(0);
  });

  it("isReady false → no-op", () => {
    const win = makeMockWindow({ focused: true });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isReady: () => false });
    svc.fire({ kind: "turn-end", title: "x", body: "y" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(factoryStub.calls.length).toBe(0);
  });
});

describe("NotificationService — click handler", () => {
  it("OS notification click sends IPC payload + restores/focuses window", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory);
    svc.fire({
      kind: "ask-user",
      title: "질문",
      body: "anything?",
      contextRef: { questionId: "q-42" },
    });
    expect(factoryStub.calls[0].clickHandler).toBeDefined();
    // Simulate the user clicking the OS toast.
    factoryStub.calls[0].clickHandler!();
    expect(win.restore).toHaveBeenCalled();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_CLICKED,
      expect.objectContaining({
        kind: "ask-user",
        contextRef: { questionId: "q-42" },
      }),
    );
  });

  it("Windows activation callback restores/focuses the window without a stale renderer payload", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const factoryStub = makeNotificationFactoryStub();
    const activationStub = makeActivationRegistrationStub();
    createService(win, factoryStub.factory, { notificationActivationRegistration: activationStub.register });

    expect(activationStub.register).toHaveBeenCalledTimes(1);
    activationStub.getHandler()?.({ arguments: "", type: "click" });

    expect(win.restore).toHaveBeenCalled();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});

describe("NotificationService — per-kind rate limit (M4)", () => {
  it("parses only completions admitted by readiness and cooldown", async () => {
    let ready = false;
    const { factory, calls } = makeNotificationFactoryStub();
    const service = createService(null, factory, { isReady: () => ready });
    const parse = vi.spyOn(markdown, "stripMarkdown");
    onTestFinished(() => parse.mockRestore());
    const cue = { kind: "turn-end" as const, title: "Done", body: `**answer**\n${"😀".repeat(90)}` };
    expect(await deliverNotice(service, cue)).toEqual({ accepted: false });
    expect(parse).not.toHaveBeenCalled();
    ready = true;
    expect(await deliverNotice(service, cue)).toEqual({ accepted: true });
    expect(calls[0]?.body).toBe(`answer ${"😀".repeat(73)}…`);
    expect(await deliverNotice(service, cue)).toEqual({ accepted: false });
    expect(parse).toHaveBeenCalledExactlyOnceWith(cue.body);
  });

  it("turn-end: 3 rapid fires within cooldown → only 1 fires; suppressions audited", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, {  });
    // Fire 3 within 1s — cooldown is 30s for turn-end, so only the first fires. Cooldown now uses performance.now() (monotonic) — stub it to control timing.
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "turn-end", title: "응답", body: "a" });
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 200);
    svc.fire({ kind: "turn-end", title: "응답", body: "b" });
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 800);
    svc.fire({ kind: "turn-end", title: "응답", body: "c" });
    expect(factoryStub.calls.length).toBe(1);
    // Audit: 1 fired + 2 suppressed.
    const logs = notificationLogs.events.map((entry) => JSON.stringify(entry));
    expect(logs.filter((l) => l.includes('"event":"notification_created"')).length).toBe(1);
    expect(logs.filter((l) => l.includes('"event":"notification_suppressed"')).length).toBe(2);
    expect(logs.filter((l) => l.includes('"reasonCode":"cooldown"')).length).toBe(2);
    vi.restoreAllMocks();
  });

  it("turn-end: 4th fire after cooldown elapses succeeds", () => {
    const win = makeMockWindow({ focused: false, minimized: false });

    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, {  });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "turn-end", title: "응답", body: "a" });
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 1_000);
    svc.fire({ kind: "turn-end", title: "응답", body: "b" }); // suppressed
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 31_000);
    svc.fire({ kind: "turn-end", title: "응답", body: "c" }); // succeeds
    expect(factoryStub.calls.length).toBe(2);
    vi.restoreAllMocks();
  });

  it("routine cooldown is 0 — back-to-back fires both succeed", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory);
    svc.fire({ kind: "routine", title: "wakeup", body: "a" });
    svc.fire({ kind: "routine", title: "wakeup", body: "b" });
    expect(factoryStub.calls.length).toBe(2);
  });

  it("approval: 2s cooldown coalesces micro-bursts", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory);
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "approval", title: "승인", body: "a" });
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 500);
    svc.fire({ kind: "approval", title: "승인", body: "b" }); // suppressed
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 2_500);
    svc.fire({ kind: "approval", title: "승인", body: "c" }); // succeeds
    expect(factoryStub.calls.length).toBe(2);
    vi.restoreAllMocks();
  });

  it("L2: exactly cooldownMs elapsed allows fire (< not <=)", () => {
    // Boundary semantics: elapsedMs === cooldownMs must be allowed through. This test locks the `<` comparison so it can't accidentally become `<=`.
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    const cooldownMs = __test.COOLDOWN_MS_BY_KIND["turn-end"]; // 30_000
    const perfBase = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "turn-end", title: "a", body: "a" }); // fires
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + cooldownMs); // exactly at boundary
    svc.fire({ kind: "turn-end", title: "b", body: "b" }); // must fire (elapsedMs === cooldownMs is not suppressed)
    expect(factoryStub.calls.length).toBe(2);
    vi.restoreAllMocks();
  });

  it("M1: wall-clock backward jump (clock skew) does not suppress subsequent fires", () => {
    // Simulate an NTP step where Date.now() jumps backwards. Since cooldown now uses performance.now() (monotonic), the backward wall-clock jump has no
    // effect on the gate — fires proceed normally.
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory);
    const perfBase = performance.now();
    // First fire at perfBase, then advance monotonic clock past cooldown.
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "turn-end", title: "a", body: "a" }); // fires
    // Simulate wall clock going backward (Date.now() drops by 1 hour). Monotonic clock still advances past cooldown.
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 31_000);
    const wallNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => wallNow - 3_600_000); // 1h backward
    svc.fire({ kind: "turn-end", title: "b", body: "b" }); // must fire despite wall clock going backward
    expect(factoryStub.calls.length).toBe(2);
    vi.restoreAllMocks();
  });
});

describe("NotificationService — title sanitization (M1)", () => {
  it("strips control chars from title before send", () => {
    const win = makeMockWindow({ focused: true });

    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    svc.fire({
      kind: "routine",
      title: "wake\nup\r\x1b[1m완료",
      body: "ok",
    });
    // Toast IPC payload — title is sanitized.
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.objectContaining({ title: "wakeup[1m완료" }),
    );
  });
});

describe("NotificationService — multi-window focus gate (#842)", () => {
  it("main blurred + aux window focused → focus gate ACTIVE (in-app toast, no OS pop)", () => {
    // The pre-fix gate only consulted `win.isFocused()` on mainWindow. With an auth/link/preview auxiliary window holding focus, the gate now correctly
    // classifies as in-app via the `isAnyWindowFocused` probe.
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, {
      isAnyWindowFocused: () => true, // an aux window holds focus
    });
    svc.fire({ kind: "system", title: "응답", body: "ok" });
    expect(factoryStub.calls.length).toBe(0);
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.objectContaining({ kind: "system" }),
    );
  });

  it("main blurred + no Ave window focused → focus gate INACTIVE (OS path)", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    svc.fire({ kind: "turn-end", title: "응답", body: "ok" });
    expect(factoryStub.calls.length).toBe(1);
  });

  it("default isAnyWindowFocused returns false when Electron is unavailable (test env)", () => {
    // Without injecting `isAnyWindowFocused`, the default tries to `require("electron")`. In a vitest environment without a real Electron context, the
    // BrowserWindow call would throw — the wrapper returns false so notifications still fire via the OS path (degraded gracefully).
    const win = makeMockWindow({ focused: false });
    const factoryStub = makeNotificationFactoryStub();
    // isAnyWindowFocused omitted → default path exercised
    const svc = createService(win, factoryStub.factory);
    expect(() => svc.fire({ kind: "ask-user", title: "x", body: "y" })).not.toThrow();
  });
});

describe("NotificationService — bypassFocusGate (#843)", () => {
  it("bypassFocusGate=true + focused window → OS path fires (critical notification)", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    svc.fire({
      kind: "plugin",
      title: "meeting.starting-soon",
      body: "회의가 5분 후 시작됩니다",
      bypassFocusGate: true,
    });
    // OS path used despite focused window
    expect(factoryStub.calls.length).toBe(1);
    expect(win.webContents.send).toHaveBeenCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.anything(),
    );
    // Audit reflects gate=os (parsed JSON property, not substring).
    const log = notificationLogs.events[0];
    const parsed = log;
    expect(parsed.gate).toBe("os");
  });

  it("bypassFocusGate=false (default) + focused window → in-app toast (gate honored)", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    svc.fire({ kind: "plugin", title: "noise", body: "chatter" });
    expect(factoryStub.calls.length).toBe(0);
    expect(win.webContents.send).toHaveBeenCalled();
  });
});

describe("NotificationService — plugin kind cooldown (#841)", () => {
  it("plugin: 5s cooldown coalesces back-to-back fires", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "plugin", title: "a", body: "1" });
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 1_000);
    svc.fire({ kind: "plugin", title: "b", body: "2" }); // suppressed
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 5_500);
    svc.fire({ kind: "plugin", title: "c", body: "3" }); // succeeds
    expect(factoryStub.calls.length).toBe(2);
    const logs = notificationLogs.events.map((entry) => JSON.stringify(entry));
    expect(logs.filter((l) => l.includes('"event":"notification_suppressed"')).length).toBe(1);
    vi.restoreAllMocks();
  });
});

describe("NotificationService — alert kind", () => {
  it("is a valid kind with the plugin's 5s cooldown, counted apart from plugin fires", () => {
    expect(NOTIFICATION_KINDS.has("alert")).toBe(true);
    expect(__test.COOLDOWN_MS_BY_KIND.alert).toBe(5_000);
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    svc.fire({ kind: "alert", title: "Mail needing a reply", body: "A mail that needs your reply arrived." });
    svc.fire({ kind: "plugin", title: "legacy", body: "1" }); // its own slot
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 1_000);
    svc.fire({ kind: "alert", title: "b", body: "2" }); // suppressed
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 5_500);
    svc.fire({ kind: "alert", title: "c", body: "3" }); // succeeds
    expect(factoryStub.calls.length).toBe(3);
    vi.restoreAllMocks();
  });

  function alertService(win: ReturnType<typeof makeMockWindow> | null, focused: boolean | (() => boolean)) {
    return createService(win, makeNotificationFactoryStub().factory, {
      isAnyWindowFocused: typeof focused === "function" ? focused : () => focused,
    });
  }

  it("says ahead of a fire whether it would be an in-app toast", () => {
    expect(alertService(makeMockWindow(), true).isFocusGateActive()).toBe(true);
    expect(alertService(makeMockWindow(), false).isFocusGateActive()).toBe(false);
    // A minimized or missing main window cannot show a toast.
    expect(alertService(makeMockWindow({ minimized: true }), true).isFocusGateActive()).toBe(false);
    expect(alertService(null, true).isFocusGateActive()).toBe(false);
    expect(alertService(makeMockWindow(), () => { throw new Error("probe failed"); }).isFocusGateActive()).toBe(false);
  });

  it("marks a sticky toast, and only when asked", () => {
    const win = makeMockWindow();
    const svc = alertService(win, true);
    svc.fire({ kind: "alert", title: "Meeting", body: "now", sticky: true });
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      IPC_NOTIFICATION_TOAST,
      expect.objectContaining({ kind: "alert", sticky: true }),
    );
    const plain = makeMockWindow();
    alertService(plain, true).fire({ kind: "alert", title: "Mail", body: "new" });
    expect(plain.webContents.send.mock.calls[0]![1]).not.toHaveProperty("sticky");
  });
});

// bypassFocusGate must escape both focus gating and per-kind cooldown so routine traffic cannot suppress a critical alert.
describe("NotificationService — bypassFocusGate × cooldown intersection (#843 regression)", () => {
  it("bypass=true fires even when a prior plugin emit is within cooldown window", () => {
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    // Routine plugin emit consumes the cooldown slot.
    svc.fire({ kind: "plugin", title: "routine", body: "1" });
    // 2s later — well within the 5s plugin cooldown.
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 2_000);
    // Critical alert with bypass — pre-fix this would be cooldown-suppressed.
    svc.fire({
      kind: "plugin",
      title: "meeting.starting-soon",
      body: "회의 5분 전",
      bypassFocusGate: true,
    });
    // Both fires reach the OS path.
    expect(factoryStub.calls.length).toBe(2);
    // No suppressed audit entries.
    const logs = notificationLogs.events.map((entry) => JSON.stringify(entry));
    expect(
      logs.filter((l) => l.includes('"event":"notification_suppressed"')).length,
    ).toBe(0);
    vi.restoreAllMocks();
  });

  it("non-bypass fire after a bypass fire still respects cooldown (slot consumed)", () => {
    // bypass=true fires CONSUME the cooldown slot — the next non-bypass fire within cooldownMs is suppressed as normal. This guards against the alternate
    // bug: bypass treated as "didn't happen at all", which would let a turn-loop spam non-bypass fires without cooldown.
    const win = makeMockWindow({ focused: false, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    const perfBase = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => perfBase);
    // Bypass fire consumes the slot.
    svc.fire({
      kind: "plugin",
      title: "incident.page",
      body: "critical",
      bypassFocusGate: true,
    });
    // 1s later — still within the 5s plugin cooldown.
    vi.spyOn(performance, "now").mockImplementation(() => perfBase + 1_000);
    // Non-bypass plugin fire — must be suppressed.
    svc.fire({ kind: "plugin", title: "routine", body: "1" });
    expect(factoryStub.calls.length).toBe(1);
    const logs = notificationLogs.events.map((entry) => JSON.stringify(entry));
    expect(
      logs.filter((l) => l.includes('"reasonCode":"cooldown"')).length,
    ).toBe(1);
    vi.restoreAllMocks();
  });

  it("bypass=true also sets urgent (silent+bypassed paradox guard)", () => {
    // code-reviewer iter 1 HIGH: bypassFocusGate without urgent produces a silent OS notification for an alert flagged as critical. urgent must auto-promote
    // when bypass is set (unless caller explicitly opts out).
    const win = makeMockWindow({ focused: true, minimized: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    svc.fire({
      kind: "plugin",
      title: "meeting.starting-soon",
      body: "회의 5분 전",
      bypassFocusGate: true,
    });
    expect(factoryStub.calls.length).toBe(1);
    expect(factoryStub.calls[0].silent).toBe(false);
    expect(factoryStub.calls[0].urgency).toBe("critical");
  });
});

// fire() must contain every dependency, window-race, or delivery failure so notifications cannot interrupt the calling lifecycle.
describe("NotificationService — never-throw contract (#2103)", () => {
  it("fire() does not throw when getMainWindow throws", () => {
    const factoryStub = makeNotificationFactoryStub();
    const svc = new NotificationService({
      getMainWindow: () => {
        throw new Error("window registry torn down");
      },
      notificationFactory: factoryStub.factory,
      isReady: () => true,
      isTestEnv: () => false,
      isAnyWindowFocused: () => false,
    });
    expect(() => svc.fire({ kind: "system", title: "x", body: "y" })).not.toThrow();
  });

  it("fire() does not throw when isAnyWindowFocused throws", () => {
    const win = makeMockWindow({ focused: false });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, {
      isAnyWindowFocused: () => {
        throw new Error("focus probe failed");
      },
    });
    expect(() => svc.fire({ kind: "turn-end", title: "x", body: "y" })).not.toThrow();
  });

  it("fire() does not throw when the window handle races destruction (isMinimized throws)", () => {
    // Electron throws "Object has been destroyed" when a method runs on a window destroyed between the isDestroyed() check and the next call.
    const win = makeMockWindow({ focused: true });
    (win.isMinimized as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("Object has been destroyed");
    });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    expect(() => svc.fire({ kind: "system", title: "x", body: "y" })).not.toThrow();
  });

  it("fire() does not throw when the OS notification factory throws", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const svc = createService(win, () => {
        throw new Error("no notification backend");
      }, { isAnyWindowFocused: () => false });
    expect(() => svc.fire({ kind: "approval", title: "x", body: "y" })).not.toThrow();
  });

  it("fire() falls back to the OS path when the toast send throws, and stays silent if that fails too", () => {
    const win = makeMockWindow({ focused: true, minimized: false });
    win.webContents.send.mockImplementation(() => {
      throw new Error("webContents destroyed mid-fire");
    });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    // Toast path fails → OS fallback fires.
    expect(() => svc.fire({ kind: "system", title: "x", body: "y" })).not.toThrow();
    expect(factoryStub.calls.length).toBe(1);

    // Same scenario with the fallback factory ALSO failing — still no throw.
    const svc2 = createService(win, () => {
        throw new Error("no notification backend");
      }, { isAnyWindowFocused: () => true });
    expect(() => svc2.fire({ kind: "system", title: "x", body: "y" })).not.toThrow();
  });

  it("fire() still delivers when the log sink throws", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    onTestFinished(() => log.mockRestore());
    const win = makeMockWindow({ focused: false });
    const factoryStub = makeNotificationFactoryStub();

    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => false });
    expect(() => svc.fire({ kind: "routine", title: "x", body: "y" })).not.toThrow();
    expect(factoryStub.calls.length).toBe(1);
  });

  it("OS notification click handler does not throw when getMainWindow throws", () => {
    let windowGone = false;
    const win = makeMockWindow({ focused: false, minimized: true });
    const factoryStub = makeNotificationFactoryStub();
    const svc = new NotificationService({
      getMainWindow: () => {
        if (windowGone) throw new Error("window registry torn down");
        return win as unknown as Electron.BrowserWindow;
      },
      notificationFactory: factoryStub.factory,
      isReady: () => true,
      isTestEnv: () => false,
      isAnyWindowFocused: () => false,
    });
    svc.fire({ kind: "ask-user", title: "q", body: "b", contextRef: { questionId: "q-1" } });
    expect(factoryStub.calls[0].clickHandler).toBeDefined();
    windowGone = true;
    expect(() => factoryStub.calls[0].clickHandler!()).not.toThrow();
  });
});

describe("the OS notification master", () => {
  it.each([...NOTIFICATION_KINDS])("stops the %s OS notification, urgent and focus bypass included, and keeps the record", (kind) => {
    const win = makeMockWindow({ focused: false });
    const factory = makeNotificationFactoryStub();
    let enabled = false;
    const service = createService(win, factory.factory, { isOsNotificationsEnabled: () => enabled });
    const cue = { kind, title: "Title", body: "Body", urgent: true, bypassFocusGate: true };
    const recorded = kind !== "approval" && kind !== "ask-user";
    expect(service.deliver(cue).accepted).toBe(recorded);
    expect(factory.calls).toHaveLength(0);
    expect(win.webContents.send).toHaveBeenCalledTimes(recorded ? 1 : 0);
    enabled = true;
    service.fire(cue);
    expect(factory.calls).toHaveLength(1);
  });
});

describe("turn failure notification", () => {
  it("fires in the background, also right after a success, and only records it in front", () => {
    let now = 100_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const factory = makeNotificationFactoryStub();
    let focused = false;
    const win = makeMockWindow();
    const service = createService(win, factory.factory, { isAnyWindowFocused: () => focused });
    service.fire({ kind: "turn-end", title: "Done", body: "ok" });
    service.fire({ kind: "turn-failed", title: "Failed", body: "Open", contextRef: { sessionId: "s1" } });
    now += 30_000;
    service.fire({ kind: "turn-failed", title: "Failed", body: "Open", contextRef: { sessionId: "s2" } });
    expect(factory.calls.map(({ title }) => title)).toEqual(["Done", "Failed", "Failed"]);
    factory.calls[1]?.clickHandler?.();
    expect(win.webContents.send).toHaveBeenCalledWith(IPC_NOTIFICATION_CLICKED, { kind: "turn-failed", contextRef: { sessionId: "s1" } });
    focused = true;
    service.fire({ kind: "turn-failed", title: "Failed", body: "Open" });
    expect(factory.calls).toHaveLength(3);
  });
});

describe("turn completion notification", () => {
  it("reads the master live and suppresses without consuming cooldown even for a focus bypass", () => {
    const factory = makeNotificationFactoryStub();
    let enabled = false;
    const service = new NotificationService({
      getMainWindow: () => null,
      notificationFactory: factory.factory,
      isReady: () => true,
      isTestEnv: () => false,
      isOsNotificationsEnabled: () => enabled,
    });
    service.fire({ kind: "turn-end", title: "Done", body: "Complete", bypassFocusGate: true });
    expect(factory.calls).toHaveLength(0);
    expect(notificationLogs.events[0]).toMatchObject({
      event: "notification_suppressed", reasonCode: "os-notifications-disabled",
    });
    enabled = true;
    service.fire({ kind: "turn-end", title: "Done", body: "Complete" });
    expect(factory.calls).toHaveLength(1);
    expect(factory.calls[0].show).toHaveBeenCalledOnce();
    enabled = false;
    service.fire({ kind: "turn-end", title: "Done", body: "Complete", bypassFocusGate: true });
    expect(factory.calls).toHaveLength(1);
  });

  it("records completions while OS notifications are disabled without consuming the next OS cooldown", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const factory = makeNotificationFactoryStub();
    let enabled = false;
    const service = createService(win, factory.factory, { isOsNotificationsEnabled: () => enabled });
    const clock = vi.spyOn(performance, "now").mockReturnValue(100_000);
    try {
      const surface = testSurface(win.webContents);
      expect(service.deliver({ kind: "turn-end", title: "Done", body: "First" }))
        .toEqual({ accepted: true, toast: surface });
      expect(factory.calls).toHaveLength(0);
      expect(win.webContents.send).toHaveBeenCalledTimes(1);
      enabled = true;
      clock.mockReturnValue(100_001);
      service.fire({ kind: "turn-end", title: "Done", body: "Second" });
      expect(factory.calls).toHaveLength(1);
      expect(win.webContents.send).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(100_002);
      service.fire({ kind: "turn-end", title: "Done", body: "Duplicate" });
      expect(factory.calls).toHaveLength(1);
      expect(win.webContents.send).toHaveBeenCalledTimes(2);
      const logs = notificationLogs.events;
      expect(logs.map((entry) => [entry.event, entry.gate ?? entry.reasonCode])).toEqual([
        ["notification_suppressed", "os-notifications-disabled"],
        ["notification_created", "in-app"],
        ["notification_created", "os"],
        ["notification_suppressed", "cooldown"],
      ]);
    } finally { clock.mockRestore(); }
  });

  // The renderer's turn-finished accessibility signal owns the completion sound; an audible banner too would sound twice.
  it("is always a silent normal-priority notification and shares the cooldown", () => {
    const factory = makeNotificationFactoryStub();
    const service = new NotificationService({
      getMainWindow: () => null,
      notificationFactory: factory.factory,
      isReady: () => true,
      isTestEnv: () => false,
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(100_000);
    try {
      service.fire({ kind: "turn-end", title: "Done", body: "Complete" });
      service.fire({ kind: "turn-end", title: "Done", body: "Duplicate" });
      expect(factory.calls).toHaveLength(1);
      expect(factory.calls[0]).toMatchObject({ silent: true, urgency: "normal" });
      clock.mockReturnValue(100_000 + __test.COOLDOWN_MS_BY_KIND["turn-end"] + 1);
      service.fire({ kind: "turn-end", title: "Done", body: "Next", urgent: true, bypassFocusGate: true });
      expect(factory.calls).toHaveLength(2);
      expect(factory.calls[1]).toMatchObject({ silent: true, urgency: "critical" });
    } finally { clock.mockRestore(); }
  });
});

describe("NotificationService — fire() names the history record's window", () => {
  const notice = { kind: "system", title: "x", body: "y" } as const;

  it("returns the window an in-app toast went to", () => {
    const win = makeMockWindow({ focused: true });
    const svc = createService(win, makeNotificationFactoryStub().factory, { isAnyWindowFocused: () => true });
    const surface = testSurface(win.webContents);
    expect(svc.fire(notice)).toBe(surface);
  });

  it("returns the record's window when an OS notification also fires", () => {
    const win = makeMockWindow({ focused: false, minimized: true });
    const factory = makeNotificationFactoryStub();
    const svc = createService(win, factory.factory);
    const surface = testSurface(win.webContents);
    expect(svc.fire(notice)).toBe(surface);
    expect(factory.calls).toHaveLength(1);
    expect(win.webContents.send).toHaveBeenCalledWith(IPC_NOTIFICATION_TOAST, expect.objectContaining(notice));
  });

  it.each([
    ["a test run", { focused: true }, { isTestEnv: () => true }],
    ["a host that is not ready", { focused: true }, { isReady: () => false }],
  ] as const)("returns null for %s", (_label, windowState, options) => {
    const win = makeMockWindow(windowState);
    const svc = createService(win, makeNotificationFactoryStub().factory, { isAnyWindowFocused: () => windowState.focused, ...options });
    expect(svc.fire(notice)).toBeNull();
  });

  it("returns null when the toast send throws and the cue falls back to the OS", () => {
    const win = makeMockWindow({ focused: true });
    win.webContents.send.mockImplementation(() => { throw new Error("webContents destroyed mid-fire"); });
    const factoryStub = makeNotificationFactoryStub();
    const svc = createService(win, factoryStub.factory, { isAnyWindowFocused: () => true });
    expect(svc.fire(notice)).toBeNull();
    expect(factoryStub.calls.length).toBe(1);
  });

  it("keeps the toast's window when the log sink fails after the toast", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    onTestFinished(() => log.mockRestore());
    const win = makeMockWindow({ focused: true });

    const svc = createService(win, makeNotificationFactoryStub().factory, { isAnyWindowFocused: () => true });
    const surface = testSurface(win.webContents);
    expect(svc.fire(notice)).toBe(surface);
    expect(win.webContents.send).toHaveBeenCalledWith(IPC_NOTIFICATION_TOAST, expect.anything());
  });
});


describe("notification history subscriber readiness", () => {
  function waitingService() {
    const win = makeMockWindow({ focused: true });
    const factory = makeNotificationFactoryStub();

    const service = new NotificationService({ getMainWindow: () => win as unknown as Electron.BrowserWindow,
      notificationFactory: factory.factory, isReady: () => true, isTestEnv: () => false, isAnyWindowFocused: () => true });
    return { win, factory, service, target: win.webContents as unknown as Electron.WebContents };
  }

  it("retains the newest fifty session records and restores stable identities without new delivery effects", () => {
    const { service, win, target, factory } = waitingService();
    for (let index = 0; index < 75; index++) service.fire({ kind: "system", title: "Boot", body: String(index) });
    service.fire({ kind: "approval", title: "Request", body: "Card" });
    service.fire({ kind: "ask-user", title: "Question", body: "Card" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    const audited = notificationLogs.events.length;
    expect(service.setHistorySubscriber(target, true)).toBe(true);
    expect(win.webContents.send.mock.calls.map(([, record]) => record.body)).toEqual(Array.from({ length: 50 }, (_, index) => String(index + 25)));
    service.setHistorySubscriber(target, true);
    expect(win.webContents.send).toHaveBeenCalledTimes(100);
    expect(win.webContents.send.mock.calls.slice(0, 50)).toEqual(win.webContents.send.mock.calls.slice(50));
    expect(notificationLogs.events).toHaveLength(audited);
    expect(factory.calls).toHaveLength(0);
    service.fire({ kind: "system", title: "Live", body: "Ready" });
    expect(win.webContents.send).toHaveBeenCalledTimes(101);
  });

  it("retries only unsent history after a failed flush without repeating OS delivery or cooldown", () => {
    const { service, win, target, factory } = waitingService();
    const clock = vi.spyOn(performance, "now").mockReturnValue(100_000);
    try {
      service.fire({ kind: "plugin", title: "Boot", body: "First", bypassFocusGate: true });
      service.fire({ kind: "system", title: "Boot", body: "Second", bypassFocusGate: true });
      expect(factory.calls).toHaveLength(2);
      win.webContents.send.mockImplementationOnce(() => { throw new Error("navigation race"); });
      service.setHistorySubscriber(target, true);
      expect(win.webContents.send).toHaveBeenCalledTimes(1);
      service.setHistorySubscriber(target, true);
      expect(win.webContents.send.mock.calls.slice(1).map(([, record]) => record.body)).toEqual(["First", "Second"]);
      expect(factory.calls).toHaveLength(2);
      service.fire({ kind: "plugin", title: "Boot", body: "Duplicate" });
      expect(win.webContents.send).toHaveBeenCalledTimes(3);
      expect(factory.calls).toHaveLength(2);
    } finally { clock.mockRestore(); }
  });

  it("resets readiness on cross-document main-frame navigation and rejects other windows", () => {
    const { service, win, target } = waitingService();
    service.setHistorySubscriber(target, true);
    const navigation = win.webContents.on.mock.calls.find(([event]) => event === "did-start-navigation")?.[1];
    if (typeof navigation !== "function") throw new Error("Missing navigation listener");
    navigation({}, "file:///app/index.html", false, false);
    service.fire({ kind: "system", title: "Subframe", body: "Live" });
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    navigation({}, "file:///app/index.html", true, true);
    service.fire({ kind: "system", title: "Same document", body: "Live" });
    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    navigation({}, "file:///app/index.html", false, true);
    service.fire({ kind: "system", title: "Navigation", body: "Buffered" });
    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    const other = makeMockWindow().webContents as unknown as Electron.WebContents;
    expect(service.setHistorySubscriber(other, true)).toBe(false);
    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    service.setHistorySubscriber(target, true);
    expect(win.webContents.send).toHaveBeenCalledTimes(5);
    service.setHistorySubscriber(target, false);
    service.fire({ kind: "system", title: "Unsubscribed", body: "Buffered" });
    expect(win.webContents.send).toHaveBeenCalledTimes(5);
    service.setHistorySubscriber(target, true);
    expect(win.webContents.send).toHaveBeenCalledTimes(9);
    const crashed = win.webContents.on.mock.calls.find(([event]) => event === "render-process-gone")?.[1];
    if (typeof crashed !== "function") throw new Error("Missing renderer crash listener");
    crashed();
    service.fire({ kind: "system", title: "Renderer gone", body: "Buffered" });
    expect(win.webContents.send).toHaveBeenCalledTimes(9);
    service.setHistorySubscriber(target, true);
    expect(win.webContents.send).toHaveBeenCalledTimes(14);
    const destroyed = win.webContents.once.mock.calls.find(([event]) => event === "destroyed")?.[1];
    if (typeof destroyed !== "function") throw new Error("Missing destruction listener");
    destroyed();
    service.fire({ kind: "system", title: "Recreated", body: "Buffered" });
    expect(win.webContents.send).toHaveBeenCalledTimes(14);
  });
});
