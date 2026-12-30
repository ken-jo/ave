import { EventEmitter } from 'node:events';
import { unusedProviderFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { deferred } from '../../__tests__/support/deferred.js';
import { collectPermissionEvents } from '../../__tests__/support/permission-events.js';
import { installNativeChatWindow, invokeNativeChatHandler, nativeChatFrameEvent } from '../../__tests__/support/native-chat-window.js';
import { setProcessPlatform } from '../../__tests__/support/process-platform.js';
import { CHANNELS } from '../../contract/app-contract.js';
import { MemoryMapHostError } from '../../main/memory-map/errors.js';
import { WindowsSessionRepository } from '../../memory/session-repository-win32.js';
import * as capability from '../../permissions/sandbox-capability.js';
import { registerChatHandlers } from '../domains/chat.js';
import { registerMemoryMapHandlers } from '../domains/memory-map.js';
import { registerTranscriptHandlers } from '../domains/transcript.js';
import { expectForeignFramesRefused } from '../domains/__tests__/test-helpers.js';
import { UNAUTHORIZED_FRAME } from '../gated.js';
import type { IpcDeps } from '../types.js';

const state = vi.hoisted(() => ({
  handles: new Map<string, (...args: unknown[]) => unknown>(),
  posixRuntime: vi.fn(), windowsRuntime: vi.fn(),
  getGraph: vi.fn(), modelStatus: vi.fn(), openFolder: vi.fn(), download: vi.fn(), adopt: vi.fn(),
  suspend: vi.fn(), resume: vi.fn(), issueConsent: vi.fn(), search: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => state.handles.set(channel, handler) },
}));
// Registering chat handlers also checks the transcript copy directory on the selected platform.
vi.mock('../../shared/windows-path-facts.js', async (original) =>
  (await import('../../__tests__/support/simulated-win32-drive.js')).simulatedWindowsPathFacts(await original()));
vi.mock('../../main/memory-map/host.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../main/memory-map/host.js')>(),
  MemoryMapHost: class { get = state.getGraph; cancel() {} },
}));
vi.mock('../../main/memory-map/model-manager.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../main/memory-map/model-manager.js')>(),
  LocalModelManager: class { status = state.modelStatus; download = state.download; adoptExistingFolder = state.adopt; },
}));
vi.mock('../../main/memory-map/local-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../main/memory-map/local-runtime.js')>(),
  assertLocalEmbeddingRuntime: () => 'offline-sandbox',
  refreshLocalInferenceAdmission: async () => ({ areSwitchesAvailable: () => false, isBackendOperational: () => false }),
}));
vi.mock('../../main/desktop-approval-presentation.js', () => ({ pickNativeFiles: state.openFolder }));
vi.mock('../../main/memory-map/provider-embeddings.js', () => ({
  ProviderEmbeddings: class {
    suspend = state.suspend;
    resume = state.resume;
    issueConsent = state.issueConsent;
    assertCurrentEndpoint() {}
  },
}));
vi.mock('../domains/memory-map-runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../domains/memory-map-runtime.js')>();
  return {
    ...actual,
    createMemoryMapRuntime: (...args: Parameters<typeof actual.createMemoryMapRuntime>) => {
      state.posixRuntime();
      return actual.createMemoryMapRuntime(...args);
    },
  };
});
vi.mock('../domains/memory-map-runtime-win32.js', () => ({
  createMemoryMapRuntime: () => { state.windowsRuntime(); return { get: () => 'windows-graph', buildView: () => 'windows-build-view' }; },
}));

const platform = process.platform;
const deps = {
  conversationLoop: { getSessionId: () => "fixture-session", getHistory: () => ({ length: 0, getMessages: () => [] }) },
  memoryManager: { sessions: { searchSessionsIncludingHistory: state.search, searchSessionsWithCurrentPolicy: async () => [] } },
  providerFetch: unusedProviderFetch,
  settingsService: { get: () => ({ source: 'provider' }), set: vi.fn() },
  getMainWindow: () => null,
} as unknown as IpcDeps;

