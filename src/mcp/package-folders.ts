import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { bindAveHomeFiles } from "../shared/ave-home-authority.js";
import { aveHome } from "../shared/ave-home.js";

/** A link would hand the server whatever it leads to. Windows holds the folder and checks its identity at the start instead. */
export function assertOwnFolder(path: string): void {
  if (process.platform === "win32") return;
  const home = aveHome();
  if (realpathSync.native(path) !== join(realpathSync.native(home), relative(home, path))) {
    throw new Error(`mcp-folder-linked: ${path} is reached through a link. Put a real folder there, then start the server again`);
  }
}

export async function prepareMcpDataFolder(path: string): Promise<void> {
  await bindAveHomeFiles(path).mkdir(path, { recursive: true, mode: 0o700 });
  assertOwnFolder(path);
}
