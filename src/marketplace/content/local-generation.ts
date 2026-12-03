import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";
import type { ContentFile } from "./kinds.js";

const GENERATIONS = "local-generations";
const CACHE = openFeatureNamespace("runtime", undefined, { role: "authority" });

export interface LocalGeneration {
  dir: string;
  generationId: string;
  componentDir(key: string): string;
  verify(): void;
  remove(): Promise<void>;
}

async function unseal(dir: string): Promise<void> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await unseal(join(dir, entry.name));
    else if (process.platform === "win32" && entry.isFile()) {
      const path = join(dir, entry.name);
      await bindAveHomeFiles(path).chmod(path, 0o600);
    }
  }
  await bindAveHomeFiles(dir).chmod(dir, 0o700);
}

export async function stageLocalGeneration(
  files: readonly ContentFile[], componentFiles: ReadonlyMap<string, readonly ContentFile[] | null>,
): Promise<LocalGeneration> {
  const generationId = randomBytes(32).toString("hex");
  const slot = `${GENERATIONS}/${generationId}`;
  const parent = await CACHE.childDir(GENERATIONS);
  const generations = openFeatureNamespace(GENERATIONS, dirname(parent), { role: "authority" });
  const dir = await generations.childDir(generationId, { exclusive: true });
  const root = lstatSync(dir, { bigint: true });
  const directories = new Set([dir]);
  const payload = join(dir, "package");
  const componentRoots = new Map<string, string>();
  const members = new Map<string, { length: number; digest: string }>();
  const remove = async () => {
    const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!current) return;
    if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) throw new Error("Local generation moved before cleanup");
    await unseal(dir);
    await bindAveHomeFiles(dir).remove(dir, { recursive: true, force: true });
  };
  try {
    const stageFiles = async (root: string, inputs: readonly ContentFile[]): Promise<void> => {
      for (const file of inputs) {
        const path = join(dir, root, file.path);
        const parent = dirname(path);
        if (!directories.has(parent)) {
          await CACHE.childDir(`${slot}/${root}/${dirname(file.path)}`);
          for (let part = parent; !directories.has(part); part = dirname(part)) directories.add(part);
        }
        const handle = await CACHE.createFile(`${slot}/${root}/${file.path}`);
        try {
          await handle.writeFile(file.data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await bindAveHomeFiles(path).chmod(path, 0o500);
        members.set(path, { length: file.data.length, digest: createHash("sha256").update(file.data).digest("hex") });
      }
    };
    await stageFiles("package", files);
    const stagedClosures = new Map<string, string>();
    for (const [key, inputs] of componentFiles) {
      if (inputs === null) {
        componentRoots.set(key, payload);
        continue;
      }
      const identity = JSON.stringify(inputs.map(({ path }) => path).sort());
      let root = stagedClosures.get(identity);
      if (!root) {
        root = `component-${stagedClosures.size}`;
        await stageFiles(root, inputs);
        stagedClosures.set(identity, root);
      }
      componentRoots.set(key, join(dir, root));
    }
    for (const path of directories) await bindAveHomeFiles(path).chmod(path, 0o500);

    const verify = () => {
      const current = lstatSync(dir, { bigint: true });
      if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) throw new Error("Local generation identity changed");
      let seen = 0;
      const visit = (parent: string) => {
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
          const path = join(parent, entry.name);
          if (entry.isDirectory() && directories.has(path)) {
            visit(path);
            continue;
          }
          const expected = members.get(path);
          if (!entry.isFile() || !expected) throw new Error("Local generation contains an unexpected member");
          const before = lstatSync(path, { bigint: true });
          const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
          try {
            const opened = fstatSync(fd, { bigint: true });
            if (!before.isFile() || !opened.isFile() || opened.nlink !== 1n || opened.size !== BigInt(expected.length)
              || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("Local generation file identity changed");
            const data = Buffer.alloc(expected.length + 1);
            let count = 0;
            while (count < data.length) {
              const read = readSync(fd, data, count, data.length - count, count);
              if (read === 0) break;
              count += read;
            }
            if (count !== expected.length || createHash("sha256").update(data.subarray(0, count)).digest("hex") !== expected.digest) {
              throw new Error("Local generation bytes changed");
            }
          } finally {
            closeSync(fd);
          }
          seen += 1;
        }
      };
      visit(dir);
      if (seen !== members.size) throw new Error("Local generation is incomplete");
    };
    verify();
    const componentDir = (key: string): string => {
      const path = componentRoots.get(key);
      if (!path) throw new Error("Local component is absent from the sealed generation");
      return path;
    };
    return { dir: payload, generationId, componentDir, verify, remove };
  } catch (error) {
    try { await remove(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Local generation staging and cleanup failed");
    }
    throw error;
  }
}
