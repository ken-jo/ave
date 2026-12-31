import { registerHooks } from "node:module";

const RELATIVE_SCRIPT = /^\.{1,2}\/[\w./-]+\.js$/u;

/** The address of a build chunk that another build chunk names relatively, or null when the normal lookup must answer. */
export function ownChunkUrl(specifier: string, parentUrl: string | undefined, buildUrl: string): string | null {
  if (!parentUrl?.startsWith(buildUrl) || !RELATIVE_SCRIPT.test(specifier)) return null;
  const url = new URL(specifier, parentUrl).href;
  return url.startsWith(buildUrl) ? url : null;
}

/** The start loads hundreds of chunks, and the normal lookup walks the disk for each import between them. The build already
 * wrote those names in full. Loading, and with it the archive's own checks, stays as it is. `buildUrl` ends with a slash. */
export function shortenOwnChunkLookup(buildUrl: string): void {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = context.conditions.includes("import") ? ownChunkUrl(specifier, context.parentURL, buildUrl) : null;
      return url === null ? nextResolve(specifier, context) : { url, format: "module", shortCircuit: true };
    },
  });
}
