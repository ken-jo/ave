import { unusedProviderFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { IpcDeps } from '../types.js';
import type { MemoryEmbeddingConfig } from '../../shared/memory-embedding-config.js';
import { CHANNELS } from '../../contract/app-contract.js';
import { graphMemoryRevision, type ReadMemoryMapCatalog } from '../../main/memory-map/catalog.js';
import { MemoryMapHostError } from '../../main/memory-map/errors.js';
import { collectPermissionEvents } from '../../__tests__/support/permission-events.js';
import { createMemoryMapRuntime } from '../domains/memory-map-runtime.js';
const state = vi.hoisted(() => ({
  handles: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
  get: vi.fn(async (_readCatalog: ReadMemoryMapCatalog) => null), build: vi.fn(async () => ({ snapshotId: 'snapshot' })), cancel: vi.fn(), invalidate: vi.fn(), retrieve: vi.fn(async () => ({ queryId: 'query' })),
  status: vi.fn(async () => ({ status: 'unconfigured' })), download: vi.fn(async () => ({ status: 'ready' })), modelCancel: vi.fn(), adoptExistingFolder: vi.fn(async () => ({ status: 'ready' })),
  dialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })), localConfined: true,
  validatedPath: vi.fn(async (_signal?: AbortSignal) => '/models/e5'), sessionRun: vi.fn(async (_folder: string, _task: { texts: string[] }, _signal: AbortSignal, _purpose: string) => [[0.6, 0.8]] as number[][]), sessionStop: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: never) => state.handles.set(channel, handler) }, dialog: { showOpenDialog: state.dialog } }));
vi.mock('../../main/memory-map/host.js', async importOriginal => ({ ...await importOriginal<typeof import('../../main/memory-map/host.js')>(), MemoryMapHost: class { get = state.get; build = state.build; cancel = state.cancel; invalidate = state.invalidate; retrieve = state.retrieve; } }));
vi.mock('../../main/memory-map/model-manager.js', async importOriginal => ({ ...await importOriginal<typeof import('../../main/memory-map/model-manager.js')>(), LocalModelManager: class { status = state.status; download = state.download; cancel = state.modelCancel; adoptExistingFolder = state.adoptExistingFolder; validatedPath = state.validatedPath; } }));
vi.mock('../../main/memory-map/inference-session.js', () => ({ InferenceSession: class { run = state.sessionRun; stop = state.sessionStop; } }));
vi.mock('../../main/memory-map/local-runtime.js', async () => {
  const { MemoryMapHostError } = await import('../../main/memory-map/errors.js');
  return { assertLocalEmbeddingRuntime: () => { if (!state.localConfined) throw new MemoryMapHostError('local-runtime-unavailable'); } };
});
vi.mock('../../main/memory-map/provider-egress.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../main/memory-map/provider-egress.js')>();
  return { ...actual, createMemoryProviderEgress: vi.fn(actual.createMemoryProviderEgress) };
});
import { createMemoryProviderEgress } from '../../main/memory-map/provider-egress.js';
import { registerMemoryMapHandlers } from '../domains/memory-map.js';
import { createMemoryMapInvoker } from './memory-map-fixtures.js';
const hostEvent = { senderFrame: { url: 'file:///app/index.html' }, sender: { send: vi.fn(), isDestroyed: () => false } } as unknown as IpcMainInvokeEvent;
const { invoke, providerEndpointId } = createMemoryMapInvoker(state.handles, hostEvent);

