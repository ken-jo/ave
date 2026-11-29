/** Route just the timing event to test stdout, even when the runner suppresses console output. */
export async function documentEngineTimingLogger(
  importOriginal: () => Promise<typeof import("../../lib/logger.js")>,
): Promise<typeof import("../../lib/logger.js")> {
  const actual = await importOriginal();
  return {
    ...actual,
    createLogger: (module, bestEffort) => module === "document-engine-verify"
      ? { info: (message: string) => { process.stdout.write(`[${module}] ${message}\n`); } } as ReturnType<typeof actual.createLogger>
      : actual.createLogger(module, bestEffort),
  };
}
