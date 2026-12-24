import type { MemoryMapError } from './memory-map.js';
import type { MessageCatalogKey } from '../i18n/messages/en.js';

export type LocalInferenceRefusal = 'local-runtime-unavailable' | 'local-inference-disabled';
export class MemoryMapHostError extends Error {
  constructor(readonly code: MemoryMapError) { super(code); this.name = 'MemoryMapHostError'; }
}
export function isLocalInferenceRefusal(error: MemoryMapError): error is LocalInferenceRefusal {
  return error === 'local-runtime-unavailable' || error === 'local-inference-disabled';
}

export const MEMORY_MAP_ERROR_KEYS = {
  'invalid-input': 'memoryMap.error.invalid-input',
  'catalog-too-large': 'memoryMap.error.catalog-too-large',
  'project-not-allowed': 'memoryMap.error.project-not-allowed',
  'model-unconfigured': 'memoryMap.error.model-unconfigured',
  'local-runtime-unavailable': 'memoryMap.error.local-runtime-unavailable',
  'local-inference-disabled': 'memoryMap.error.local-inference-disabled',
  'sandbox-home-unavailable': 'memoryMap.error.sandbox-home-unavailable',
  'model-integrity-failed': 'memoryMap.error.model-integrity-failed',
  'graph-unavailable': 'memoryMap.error.graph-unavailable',
  'graph-stale': 'memoryMap.error.graph-stale',
  'graph-build-failed': 'memoryMap.error.graph-build-failed',
  'build-exit-unconfirmed': 'memoryMap.error.build-exit-unconfirmed',
  'request-stale': 'memoryMap.error.request-stale',
  'provider-consent-required': 'memoryMap.error.provider-consent-required',
  'provider-dimension-mismatch': 'memoryMap.error.provider-dimension-mismatch',
  'provider-embedding-failed': 'memoryMap.error.provider-embedding-failed',
  'provider-model-trial-failed': 'memoryMap.error.provider-model-trial-failed',
  'provider-no-embedding-model': 'memoryMap.error.provider-no-embedding-model',
  'provider-route-ineligible': 'memoryMap.error.provider-route-ineligible',
  'provider-unavailable': 'memoryMap.error.provider-unavailable',
  'model-download-failed': 'memoryMap.error.model-download-failed',
  'model-folder-invalid': 'memoryMap.error.model-folder-invalid',
  'model-cancelled': 'memoryMap.error.model-cancelled',
  'unauthorized-frame': 'memoryMap.error.unauthorized-frame',
} as const satisfies Record<MemoryMapError, MessageCatalogKey>;
