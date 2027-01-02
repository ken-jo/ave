import { remoteConnectionFixture } from "../../../__tests__/support/remote-connection.js";
import { attachApprovalSurface } from "../../../main/approval-surfaces.js";
import { notePressFromAfar } from "../../../main/remote-press.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { updateApprovalSurface, type SurfaceRef } from "../../../permissions/approval-surface-registry.js";
import { watchPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { requiredFixture } from "../../../__tests__/support/required-fixture.js";
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '../../../shared/ipc-channels.js';
import { securitySettingsGestures } from '../../security-settings-gesture.js';
import { USER_GESTURE_LIFETIME_MS } from '../../../shared/chat-origin.js';
import { registerPermissionsHandlers } from '../permissions.js';
import { containsSecuritySettings, SECURITY_FEATURE_KEYS } from '../../../shared/security-settings.js';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) }, session: {} }));
vi.mock('../settings.js', () => ({ broadcastSettingsSnapshot: vi.fn(async () => {}), rendererSettingsSnapshot: vi.fn(async (_service: unknown, value: unknown) => value) }));

function setup(attach: (contents: object) => SurfaceRef = testSurface) {
  const frame = { url: 'file:///Applications/Ave.app/dist/index.html' };
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const window = { webContents: contents, isDestroyed: () => false };
  const previous = { features: { osToolSandbox: true }, system: { localApiServer: false } };
  const settingsService = { getAll: () => previous, patch: vi.fn(async (patch) => patch) };
  const events = vi.fn();
  watchPermissionEvents(events);
  registerPermissionsHandlers({ conversationLoop: {}, settingsService, getMainWindow: () => window, getAppWindows: () => [window] } as never);
  const surface = attach(contents);
  securitySettingsGestures.observe(contents as never);
  const event = { sender: contents, senderFrame: frame };
  const call = (patch: unknown, intent = { inputOrigin: 'user-keyboard', userActivation: true }, senderEvent = event) =>
    requiredFixture(handlers.get(PERMISSIONS.updateSecuritySettings))(senderEvent, { patch, intent });
  return { contents, surface, event, settingsService, events, call };
}

