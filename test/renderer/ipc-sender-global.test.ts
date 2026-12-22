/** IPC sender validation regression test; fix/ipc-sender-full-audit Every channel classified as mutating or sensitive in the channel manifest has a sender guard present
 * in the IPC domain source files (src/ipc/domains/*). Public read-only channels are excluded. validateSender() itself is unit tested in src/ipc/__tests__/gated.test.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { OVERLAY_V1, PERMISSIONS, ROUTINES } from "../../src/shared/ipc-channels.js";
import { CHANNELS } from "../../src/contract/app-contract.js";

/** mutating: destructive or settings/permissions/plugins/files/network mutators. sensitive: triggers LLM calls, writes
 * memory/tasks, or reads sensitive local context. public read-only: pure non-sensitive read-only queries; guard not required. */
const CHANNEL_MANIFEST: Record<string, "mutating" | "sensitive" | "public-read"> = {
  "ave:settings:get": "public-read",
  "ave:settings:update": "mutating",
  "ave:settings:set-api-key": "mutating",
  "ave:settings:has-api-key": "public-read",
  "ave:settings:delete-api-key": "mutating",
  "ave:settings:set-web-api-key": "mutating",
  "ave:settings:has-web-api-key": "public-read",
  "ave:settings:delete-web-api-key": "mutating",
  "ave:chat:has-provider": "public-read",
  "ave:chat:list-custom-commands": "sensitive",
  "ave:chat:send": "sensitive",
  "ave:chat:new": "mutating",
  "ave:chat:sessions": "public-read",
  "ave:chat:get-history": "public-read",
  "ave:chat:edit-resend": "sensitive",
  "ave:chat:fork": "sensitive",
  "ave:chat:continue-last-user": "sensitive",
  "ave:chat:retry-effort": "sensitive",
  "ave:chat:export": "sensitive",
  "ave:memory:entries:delete": "mutating",
  "ave:memory:undo": "mutating",
  "ave:memory:entries:search": "sensitive",
  "ave:memory:index:get": "sensitive",
  "ave:memory:long-term:refresh": "sensitive",
  "ave:memory:sessions:list": "sensitive",
  "ave:memory:sessions:search": "sensitive",
  "ave:memory:agents-md:get": "sensitive",
  "ave:memory:agents-md:update": "mutating",
  "ave:memory:user-prefs:get": "sensitive",
  "ave:memory:user-prefs:update": "mutating",
  "ave:plugins:uninstall": "mutating",
  "ave:plugins:ui:list": "public-read",
  "ave:plugins:cards": "public-read",
  "ave:plugins:perf-stats": "public-read",
  "ave:plugins:call": "sensitive",
  "ave:mcp:servers": "public-read",
  "ave:mcp:kill": "mutating",
  // Permissions
  "ave:permission:get-mode": "public-read",
  "ave:permission:set-mode": "mutating",
  "ave:permission:list-rules": "public-read",
  [PERMISSIONS.listScopedRules]: "sensitive",
  "ave:permission:add-rule": "mutating",
  "ave:permission:remove-rule": "mutating",
  [PERMISSIONS.removeScopedRule]: "mutating",
  [PERMISSIONS.dirDispatch]: "mutating",
  [PERMISSIONS.reviewerDispatch]: "sensitive",
  [PERMISSIONS.judgeGet]: "sensitive",
  [PERMISSIONS.judgeSet]: "mutating",
  [PERMISSIONS.recentlyDeniedList]: "sensitive",
  [PERMISSIONS.recentlyDeniedRerun]: "mutating",
  [PERMISSIONS.hookTrustList]: "sensitive",
  "ave:approval:respond": "mutating",
  "ave:approval:pending": "sensitive",
  "ave:permissions:approval-sentence-select": "mutating",
  "ave:policy:get": "public-read",
  "ave:policy:set": "mutating",
  // Usage / observability
  "ave:usage:summary": "public-read",
  // Conversation UX extras
  "ave:starred:list": "public-read",
  "ave:starred:add": "sensitive",
  "ave:starred:remove": "sensitive",
  // Routines v2; invoke channels only (fired/running-started/running-finished are main→renderer push, no handle)
  "ave:routines:list": "public-read",
  "ave:routines:add": "mutating",
  "ave:routines:remove": "mutating",
  "ave:routines:trigger-now": "mutating",
  // Tour and plugin onboarding proposals
  [CHANNELS.tour.getState]: "sensitive",
  [CHANNELS.tour.claimAutoTip]: "mutating",
  [CHANNELS.tour.ackShown]: "mutating",
  [CHANNELS.tour.release]: "mutating",
  [CHANNELS.tour.setTipsEnabled]: "mutating",
  "ave:tour:mark-complete": "mutating",
  "ave:tour:dismiss": "mutating",
  "ave:tour:start": "mutating",
  "ave:onboarding:proposals:list-pending": "sensitive",
  "ave:onboarding:proposals:answer": "mutating",
};

