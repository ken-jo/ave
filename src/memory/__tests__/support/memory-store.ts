import { MemoryManager } from "../../memory-manager.js";

/** A loaded store over `dir`; a fresh instance stands for the app after a restart. */
export function openMemoryStore(dir: string): MemoryManager {
  const manager = new MemoryManager({ aveDir: dir });
  manager.load();
  return manager;
}