beforeEach(async () => {
  vi.clearAllMocks();
  state.handles.clear();
  state.getGraph.mockReset();
  setProcessPlatform('linux');
  await installNativeChatWindow();
});
afterEach(() => setProcessPlatform(platform));

it.each(['darwin', 'linux', 'win32'] as const)('loads only the selected Memory Map runtime on %s', async selected => {
  setProcessPlatform(selected);
  state.getGraph.mockResolvedValueOnce('main-graph');
  registerChatHandlers(deps);
  expect(state.posixRuntime).not.toHaveBeenCalled();
  expect(state.windowsRuntime).not.toHaveBeenCalled();
  await expect(invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.get)).resolves.toEqual({
    ok: true, value: selected === 'win32' ? 'windows-graph' : 'main-graph',
  });
  expect(state.posixRuntime).toHaveBeenCalledTimes(selected === 'win32' ? 0 : 1);
  expect(state.windowsRuntime).toHaveBeenCalledTimes(selected === 'win32' ? 1 : 0);
  expect(state.handles.has(CHANNELS.memoryMap.buildView)).toBe(selected === 'win32');
  if (selected === 'win32') await expect(invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.buildView)).resolves.toEqual({ ok: true, value: 'windows-build-view' });
  state.getGraph.mockReset();
});

it('returns the scoped action result when scope changes after admission', async () => {
  let options = { projectRoot: '/example/first' };
  registerMemoryMapHandlers(deps, () => ({ ok: true, options }));
  const entered = deferred<void>();
  const result = deferred<string>();
  state.getGraph.mockImplementationOnce(() => { entered.resolve(); return result.promise; });
  const pending = invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.get);
  await Promise.race([entered.promise, Promise.resolve(pending).then(() => { throw new Error('IPC returned before entering the action'); })]);
  options = { projectRoot: '/example/second' };
  result.resolve('original-graph');
  await expect(pending).resolves.toEqual({ ok: true, value: 'original-graph' });
});

it('returns model status when the initiating frame navigates after admission', async () => {
  registerMemoryMapHandlers(deps, () => ({ ok: true, options: {} }));
  const entered = deferred<void>();
  const status = deferred<{ status: string }>();
  state.modelStatus.mockImplementationOnce(() => { entered.resolve(); return status.promise; });
  const pending = invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.modelStatus);
  await entered.promise;
  const frame = nativeChatFrameEvent().senderFrame as unknown as { url: string };
  frame.url = 'https://example.test';
  status.resolve({ status: 'ready' });
  await expect(pending).resolves.toEqual({ ok: true, value: { status: 'ready' } });
});

it('adopts the picked folder after a newer download request', async () => {
  registerMemoryMapHandlers(deps, () => ({ ok: true, options: {} }));
  const opening = deferred<void>();
  const picker = deferred<{ canceled: boolean; filePaths: string[] }>();
  state.openFolder.mockImplementationOnce(() => { opening.resolve(); return picker.promise; });
  state.download.mockResolvedValueOnce({ status: 'ready' });
  state.adopt.mockResolvedValueOnce({ status: 'ready' });
  const pending = invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.modelUseExisting);
  await Promise.race([opening.promise, Promise.resolve(pending).then(() => { throw new Error('IPC returned before opening the picker'); })]);
  await invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.modelDownload);
  picker.resolve({ canceled: false, filePaths: ['/example/model'] });
  await expect(pending).resolves.toEqual({ ok: true, value: { status: 'ready' } });
  expect(state.adopt).toHaveBeenCalledWith('/example/model');
});

it('rejects a switch-only Memory Map setting as invalid input', async () => {
  registerMemoryMapHandlers(deps, () => ({ ok: true, options: {} }));
  await expect(invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.settingsSet, { localInferenceWithoutSandbox: false }))
    .resolves.toEqual({ ok: false, error: 'invalid-input' });
});

