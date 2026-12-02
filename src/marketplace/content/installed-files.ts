import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContentFile } from "./kinds.js";

export async function readInstalledFiles(dir: string): Promise<ContentFile[]> {
  if (!(await lstat(dir)).isDirectory()) throw new Error("Installed package root is not a directory");
  const files: ContentFile[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full, path);
      else if (entry.isFile()) files.push({ path, data: await readFile(full), executable: ((await lstat(full)).mode & 0o111) !== 0 });
      else throw new Error(`${path} is not a regular file`);
    }
  };
  await walk(dir, "");
  return files;
}
