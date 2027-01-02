import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { setProcessPlatform } from '../../__tests__/support/process-platform.js';
import { cleanupTmpDir } from '../../__tests__/support/tmp-dir-teardown.js';
import { SessionCore } from '../../main/session-core.js';
import * as sessionRuntime from '../../main/session-runtime.js';
import { setAveHomeConfigurationOwner } from '../../shared/ave-home-configuration-access.js';
import * as bootServices from '../../boot/services.js';
import { createIsolatedConversationMemoryManagers } from '../../boot/steps/conversation-wiring.js';
import { MemoryManager } from '../memory-manager.js';
import { SessionRepository } from '../session-repository.js';
import { isIdPrefix, rowIdsOf } from '../session-turn-journal.js';
import { WindowsSessionRepository } from '../session-repository-win32.js';

const platform = process.platform;
let root: string;
afterEach(async () => {
  setProcessPlatform(platform);
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

it('selects the repository for the primary and isolated boot stores at call time', () => {
  root = mkdtempSync(join(tmpdir(), 'boot-session-repository-parity-'));
  vi.stubEnv('AVE_HOME', root);
  const settings = { get: vi.fn() };
  for (const selected of ['win32', 'linux'] as const) {
    setProcessPlatform(selected);
    const createSessionRepository = bootServices.selectBootSessionRepositoryFactory(settings);
    const primary = new MemoryManager({ aveDir: root, createSessionRepository });
    const isolated = createIsolatedConversationMemoryManagers(createSessionRepository);
    const expected = selected === 'win32' ? WindowsSessionRepository : SessionRepository;
    for (const manager of [primary, isolated.sideChatMemoryManager, isolated.subAgentMemoryManager]) {
      expect(manager.sessions.constructor).toBe(expected);
    }
  }
  expect(settings.get).not.toHaveBeenCalled();
});

it.each(['linux', 'darwin'] as const)('keeps host file storage and uses the selected turn owner on %s', async selected => {
  root = mkdtempSync(join(tmpdir(), 'session-control-'));
  vi.stubEnv('AVE_HOME', root);
  setProcessPlatform(selected);
  const service = new SessionCore('unused', () => { throw new Error('unexpected launch'); }, 100);
  const epoch = new AbortController();
  const release = vi.fn(async () => {});
  const begin = vi.spyOn(service, 'beginTurn').mockResolvedValue(release);
  vi.spyOn(service, 'profileSignal', 'get').mockReturnValue(epoch.signal);
  const selectedCore = vi.spyOn(sessionRuntime, 'sessionCore').mockReturnValue(service);
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true, hasProfileReader: () => true });
  try {
    const factory = bootServices.selectBootSessionRepositoryFactory({ get: vi.fn() });
    const store = new MemoryManager({ aveDir: root, createSessionRepository: factory }).sessions;
    expect(store.constructor).toBe(SessionRepository);
    const live = store.turnOwnerSignal;
    expect(live?.aborted).toBe(false);
    const id = '7a48ef89-cfe9-4981-afcb-8de6544c5442';
    const finish = await store.beginOwnedTurn(id);
    expect(begin).toHaveBeenCalledWith(id, undefined);
    await finish?.();
    expect(release).toHaveBeenCalledOnce();
    const stop = new AbortController();
    const finishCancellable = await store.beginOwnedTurn(id, stop.signal);
    expect(begin).toHaveBeenCalledTimes(2);
    expect(begin.mock.calls[1][0]).toBe(id);
    expect(begin.mock.calls[1][1]).toBe(stop.signal);
    await finishCancellable?.();
    expect(release).toHaveBeenCalledTimes(2);
    epoch.abort();
    expect(live?.aborted).toBe(true);
  } finally {
    selectedCore.mockRestore();
    setAveHomeConfigurationOwner(undefined);
  }
});

it('indexes a saved session synchronously and appends without writing repair intent', async () => {
  root = mkdtempSync(join(tmpdir(), 'posix-session-index-'));
  const repository = new SessionRepository({ aveDir: root });
  const session = '7a48ef89-cfe9-4981-afcb-8de6544c5442';
  await repository.saveSession(session, [{ role: 'user', content: 'searchable transcript' }]);
  expect(repository.searchSessions('searchable transcript').map(hit => hit.sessionId)).toEqual([session]);
  const savedIds = rowIdsOf(repository.loadSession(session) ?? []);
  await repository.appendSessionProgress(session, [
    { role: 'user', content: 'searchable transcript' },
    { role: 'assistant', content: 'new response' },
  ]);
  const appendedIds = rowIdsOf(repository.loadSession(session) ?? []);
  assert.ok(savedIds);
  assert.ok(appendedIds);
  expect(appendedIds).toHaveLength(savedIds.length + 1);
  expect(isIdPrefix(savedIds, appendedIds)).toBe(true);
  expect(existsSync(join(root, 'sessions', '.search-repair.json'))).toBe(false);
});
