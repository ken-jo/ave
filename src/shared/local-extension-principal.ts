const LOCAL_EXTENSION_PRINCIPAL_PREFIX = "+local-builds+/";

export function localExtensionPrincipal(sourceBinding: string): string {
  return `${LOCAL_EXTENSION_PRINCIPAL_PREFIX}${sourceBinding}`;
}

export function isLocalExtensionPrincipal(value: string): boolean {
  return value.startsWith(LOCAL_EXTENSION_PRINCIPAL_PREFIX)
    && /^[a-f0-9]{64}$/.test(value.slice(LOCAL_EXTENSION_PRINCIPAL_PREFIX.length));
}