it('lets provider work go on under the saved consent when a new choice fails', async () => {
  registerMemoryMapHandlers(deps, () => ({ ok: true, options: {} }));
  state.issueConsent.mockRejectedValueOnce(new MemoryMapHostError('provider-no-embedding-model'));
  await expect(invokeNativeChatHandler(state.handles, CHANNELS.memoryMap.settingsSet, {
    source: 'provider', providerId: 'openai', modelId: 'fixture-invalid', endpointId: 'a'.repeat(64), consent: true,
  })).resolves.toEqual({ ok: false, error: 'provider-no-embedding-model' });
  expect(state.suspend).toHaveBeenCalledOnce();
  expect(state.resume).toHaveBeenCalledOnce();
});

const transcriptsOn = () => {
  for (const name of ['AVE_TRANSCRIPT_PAGES', 'AVE_TRANSCRIPT_INDEX']) vi.stubEnv(name, '1');
  onTestFinished(() => { vi.unstubAllEnvs(); });
};

it.each(['darwin', 'win32'] as const)('refuses a foreign page on every chat, memory and starred channel (%s)', async (platform) => {
  setProcessPlatform(platform);
  registerChatHandlers(deps);
  transcriptsOn();
  const { chat, transcript } = CHANNELS;
  await expectForeignFramesRefused(state.handles, 60, {
    [chat.getVerbatimToolResult]: null, [chat.getWriteDiff]: null, [chat.mainActiveState]: null,
    [chat.listShellTasks]: [], [chat.listAllShellTasks]: [], [chat.sessions]: { current: '', sessions: [] },
    [transcript.transfer]: 'transfer-failed',
  });
});

it('checks the page of every transcript channel before it looks for the conversation', async () => {
  const capture = vi.fn(() => undefined);
  registerTranscriptHandlers(capture);
  transcriptsOn();
  expect(state.handles.size).toBe(Object.values(CHANNELS.transcript).filter(channel => state.handles.has(channel)).length);
  expect(state.handles.size).toBeGreaterThanOrEqual(7);
  const request = { action: 'copy', sessionId: '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b', text: 'shown text' };
  const frame = nativeChatFrameEvent().senderFrame as unknown as { url: string };
  const own = frame.url;
  const call = async (channel: string, url = own) => {
    frame.url = url;
    return await invokeNativeChatHandler(state.handles, channel, request, 'main');
  };
  for (const channel of state.handles.keys()) {
    expect(await call(channel, 'https://example.test'), channel).toMatchObject({ ok: false });
    expect(capture, channel).not.toHaveBeenCalled();
    // The same request from the app's own page gets that far.
    await call(channel);
    expect(capture, channel).toHaveBeenCalledOnce();
    capture.mockClear();
  }
});

it('returns session search results on POSIX', async () => {
  const rows = [{ sessionId: 'fixture-session' }];
  state.search.mockReturnValueOnce(rows);
  registerChatHandlers(deps);
  expect(await invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'search term')).toEqual(rows);
});

function registerSessionSearch(read: (query: string, signal: AbortSignal) => Promise<Array<{ sessionId: string }>>) {
  const sessions: WindowsSessionRepository = Object.assign(Object.create(WindowsSessionRepository.prototype), {
    searchSessionsIncludingHistory: (query: string, _opts: unknown, signal: AbortSignal) => read(query, signal),
    searchSessionsWithCurrentPolicy: (query: string, _opts: unknown, admit: (check: () => void) => void, signal: AbortSignal) => {
      admit(() => {});
      return read(query, signal);
    },
  });
  registerChatHandlers({ ...deps, memoryManager: Object.assign({}, deps.memoryManager, { sessions }) });
}

