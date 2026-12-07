import type { BaseWindow, WebContents } from "electron";
import { getIsPackaged, isConfigured, isE2eTestRuntime, isPackagedElectronProcess, readDevelopmentEnvVar } from "../boot/dev-flags.js";

// Before boot seeds the cache, the default cache value reads as packaged; the window policy runs that early, so every read here uses one fact.
function runtimeIsPackaged(): boolean {
  return isConfigured() ? getIsPackaged() : isPackagedElectronProcess();
}

/**
 * Windows that never take the foreground: background E2E runs, and source-run probe launches that set AVE_BACKGROUND_WINDOWS=1. The flag changes
 * window presentation only; E2E test surfaces still require isE2eTestRuntime(). Packaged builds ignore it, and their boot scrubs and audits it.
 */
export function isBackgroundWindowRuntime(): boolean {
  const packaged = runtimeIsPackaged();
  if (packaged) return false;
  if (isE2eTestRuntime() && process.env.AVE_NATIVE_FIXTURE_MODE !== "foreground") return true;
  return readDevelopmentEnvVar("AVE_BACKGROUND_WINDOWS", process.env, packaged) === "1";
}

/** A probe launcher that misspells the flag would otherwise bring its app to the foreground over the owner's work, so a source run refuses it. */
export function assertBackgroundWindowRequest(env: NodeJS.ProcessEnv = process.env): void {
  const value = readDevelopmentEnvVar("AVE_BACKGROUND_WINDOWS", env, runtimeIsPackaged());
  if (value === undefined) return;
  if (value !== "1") throw new Error(`AVE_BACKGROUND_WINDOWS must be "1" or unset, got ${JSON.stringify(value)}`);
  if (env.AVE_NATIVE_FIXTURE_MODE === "foreground") {
    throw new Error("AVE_BACKGROUND_WINDOWS=1 contradicts AVE_NATIVE_FIXTURE_MODE=foreground; set only one");
  }
}

export function showWindowForRuntime(window: BaseWindow): void {
  if (isBackgroundWindowRuntime()) window.showInactive();
  else window.show();
}

interface FocusEmulationState {
  generation: number;
  confirmed: boolean;
  disconnected: boolean;
  destroyed: boolean;
  waiters: Set<(focused: boolean) => void>;
}
const focusEmulationStates = new WeakMap<WebContents, FocusEmulationState>();

function focusEmulationState(contents: WebContents): FocusEmulationState {
  const existing = focusEmulationStates.get(contents);
  if (existing) return existing;
  const state: FocusEmulationState = { generation: 0, confirmed: false, disconnected: false, destroyed: contents.isDestroyed(), waiters: new Set() };
  focusEmulationStates.set(contents, state);
  if (state.destroyed) return state;
  const invalidate = (): void => {
    state.generation++;
    state.confirmed = false;
    state.disconnected = true;
    for (const waiter of state.waiters) waiter(false);
    state.waiters.clear();
  };
  const debuggerApi = contents.debugger;
  debuggerApi.on("detach", invalidate);
  contents.once("destroyed", () => {
    state.destroyed = true;
    invalidate();
    debuggerApi.removeListener("detach", invalidate);
  });
  return state;
}

/** Capture the debugger generation before sending focus emulation; only its acknowledgement can confirm focus. */
export function beginFocusEmulation(contents: WebContents): () => void {
  const state = focusEmulationState(contents);
  const generation = state.generation;
  state.disconnected = false;
  return () => {
    if (state.destroyed || contents.isDestroyed() || state.generation !== generation) return;
    state.confirmed = true;
    for (const waiter of state.waiters) waiter(true);
    state.waiters.clear();
  };
}

/**
 * Background test windows never take OS focus; the page counts as focused once focus emulation is in force. Resolves false
 * when the debugger detaches or the page is destroyed first.
 */
export function whenFocusEmulated(contents: WebContents): Promise<boolean> {
  if (contents.isDestroyed()) return Promise.resolve(false);
  const state = focusEmulationState(contents);
  if (state.destroyed || state.disconnected) return Promise.resolve(false);
  if (state.confirmed) return Promise.resolve(true);
  return new Promise((resolve) => { state.waiters.add(resolve); });
}