/** Channels registered through a shared helper whose own `ipcMain.handle(channel, …)` carries the guard. */
const SHARED_REGISTRARS: Record<string, string> = {
  [CHANNELS.tour.markComplete]: "scenarioMutations",
  [CHANNELS.tour.dismiss]: "scenarioMutations",
  [CHANNELS.tour.setTipsEnabled]: "handleMutation",
};

describe("ipc-bridge.ts — mutating/sensitive channels have a sender guard", () => {
  // ipc-bridge.ts is now a thin re-export shim; all handler source lives in src/ipc/domains/*. Aggregate
  // the full source so the channel + guard checks remain valid against the actual implementation files.
  const domainDir = join(__dirname, "../../src/ipc/domains");
  const domainFiles = ["settings.ts", "chat.ts", "plugins.ts", "usage.ts", "permissions.ts", "permission-judge.ts", "window.ts", "routines.ts", "session-tasks.ts", "tour.ts"];
  // Inline IPC channel SoT constants (`shared/ipc-channels.ts`) into the aggregated source so handlers written as `ipcMain.handle(ROUTINES.list, ...)` are matched by the same
  // `ipcMain.handle("ave:routines:list"` pattern the test runs for the other channels. Without this, routine + Overlay V1 channels read as "not found in source" even though their handlers live in `routines.ts`.
  const constInlinePairs: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(ROUTINES)) {
    constInlinePairs.push([`ROUTINES.${key}`, `"${value}"`]);
  }
  for (const [key, value] of Object.entries(OVERLAY_V1)) {
    constInlinePairs.push([`OVERLAY_V1.${key}`, `"${value}"`]);
  }
  // Handlers swept onto the contract SOT read as `ipcMain.handle(CHANNELS.<group>.<key>, …)` (see C2/C11 literal sweep). Recursively inline every CHANNELS.* leaf → its
  // literal so those registrations are matched by the same `ipcMain.handle("ave:…"` scan. Robust to future sweeps: any new CHANNELS reference is picked up automatically.
  const walkChannels = (obj: unknown, path: string): void => {
    if (!obj || typeof obj !== "object") return;
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const nextPath = `${path}.${key}`;
      if (typeof value === "string") {
        constInlinePairs.push([nextPath, `"${value}"`]);
      } else {
        walkChannels(value, nextPath);
      }
    }
  };
  walkChannels(CHANNELS, "CHANNELS");
  // Substitute longer reference strings first so prefix collisions don't corrupt later
  // replacements (e.g. `ROUTINES.list` would otherwise partially rewrite `ROUTINES.listSessions`).
  constInlinePairs.sort((a, b) => b[0].length - a[0].length);
  // One source per file: a helper is only a guard where that file really defines it.
  const sources = domainFiles.map((f) => constInlinePairs.reduce(
    (text, [ref, literal]) => text.split(ref).join(literal), readFileSync(join(domainDir, f), "utf-8")));

  const gatedChannels = Object.entries(CHANNEL_MANIFEST)
    .filter(([, access]) => access === "mutating" || access === "sensitive")
    .map(([channel]) => channel);

  const publicReadChannels = Object.entries(CHANNEL_MANIFEST)
    .filter(([, access]) => access === "public-read")
    .map(([channel]) => channel);
  const channelConstantAliases: Record<string, string> = {
    "ave:routines:list": "ROUTINES.list",
    "ave:routines:add": "ROUTINES.add",
    "ave:routines:remove": "ROUTINES.remove",
    "ave:routines:trigger-now": "ROUTINES.triggerNow",
    "ave:permission:get-mode": "PERMISSIONS.getMode",
    "ave:permission:set-mode": "PERMISSIONS.setMode",
    "ave:permission:list-rules": "PERMISSIONS.listRules",
    [PERMISSIONS.listScopedRules]: "PERMISSIONS.listScopedRules",
    "ave:permission:add-rule": "PERMISSIONS.addRule",
    "ave:permission:remove-rule": "PERMISSIONS.removeRule",
    [PERMISSIONS.removeScopedRule]: "PERMISSIONS.removeScopedRule",
    "ave:approval:respond": "PERMISSIONS.approvalRespond",
    "ave:approval:pending": "PERMISSIONS.approvalPending",
    "ave:permissions:approval-sentence-select": "PERMISSIONS.approvalSentenceSelect",
    "ave:policy:get": "PERMISSIONS.policyGet",
    "ave:policy:set": "PERMISSIONS.policySet",
    [PERMISSIONS.dirDispatch]: "PERMISSIONS.dirDispatch",
    [PERMISSIONS.reviewerDispatch]: "PERMISSIONS.reviewerDispatch",
    [PERMISSIONS.judgeGet]: "PERMISSIONS.judgeGet",
    [PERMISSIONS.judgeSet]: "PERMISSIONS.judgeSet",
    [PERMISSIONS.recentlyDeniedList]: "PERMISSIONS.recentlyDeniedList",
    [PERMISSIONS.recentlyDeniedRerun]: "PERMISSIONS.recentlyDeniedRerun",
    [PERMISSIONS.hookTrustList]: "PERMISSIONS.hookTrustList",
  };
  const escapeRegex = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** The registrars of `createCoreChannels`. Each checks the sender itself; core-command.test.ts holds every one of them to it. */
  const CORE_REGISTRARS = "handleRead|handleChange|handleCommandLine";
  const REGISTRATION = new RegExp(`\\b(?:ipcMain\\.handle|${CORE_REGISTRARS})\\(`, "g");
  const handlePatternFor = (channel: string): RegExp => {
    const literal = `"${escapeRegex(channel)}"`;
    const alias = channelConstantAliases[channel];
    const target = alias ? `(?:${literal}|${escapeRegex(alias)})` : literal;
    return new RegExp(`\\b(ipcMain\\.handle|${CORE_REGISTRARS})\\(\\s*${target}\\s*,`);
  };
  /** Source from a registration to the next one of any shape (or 1000 chars), so no handler passes on its neighbour's check. */
  const registrationAt = (src: string, index: number): string => {
    const after = src.slice(index);
    REGISTRATION.lastIndex = 10; // skip self
    const next = REGISTRATION.exec(after);
    return after.slice(0, next ? next.index : 1000);
  };

  // admitHostRendererSender validates the sender and audits the refusal in one call.
  const SENDER_GUARD = /\b(?:validate(?:HostRenderer)?Sender|admitHostRendererSender|admitTourSender)\(/;
  /** A direct check, or `admitAppWindow` where this file defines it with one: it also asks for the main frame of an app window. */
  const checksSender = (src: string, snippet: string): boolean => {
    if (SENDER_GUARD.test(snippet)) return true;
    const definition = src.match(/const admitAppWindow = [\s\S]*?\n {2}\};/)?.[0];
    return /\badmitAppWindow\(/.test(snippet) && definition !== undefined && SENDER_GUARD.test(definition);
  };

  /** Whether this channel's registration checks its sender, or null if the source does not register it. */
  const isGuarded = (src: string, channel: string): boolean | null => {
    const registrar = SHARED_REGISTRARS[channel];
    if (registrar === "scenarioMutations") {
      const entries = src.match(/const scenarioMutations = \[([\s\S]*?)\] as const;/)?.[1];
      if (!entries?.includes(`["${channel}",`) || !src.includes("handleMutation(channel,")) return null;
      return isGuarded(src, CHANNELS.tour.setTipsEnabled);
    }
    if (registrar) {
      // A helper-registered channel must be passed to the helper, and the helper's own handle block is checked.
      if (!new RegExp(`\\b${registrar}\\(\\s*"${escapeRegex(channel)}"\\s*,`).test(src)) return null;
      const helperIdx = src.indexOf(`const ${registrar} =`);
      if (helperIdx < 0) return null;
      const handleIdx = src.slice(helperIdx).search(/ipcMain\.handle\(\s*channel\s*,/);
      return handleIdx < 0 ? null : checksSender(src, registrationAt(src, helperIdx + handleIdx));
    }
    const found = handlePatternFor(channel).exec(src);
    if (!found) return null;
    if (found[1] === "ipcMain.handle") return checksSender(src, registrationAt(src, found.index));
    // A core registrar is a check only when it is the one `createCoreChannels` returns.
    const definitions = src.match(new RegExp(`\\b(?:const|let|var|function) (?:\\{[^}]*\\b${found[1]}\\b[^}]*\\}|${found[1]}\\b).*`, "g")) ?? [];
    return definitions.length === 1 && definitions[0].includes("} = createCoreChannels(");
  };
  const guardOf = (channel: string): boolean | null => sources.map((src) => isGuarded(src, channel)).find((guarded) => guarded !== null) ?? null;

  it("rejects a handler without a sender guard even when the next handler has one", () => {
    const guarded = 'ipcMain.handle("ave:chat:new", (e) => { if (!admitHostRendererSender(e, "ave:chat:new")) return UNAUTHORIZED_FRAME; });';
    const bare = 'ipcMain.handle("ave:chat:send", async (e, text) => { return run(text); });';
    expect(isGuarded(`${bare}\n${guarded}`, "ave:chat:send")).toBe(false);
    expect(isGuarded(`${bare}\n${guarded}`, "ave:chat:new")).toBe(true);
    // The next registration has the other shape: its body must not count for this one either.
    expect(isGuarded(`${bare}\nhandleRead("ave:chat:new", () => admitHostRendererSender(e, "x"));`, "ave:chat:send")).toBe(false);
    expect(isGuarded('ipcMain.handle("ave:chat:fork", (e) => { if (!validateHostRendererSender(e)) return null; });', "ave:chat:fork")).toBe(true);
    expect(isGuarded(guarded, "ave:chat:fork")).toBeNull();
  });

  it.each(CORE_REGISTRARS.split("|"))("accepts %s only as the registrar createCoreChannels returns", (name) => {
    const registration = `${name}("ave:chat:send", (body) => run(body));`;
    expect(isGuarded(`const { command, ${name} } = createCoreChannels(commands);\n${registration}`, "ave:chat:send")).toBe(true);
    expect(isGuarded(registration, "ave:chat:send")).toBe(false);
    expect(isGuarded(`const ${name} = (channel, run) => ipcMain.handle(channel, (_e, body) => run(body));\n${registration}`, "ave:chat:send")).toBe(false);
    expect(isGuarded(`function ${name}(channel, run) { ipcMain.handle(channel, (_e, body) => run(body)); }\n${registration}`, "ave:chat:send")).toBe(false);
    expect(isGuarded(`const { ${name} } = otherChannels();\n${registration}`, "ave:chat:send")).toBe(false);
  });

  it("accepts admitAppWindow only where it checks the sender itself", () => {
    const handler = '  ipcMain.handle("ave:chat:send", (e) => admitAppWindow(e, "ave:chat:send") ? run() : null);';
    const define = (check: string) => `  const admitAppWindow = (event, channel) => {\n    return ${check} && isNativeApprovalFrame(event);\n  };\n`;
    expect(isGuarded(define("validateHostRendererSender(event)") + handler, "ave:chat:send")).toBe(true);
    expect(isGuarded(define("true") + handler, "ave:chat:send")).toBe(false);
    expect(isGuarded(handler, "ave:chat:send")).toBe(false);
  });

  for (const channel of gatedChannels) {
    it(`${channel} has sender guard`, () => {
      const guarded = guardOf(channel);
      expect(guarded, `channel "${channel}" not found in src/ipc/domains`).not.toBeNull();
      expect(guarded, `channel "${channel}" (${CHANNEL_MANIFEST[channel]}) is missing sender guard`).toBe(true);
    });
  }

  for (const channel of publicReadChannels) {
    it(`${channel} is classified read-only (public read-only)`, () => {
      expect(guardOf(channel), `channel "${channel}" not found in src/ipc/domains`).not.toBeNull();
    });
  }
});