it.each(['darwin', 'linux', 'win32'] as const)('keeps searches in the same project independent across windows on %s', async platform => {
  setProcessPlatform(platform);
  const started = deferred<AbortSignal>();
  const first = deferred<Array<{ sessionId: string }>>();
  registerSessionSearch(async (query, signal) => {
    if (query === 'second query') return [{ sessionId: 'second' }];
    started.resolve(signal);
    return first.promise;
  });
  const event = nativeChatFrameEvent();
  const senderFrame = { url: event.senderFrame?.url };
  const sender = { ...event.sender, id: event.sender.id + 1, mainFrame: senderFrame };
  const search = state.handles.get(CHANNELS.memory.sessionsSearch);
  if (!search) throw new Error('Missing session search handler');
  const pending = search(event, 'first query');
  const signal = await started.promise;
  const second = await search({ sender, senderFrame }, 'second query');
  first.resolve([{ sessionId: 'first' }]);
  expect(second).toEqual([{ sessionId: 'second' }]);
  expect(signal.aborted).toBe(false);
  await expect(pending).resolves.toEqual([{ sessionId: 'first' }]);
});

it.each(['darwin', 'linux', 'win32'] as const)('cancels a scan when the same address reloads on %s', async platform => {
  setProcessPlatform(platform);
  const contents = new EventEmitter();
  await installNativeChatWindow({ webContents: contents });
  const started = deferred<AbortSignal>();
  const result = deferred<Array<{ sessionId: string }>>();
  registerSessionSearch(async (_query, signal) => {
    started.resolve(signal);
    return result.promise;
  });
  const pending = invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'old query');
  const signal = await started.promise;
  contents.emit('did-navigate');
  result.resolve([{ sessionId: 'stale' }]);
  await expect(pending).resolves.toEqual({ unanswered: 'busy' });
  expect(signal.aborted).toBe(true);
});

it.each(['darwin', 'linux', 'win32'] as const)('stops the superseded search and releases only the new reply on %s', async platform => {
  setProcessPlatform(platform);
  const started = deferred<void>();
  const rows = [{ sessionId: 'current' }];
  const read = async (query: string, signal: AbortSignal) => {
    if (query === 'new query') return rows;
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return [{ sessionId: 'stale' }];
  };
  registerSessionSearch(read);
  const previous = invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'old query');
  await started.promise;
  expect(await invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'new query')).toEqual(rows);
  await expect(previous).resolves.toEqual({ unanswered: 'busy' });
});

it('only lets edits share an outstanding Windows admission and still checks the reply', async () => {
  setProcessPlatform('win32');
  const canJoinSearchAdmission = vi.fn(() => false);
  const result = deferred<Array<{ sessionId: string }>>();
  const assertLive = vi.fn(() => { throw new Error('authority withdrawn'); });
  const read = vi.fn(async (_query: string, _options: unknown, admit: (check: () => void) => void) => {
    admit(assertLive);
    return result.promise;
  });
  const sessions = Object.assign(Object.create(WindowsSessionRepository.prototype), {
    canJoinSearchAdmission, searchSessionsWithCurrentPolicy: read,
  });
  registerChatHandlers({ ...deps, memoryManager: Object.assign({}, deps.memoryManager, { sessions }) });
  const edit = () => invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'replacement', undefined, 'join');
  expect(await edit()).toEqual({ deferred: true });
  expect(read).not.toHaveBeenCalled();
  canJoinSearchAdmission.mockReturnValue(true);
  const pending = edit();
  result.resolve([{ sessionId: 'withdrawn' }]);
  expect(await pending).toEqual({ unanswered: 'busy' });
  expect(read).toHaveBeenCalledOnce();
  expect(assertLive).toHaveBeenCalledOnce();
});

