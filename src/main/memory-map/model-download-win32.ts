import { followRedirects } from '../../core/network-guard.js';
import type { ProviderFetch } from '../../engine/llm/marketplace-provider-fetch.js';
import { REDIRECT_STATUSES } from '../host-fetch-guard.js';
import { modelFileUrl } from './model-manifest.js';
import { MemoryModelError } from './model-manager-win32.js';

/** Downloads a model file over the host transport; the admission is checked before each connection and again before each send. */
export function createModelDownload(transport: ReturnType<ProviderFetch>) {
  return (name: string, signal: AbortSignal, assertStillValid: () => void): Promise<Response> =>
    followRedirects(modelFileUrl(name), {}, { maxRedirects: undefined, timeoutMs: undefined, signal }, async (url, init) => {
      if (new URL(url).protocol !== 'https:' || !transport.sendWithHandoff) throw new MemoryModelError('model-download-failed');
      assertStillValid();
      let response: Response;
      try {
        response = await transport.sendWithHandoff(url, init, assertStillValid);
      } catch (error) {
        // The transport wraps a refusal raised at the send.
        assertStillValid();
        throw error;
      }
      if (response.status >= 300 && response.status < 400 && !REDIRECT_STATUSES.has(response.status)) {
        throw new MemoryModelError('model-download-failed');
      }
      return response;
    });
}
