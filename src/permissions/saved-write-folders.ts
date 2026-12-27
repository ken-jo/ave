let source: (() => Promise<readonly string[]>) | undefined;

/** The MCP manager owns the saved write folders; boot connects it here. */
export function registerSavedWriteFolderSource(read: () => Promise<readonly string[]>): void {
  source = read;
}

/** Every folder a saved approval lets a contained server write, running or not. Unknown is an error, never an empty list. */
export async function savedWriteFolders(): Promise<readonly string[]> {
  if (source === undefined) throw new Error("Saved write folders are not available yet");
  return source();
}
