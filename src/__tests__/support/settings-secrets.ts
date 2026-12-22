/** A fake settings service's `getSecrets`, answered key by key through its current `getSecret` (so spies on it still apply). */
export async function readSecretsThrough(
  service: { getSecret(key: string): unknown },
  keys: readonly string[],
): Promise<Map<string, string | null>> {
  const values = new Map<string, string | null>();
  for (const key of keys) values.set(key, (await service.getSecret(key)) as string | null);
  return values;
}