it('projects host egress admission and refusal without the destination', () => {
  const capture = collectPermissionEvents();
  try {
    createMemoryMapRuntime({ settingsService: { get: vi.fn() }, providerFetch: () => vi.fn() } as unknown as IpcDeps, () => ({ ok: true, options: {} }), vi.fn());
    const project = vi.mocked(createMemoryProviderEgress).mock.lastCall?.[2];
    expect(project).toBeDefined();
    project?.({ allowed: true, origin: 'https://example.com', method: 'POST' });
    project?.({ allowed: false, reason: 'not-allowlisted' });
    expect(capture.events.filter(({ event }) => event === 'memory_embeddings_network_decision')).toEqual([
      { event: 'memory_embeddings_network_decision', sessionId: 'memory-embeddings', decision: 'allow' },
      { event: 'memory_embeddings_network_decision', sessionId: 'memory-embeddings', decision: 'deny', reasonCode: 'not-allowlisted' },
    ]);
  } finally {
    capture.restore();
  }
});
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
if (!originalPlatform) throw new Error('Missing platform descriptor');
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
  vi.clearAllMocks(); state.handles.clear(); state.localConfined = true;
  state.status.mockReset().mockResolvedValue({ status: 'unconfigured' });
  registerMemoryMapHandlers({ providerFetch: unusedProviderFetch, settingsService: { get: () => undefined, set: vi.fn(), hasStoredSecret: vi.fn(async () => false) } } as unknown as IpcDeps,
    raw => (raw as { projectRoot?: string } | undefined)?.projectRoot === '/denied' ? { ok: false, error: 'project-not-allowed' } : { ok: true, options: {} });
});
afterEach(() => { Object.defineProperty(process, 'platform', originalPlatform); });
describe('memory retrieval embeddings over the memory-map runtime', () => {
  const register = (settings: Record<string, unknown>) => registerMemoryMapHandlers({ providerFetch: unusedProviderFetch,
    settingsService: { get: (key: string) => settings[key], set: vi.fn(), hasStoredSecret: vi.fn(async () => false) },
  } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
  it('embeds in the warm inference session with the verified model folder, and releases it', async () => {
    const { retrievalEmbedder } = register({ memoryEmbedding: { localModelPath: '/models/e5' } });
    retrievalEmbedder.release();
    expect(state.sessionStop).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    await expect(retrievalEmbedder.embed(['note text'], signal, 'query')).resolves.toEqual([[0.6, 0.8]]);
    expect(state.validatedPath).toHaveBeenCalledWith(signal);
    expect(state.sessionRun).toHaveBeenCalledWith('/models/e5', { kind: 'embed-batch', texts: ['note text'], jobId: expect.any(String) }, signal, 'query');
    retrievalEmbedder.release();
    expect(state.sessionStop).toHaveBeenCalledOnce();
  });

  it('sends backfill to the session in requests of two texts, so a query waits behind one of them at most', async () => {
    const { retrievalEmbedder } = register({ memoryEmbedding: { localModelPath: '/models/e5' } });
    state.sessionRun.mockImplementation(async (_folder, task) => task.texts.map(() => [1, 0]));
    const texts = Array.from({ length: 5 }, (_, index) => `note ${index}`);
    await expect(retrievalEmbedder.embed(texts, new AbortController().signal, 'backfill')).resolves.toHaveLength(5);
    const sent = state.sessionRun.mock.calls.map(([, task, , purpose]) => [task.texts.length, purpose]);
    expect(sent).toEqual([[2, 'backfill'], [2, 'backfill'], [1, 'backfill']]);
    expect(state.validatedPath).toHaveBeenCalledOnce();
  });
  it('refuses without the confined route or a configured model and never starts the child', async () => {
    state.localConfined = false;
    const refused = register({ memoryEmbedding: { localModelPath: '/models/e5' } });
    await expect(refused.retrievalEmbedder.embed(['note text'], new AbortController().signal, 'query')).rejects.toMatchObject({ code: 'local-runtime-unavailable' });
    state.localConfined = true;
    const unconfigured = register({});
    await expect(unconfigured.retrievalEmbedder.embed(['note text'], new AbortController().signal, 'query')).rejects.toMatchObject({ code: 'model-unconfigured' });
    expect(state.validatedPath).not.toHaveBeenCalled();
    expect(state.sessionRun).not.toHaveBeenCalled();
  });
});

describe('memory map host boundary', () => {
  it('returns a distinct error for an oversized local build', async () => {
    state.build.mockRejectedValueOnce(new MemoryMapHostError('catalog-too-large'));
    await expect(invoke('build')).resolves.toEqual({ ok: false, error: 'catalog-too-large' });
  });

  it.each([undefined, '/example/verified-model'])('refuses local operations while the OS sandbox cannot confine inference, with model folder %s', async localModelPath => {
    state.localConfined = false;
    state.status.mockResolvedValue({ status: localModelPath ? 'ready' : 'unconfigured' });
    let config: MemoryEmbeddingConfig = { source: 'local', localModelPath };
    const set = vi.fn(async (_key: string, value: MemoryEmbeddingConfig) => { config = value; });
    registerMemoryMapHandlers({ providerFetch: unusedProviderFetch,
      settingsService: {
        get: (key: string) => key === 'memoryEmbedding' ? config : undefined,
        hasStoredSecret: async (name: string) => name === 'llm.apiKey.openai',
        set,
      },
    } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
    const unavailable = { ok: false, error: 'local-runtime-unavailable' };
    expect(await invoke('modelStatus')).toEqual(unavailable);
    expect(await invoke('modelDownload')).toEqual(unavailable);
    expect(await invoke('modelUseExisting')).toEqual(unavailable);
    expect(await invoke('build')).toEqual(unavailable);
    expect(await invoke('modelStatus')).toEqual(unavailable);
    expect(state.status).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
    expect(state.dialog).not.toHaveBeenCalled();
    expect(state.adoptExistingFolder).not.toHaveBeenCalled();
    expect(state.build).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();

    expect(await invoke('settingsSet', { source: 'provider', providerId: 'openai', modelId: 'text-embedding-3-small',
      endpointId: await providerEndpointId(), consent: true })).toMatchObject({ ok: true, value: { source: 'provider' } });
    expect(config.localModelPath).toBe(localModelPath);
    expect(await invoke('build')).toMatchObject({ ok: true });
    expect(state.build).toHaveBeenCalledOnce();
  });
  it('locates a selected revision through its authorized graph scope and refuses edited or revoked sources', async () => {
    const note = { id: '11111111-1111-4111-8111-111111111111', filename: 'selected.md', title: 'Selected', content: 'Original body' };
    const revision = graphMemoryRevision(note);
    const readManagedMemoryAt = vi.fn(() => note);
    const readMemoryPanelCatalog = vi.fn(() => ({ notes: [note] }));
    const options = { projectRoot: 'D:/workspace/example' };
    let authorized = true;
    const { readSource } = registerMemoryMapHandlers({ providerFetch: unusedProviderFetch,
      settingsService: { get: () => undefined },
      memoryManager: { readMemoryPanelCatalog, readManagedMemoryAt },
    } as unknown as IpcDeps, () => authorized ? { ok: true, options } : { ok: false, error: 'project-not-allowed' });
    state.get.mockImplementationOnce(async readCatalog => { readCatalog(); return null; });
    expect(await invoke('get', options)).toMatchObject({ ok: true });
    expect(readSource(note.id, options, revision)).toBe(note);
    expect(readManagedMemoryAt).toHaveBeenCalledWith(note.filename, note.id, options);
    note.content = 'Edited body';
    expect(readSource(note.id, options, revision)).toBeUndefined();
    authorized = false;
    expect(readSource(note.id, options, graphMemoryRevision(note))).toBeUndefined();
    expect(readManagedMemoryAt).toHaveBeenCalledTimes(2);
    expect(readMemoryPanelCatalog).toHaveBeenCalledOnce();
  });
  it('persists only host-versioned consent and clears it when returning to local', async () => {
    let config: unknown;
    const set = vi.fn(async (_key: string, value: unknown) => { config = value; });
    registerMemoryMapHandlers({ providerFetch: unusedProviderFetch, settingsService: {
      get: (key: string) => key === 'memoryEmbedding' ? config : key === 'llm' ? {} : {}, set,
      hasStoredSecret: async (key: string) => key === 'llm.apiKey.openai',
    } } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
    const selection = { source: 'provider', providerId: 'openai', modelId: 'text-embedding-3-small', endpointId: await providerEndpointId(), consent: false };
    expect(await invoke('settingsSet', selection)).toEqual({ ok: false, error: 'provider-consent-required' }); expect(set).not.toHaveBeenCalled();
    expect(await invoke('settingsSet', { ...selection, consent: true, timestamp: 'renderer-value' })).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('settingsSet', { ...selection, consent: true })).toMatchObject({ ok: true, value: { source: 'provider' } });
    expect(config).toMatchObject({ source: 'provider', providerId: selection.providerId, modelId: selection.modelId, consent: { version: 2, providerId: selection.providerId, modelId: selection.modelId, endpointId: expect.stringMatching(/^[a-f0-9]{64}$/), timestamp: expect.any(String) } });
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(await invoke('settingsSet', { source: 'local' })).toMatchObject({ ok: true, value: { source: 'local' } });
    expect(config).toEqual({ source: 'local' }); expect(state.cancel).toHaveBeenCalled();
  });
  it.each([
    ['macOS and Linux', () => import('../domains/memory-map-runtime.js')],
    ['Windows', () => import('../domains/memory-map-runtime-win32.js')],
  ] as const)('keeps the saved model usable when another one fails its trial (%s)', async (_platform, load) => {
    const { createMemoryMapRuntime: create } = await load();
    const baseUrl = 'http://127.0.0.1:1/v1'; let config: unknown;
    const transport = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const runtime = create({ providerFetch: () => transport, settingsService: {
      get: (key: string) => key === 'memoryEmbedding' ? config : key === 'llm' ? {
        vendors: { ollama: { baseUrl, model: 'chat' } },
        modelListCache: { saved: { vendor: 'ollama', baseUrl, endpoint: `${baseUrl}/models`, models: ['embed-a', 'my-merge'], modelEntries: [{ id: 'embed-a', outputModalities: ['embedding'] }] } },
      } : {},
      set: async (_key: string, value: unknown) => { config = value; }, hasStoredSecret: async () => false, getSecret: async () => null,
    } } as unknown as IpcDeps, () => ({ ok: true, options: {} }), vi.fn());
    const endpointId = (await runtime.settingsGet()).providers.find(value => value.id === 'ollama')?.route?.endpointId ?? '';
    const save = async (modelId: string) => runtime.settingsSet({ source: 'provider', providerId: 'ollama', modelId, endpointId, consent: true });
    await save('embed-a');
    await expect(save('my-merge')).rejects.toThrow('provider-model-trial-failed');
    expect(transport).toHaveBeenCalledOnce();
    expect(await runtime.settingsGet()).toMatchObject({ namespace: { modelId: 'embed-a' }, consent: { modelId: 'embed-a' } });
  });
  it('orders pending settings writes so opt-out cannot be overwritten by an older provider save', async () => {
    let config: unknown; let release!: () => void; let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; }); const entered = new Promise<void>(resolve => { started = resolve; });
    const set = vi.fn(async (_key: string, value: { source: string }) => { if (value.source === 'provider') { started(); await waiting; } config = value; });
    registerMemoryMapHandlers({ providerFetch: unusedProviderFetch, settingsService: { get: (key: string) => key === 'memoryEmbedding' ? config : {}, set, hasStoredSecret: async (key: string) => key === 'llm.apiKey.openai' } } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
    const old = invoke('settingsSet', { source: 'provider', providerId: 'openai', modelId: 'text-embedding-3-small', endpointId: await providerEndpointId(), consent: true }); await entered;
    const local = invoke('settingsSet', { source: 'local' }); release();
    expect(await old).toEqual({ ok: false, error: 'request-stale' }); expect(await local).toMatchObject({ ok: true });
    expect(config).toEqual({ source: 'local' });
  });
  it('rechecks the acknowledged route after asynchronous provider validation', async () => {
    let baseUrl = 'https://api.openai.com/v1';
    let pause = false;
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const set = vi.fn();
    const transport = vi.fn();
    registerMemoryMapHandlers({ providerFetch: () => transport, settingsService: {
      get: (key: string) => key === 'llm' ? { vendors: { openai: { baseUrl } } } : undefined,
      set,
      hasStoredSecret: async (name: string) => {
        if (name !== 'llm.apiKey.openai') return false;
        if (pause) { started(); await waiting; }
        return true;
      },
    } } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
    const endpointId = await providerEndpointId();
    pause = true;
    const save = invoke('settingsSet', { source: 'provider', providerId: 'openai', modelId: 'text-embedding-3-small', endpointId, consent: true });
    await entered;
    baseUrl = 'https://api.mistral.ai/v1';
    release();
    expect(await save).toEqual({ ok: false, error: 'request-stale' });
    expect(set).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(['https://embeddings.example.com/v1', 'http://api.openai.com/v1'])('refuses a policy-ineligible provider route %s', async baseUrl => {
    const set = vi.fn();
    const transport = vi.fn();
    registerMemoryMapHandlers({
      providerFetch: () => transport,
      settingsService: {
        get: (key: string) => key === 'llm' ? {
          vendors: { openai: { baseUrl } },
          modelListCache: { saved: {
            vendor: 'openai', baseUrl, endpoint: `${baseUrl}/models`, models: ['embed-a'],
            modelEntries: [{ id: 'embed-a', outputModalities: ['embedding'] }],
          } },
        } : undefined,
        hasStoredSecret: async (name: string) => name === 'llm.apiKey.openai',
        set,
      },
    } as unknown as IpcDeps, () => ({ ok: true, options: {} }));
    const endpointId = await providerEndpointId();
    expect(await invoke('settingsGet')).toMatchObject({ ok: true, value: {
      providerAvailable: false,
      providers: [{ id: 'openai', models: [], reason: 'provider-route-ineligible' }],
    } });
    expect(await invoke('settingsSet', { source: 'provider', providerId: 'openai', modelId: 'embed-a', endpointId, consent: true }))
      .toEqual({ ok: false, error: 'provider-route-ineligible' });
    expect(set).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });
  it('does not register the Windows build view on the POSIX host', () => {
    expect(state.handles.has(CHANNELS.memoryMap.buildView)).toBe(false);
  });
  it.each(Object.keys(CHANNELS.memoryMap).filter(key => !['progress','modelProgress','buildView'].includes(key)) as (keyof typeof CHANNELS.memoryMap)[])('rejects an untrusted frame before parsing %s', async key => {
    const event = { ...hostEvent, senderFrame: { url: 'ave-mcp-app://isolated/index.html' } } as unknown as IpcMainInvokeEvent;
    const capture = collectPermissionEvents();
    try {
      expect(await invoke(key, {}, event)).toEqual({ ok: false, error: 'unauthorized-frame' });
      expect(capture.events).toEqual([{ event: 'ipc_sender_refused', channel: CHANNELS.memoryMap[key] }]);
      expect(state.download).not.toHaveBeenCalled();
      expect(state.build).not.toHaveBeenCalled();
    } finally {
      capture.restore();
    }
  });
  it('validates strict payloads and rejects unauthorized projects before catalog access', async () => {
    expect(await invoke('build', { projectRoot: '/denied' })).toEqual({ ok: false, error: 'project-not-allowed' });
    expect(await invoke('build', { arbitraryPath: '/example' })).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('get', null)).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('modelDownload', {})).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('retrieve', { question: '', filters: {}, snapshotId: 's', queryId: 'q' })).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('retrieve', { question: 'q', filters: { sources: ['other'] }, snapshotId: 's', queryId: 'q' })).toEqual({ ok: false, error: 'invalid-input' });
    expect(state.build).not.toHaveBeenCalled(); expect(state.download).not.toHaveBeenCalled();
  });
  it('allows validated host operations and rejects incomplete provider selections', async () => {
    expect(await invoke('build', {})).toEqual({ ok: true, value: { snapshotId: 'snapshot' } });
    expect(await invoke('retrieve', { question: 'Question', filters: {}, snapshotId: 's', queryId: 'q' })).toMatchObject({ ok: true });
    expect(await invoke('settingsGet')).toMatchObject({ ok: true, value: { source: 'local', providerAvailable: false, namespace: { source: 'local', dimensions: 384 } } });
    expect(await invoke('settingsSet', { source: 'provider' })).toEqual({ ok: false, error: 'invalid-input' });
    expect(await invoke('modelUseExisting')).toEqual({ ok: true, value: null });
    expect(state.adoptExistingFolder).not.toHaveBeenCalled();
    state.dialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/example/model'] });
    expect(await invoke('modelUseExisting')).toMatchObject({ ok: true }); expect(state.adoptExistingFolder).toHaveBeenCalledWith('/example/model');
  });
});