beforeEach(() => handlers.clear());
afterEach(() => vi.restoreAllMocks());
describe('security settings user consent boundary', () => {
  it('refuses a forged renderer intent without a native main input', async () => {
    const f = setup();
    expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ ok: false, error: 'user-keyboard-required' });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
    expect(f.events).toHaveBeenCalledWith(expect.objectContaining({ event: 'security_settings_refused' }));
  });
  it("refuses an offline registration and spends the rejected click even after recovery", async () => {
    const f = setup();
    const patch = { features: { osToolSandbox: false } };
    f.contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    updateApprovalSurface({ kind: "surface/process", surface: f.surface, state: "offline" });
    expect(await f.call(patch)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    updateApprovalSurface({ kind: "surface/process", surface: f.surface, state: "running" });
    expect(await f.call(patch)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
    f.contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await f.call(patch);
    expect(f.settingsService.patch).toHaveBeenCalledExactlyOnceWith(patch);
  });
  it('consumes the native gesture once and logs the committed change', async () => {
    const f = setup();
    f.contents.emit('before-mouse-event', {}, { type: 'mouseUp' });
    await f.call({ features: { osToolSandbox: false } });
    expect(f.settingsService.patch).toHaveBeenCalledExactlyOnceWith({ features: { osToolSandbox: false } });
    expect(f.events).toHaveBeenLastCalledWith({
      event: "security_settings_changed", phase: "committed", osToolSandbox: false,
    });
    expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ ok: false });
  });
  it("takes a press that a paired computer vouched for, once and for this call only", async () => {
    const f = setup();
    const patch = { features: { osToolSandbox: false } };
    notePressFromAfar(f.contents as never, PERMISSIONS.setConversationShellRoute);
    expect(await f.call(patch)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    notePressFromAfar(f.contents as never, PERMISSIONS.updateSecuritySettings);
    await f.call(patch);
    expect(await f.call(patch)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(f.settingsService.patch).toHaveBeenCalledExactlyOnceWith(patch);
  });
  it("names in the log that a change came from another own computer", async () => {
    const f = setup((contents) => attachApprovalSurface(contents as never, 900, { connection: remoteConnectionFixture().authority }).surface);
    notePressFromAfar(f.contents as never, PERMISSIONS.updateSecuritySettings);
    await f.call({ features: { osToolSandbox: false } });
    expect(f.events).toHaveBeenLastCalledWith({ event: "security_settings_changed", phase: "committed", osToolSandbox: false, from: "own-computer" });
  });
  it("requires a native gesture and audits the enclosing repository setting", async () => {
    const f = setup();
    const patch = { features: { includeEnclosingRepository: false } };
    expect(containsSecuritySettings(patch)).toBe(true);
    expect(await f.call(patch)).toMatchObject({ ok: false, error: "user-keyboard-required" });
    f.contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await f.call(patch);
    expect(f.settingsService.patch).toHaveBeenCalledExactlyOnceWith(patch);
    expect(f.events).toHaveBeenLastCalledWith({
      event: "security_settings_changed", phase: "committed", includeEnclosingRepository: false,
    });
  });
  it.each(['blur', 'did-start-navigation', 'destroyed'])('invalidates pending native input after %s', async (name) => {
    const f = setup(); f.contents.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat: false }); f.contents.emit(name);
    expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ ok: false });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
  });
  it('refuses a native input older than the gesture lifetime even with an asserted active intent', async () => {
    vi.useFakeTimers();
    try {
      const f = setup(); f.contents.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat: false });
      vi.advanceTimersByTime(USER_GESTURE_LIFETIME_MS + 1);
      expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ ok: false, error: 'user-keyboard-required' });
      expect(f.settingsService.patch).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('refuses native input observed on another web contents', async () => {
    const f = setup();
    const other = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    securitySettingsGestures.observe(other as never);
    other.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat: false });
    expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ ok: false, error: 'user-keyboard-required' });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
  });
  it('spends one native input on one operation, so a second operation from the same input is refused', async () => {
    const f = setup(); f.contents.emit('before-mouse-event', {}, { type: 'mouseUp' });
    expect(await f.call({ features: { osToolSandbox: false } })).not.toMatchObject({ ok: false });
    expect(await f.call({ system: { localApiServer: true } })).toMatchObject({ ok: false, error: 'user-keyboard-required' });
    expect(f.settingsService.patch).toHaveBeenCalledOnce();
  });
  it('requires preload activation and the registered main frame', async () => {
    const f = setup(); f.contents.emit('before-mouse-event', {}, { type: 'mouseUp' });
    expect(await f.call({ features: { osToolSandbox: false } }, { inputOrigin: 'user-keyboard', userActivation: false })).toMatchObject({ ok: false });
    expect(await f.call({ features: { osToolSandbox: false } }, undefined, { ...f.event, senderFrame: { ...f.event.senderFrame } })).toMatchObject({ error: 'unauthorized-frame' });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
  });
  it.each([{ features: { osToolSandbox: 'false' } }, { features: { unrelated: true } }, { pluginConfigs: {} }])('rejects invalid security patches %j', async (patch) => {
    const f = setup(); f.contents.emit('before-mouse-event', {}, { type: 'mouseUp' });
    expect(await f.call(patch)).toMatchObject({ error: 'invalid-security-settings' });
    expect(f.settingsService.patch).not.toHaveBeenCalled();
  });
  it("persists once when app logging fails", async () => {
    const f = setup();
    f.events.mockImplementation(() => { throw new Error("Log sink unavailable"); });
    f.contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    expect(await f.call({ features: { osToolSandbox: false } })).toMatchObject({ features: { osToolSandbox: false } });
    expect(f.settingsService.patch).toHaveBeenCalledExactlyOnceWith({ features: { osToolSandbox: false } });
    expect(f.events).toHaveBeenCalledTimes(2);
  });
  it("surfaces a real settings write failure without logging a commit", async () => {
    const f = setup();
    f.settingsService.patch.mockRejectedValueOnce(new Error("Settings storage unavailable"));
    f.contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    await expect(f.call({ features: { osToolSandbox: false } })).rejects.toThrow("Settings storage unavailable");
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ event: "security_settings_changed", phase: "requested", osToolSandbox: false });
  });
  it('classifies all protected flags for the generic settings refusal', () => {
    for (const key of SECURITY_FEATURE_KEYS) expect(containsSecuritySettings({ features: { [key]: false } })).toBe(true);
    expect(containsSecuritySettings({ system: { localApiServer: false } })).toBe(true);
    expect(containsSecuritySettings({ features: { idleMemoryConsolidation: true } })).toBe(false);
  });
});