it.each(['ready', 'timeout', 'navigated', 'replaced'])('waits for a cold Windows search and rechecks its caller when %s', async outcome => {
  setProcessPlatform('win32');
  const settled = deferred<boolean>();
  const pending = vi.spyOn(capability, 'isWindowsShellRoutePending').mockReturnValue(true);
  const wait = vi.spyOn(capability, 'waitForShellRouteSettled').mockImplementation(async signal => {
    signal?.addEventListener('abort', () => settled.resolve(false), { once: true });
    return settled.promise;
  });
  onTestFinished(() => { pending.mockRestore(); wait.mockRestore(); });
  const rows = [{ sessionId: 'current' }];
  const read = vi.fn(async (_query: string, _options: unknown, admit: (check: () => void) => void) => {
    admit(() => {});
    return rows;
  });
  const sessions: WindowsSessionRepository = Object.assign(Object.create(WindowsSessionRepository.prototype), {
    searchSessionsWithCurrentPolicy: read,
  });
  registerChatHandlers({ ...deps, memoryManager: Object.assign({}, deps.memoryManager, { sessions }) });
  const search = invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'first query');
  await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
  expect(read).not.toHaveBeenCalled();
  pending.mockReturnValue(false);
  if (outcome === 'navigated') {
    const frame = nativeChatFrameEvent().senderFrame as unknown as { url: string };
    frame.url = 'https://example.test';
  }
  if (outcome === 'replaced') {
    expect(await invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'replacement')).toEqual(rows);
    expect(await search).toEqual({ unanswered: 'busy' });
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0]).toBe('replacement');
    return;
  }
  settled.resolve(outcome !== 'timeout');
  if (outcome === 'ready') {
    expect(await search).toEqual(rows);
    expect(read).toHaveBeenCalledOnce();
  } else {
    expect(await search).toEqual(outcome === 'navigated' ? UNAUTHORIZED_FRAME : { unanswered: 'unavailable' });
    expect(read).not.toHaveBeenCalled();
  }
});

it.each(['darwin', 'linux', 'win32'] as const)('refuses the session search reply when its sender navigates during the search on %s', async platform => {
  setProcessPlatform(platform);
  const logs = collectPermissionEvents();
  onTestFinished(logs.restore);
  const started = deferred<void>();
  const result = deferred<Array<{ sessionId: string }>>();
  registerSessionSearch(async () => {
    started.resolve();
    return result.promise;
  });
  const pending = invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'search term');
  await started.promise;
  const frame = nativeChatFrameEvent().senderFrame as unknown as { url: string };
  frame.url = 'https://example.test';
  result.resolve([{ sessionId: 'fixture-session' }]);

  await expect(pending).resolves.toEqual(UNAUTHORIZED_FRAME);
  expect(logs.events).toContainEqual({ event: 'ipc_sender_refused', channel: CHANNELS.memory.sessionsSearch });
});

it.each([
  ['conversations change before the reply', { rows: true, refuse: true }, { unanswered: 'busy' }],
  ['the index has no answer', { answer: { unanswered: 'unavailable' } }, { unanswered: 'unavailable' }],
  ['the reply is still current', { rows: true }, [{ sessionId: 'fixture-session' }]],
])('answers the Windows session search when %s', async (_name, { rows, refuse, answer }: { rows?: boolean; refuse?: boolean; answer?: unknown }, expected) => {
  setProcessPlatform('win32');
  const sessions: WindowsSessionRepository = Object.assign(Object.create(WindowsSessionRepository.prototype), {
    searchSessionsWithCurrentPolicy: async (_query: string, _options: unknown, onAdmission: (assertLive: () => void) => void) => {
      if (rows) onAdmission(() => { if (refuse) throw new Error('changed'); });
      return rows ? [{ sessionId: 'fixture-session' }] : answer;
    },
  });
  registerChatHandlers({ ...deps, memoryManager: Object.assign({}, deps.memoryManager, { sessions }) });
  expect(await invokeNativeChatHandler(state.handles, CHANNELS.memory.sessionsSearch, 'search term')).toEqual(expected);
});
