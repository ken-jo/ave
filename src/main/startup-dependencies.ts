export class DesktopImportError extends Error {}
export class DesktopIpcLoadError extends DesktopImportError {}

// Observe rejection immediately even if an earlier startup stage fails or
// quits. Surface the original failure when its consumer reaches the import.
export function observeStartupImport<T>(loading: Promise<T>): () => Promise<T> {
  const outcome = loading.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  return async () => {
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
  };
}

export async function loadMainStartupDependencies<TBootModule>(
  loadBootModule: () => Promise<TBootModule>,
  prepareCorporateCa: () => Promise<void>,
  onCorporateCaReady: () => void,
): Promise<TBootModule> {
  const boot = observeStartupImport(loadBootModule());
  await prepareCorporateCa();
  onCorporateCaReady();
  return boot();
}
