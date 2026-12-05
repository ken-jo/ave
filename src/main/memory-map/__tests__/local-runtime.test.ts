import { afterEach, describe, expect, it, vi } from 'vitest';
import { setProcessPlatform } from '../../../__tests__/support/process-platform.js';

const state = vi.hoisted(() => ({ holder: false }));
vi.mock('../../../permissions/asrt-sandbox.js', () => ({ isOfflineHolderConfinementActive: () => state.holder }));
import { assertLocalEmbeddingRuntime } from '../local-runtime.js';

const hostPlatform = process.platform;
afterEach(() => { setProcessPlatform(hostPlatform); state.holder = false; });

describe('POSIX local embedding runtime gate', () => {
  it('refuses the POSIX inference entry point on Windows without a proven offline holder', () => {
    setProcessPlatform('win32');
    expect(() => assertLocalEmbeddingRuntime()).toThrow(expect.objectContaining({ code: 'local-runtime-unavailable' }));
  });

  it.each(['darwin', 'linux'] as const)('refuses %s without offline holder proof', platform => {
    setProcessPlatform(platform);
    expect(() => assertLocalEmbeddingRuntime()).toThrow(expect.objectContaining({ code: 'local-runtime-unavailable' }));
  });

  it.each(['darwin', 'linux'] as const)('allows %s with offline holder proof', platform => {
    setProcessPlatform(platform);
    state.holder = true;
    expect(() => assertLocalEmbeddingRuntime()).not.toThrow();
  });
});
