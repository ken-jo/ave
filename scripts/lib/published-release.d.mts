export function publishedRelease(options: {
  repository: string;
  token?: string;
  fetch?: typeof globalThis.fetch;
}): Promise<string>;
