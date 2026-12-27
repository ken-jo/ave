import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, closeSync, fstatSync, lstatSync, readSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { openFeatureNamespace, writeNewNamespaceFile } from "../../main/storage/feature-namespace.js";
import { bindAveHomeFiles, openReadOnlyFileSync } from "../../shared/ave-home-authority.js";
import type { ContentFile } from "./kinds.js";
import { removeMarketplacePath } from "./removal.js";

const GENERATIONS = "local-generations";
const CACHE = openFeatureNamespace("runtime", undefined, { role: "authority" });

export interface LocalGeneration {
  dir: string;
  generationId: string;
  componentDir(key: string): string;
  componentFiles(key: string): readonly string[];
  verify(): void;
  discard(isUnreachable: () => boolean): Promise<void>;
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
  const members = new Map<string, { length: number; digest: string; dev: bigint; ino: bigint }>();
  const isSameDirectory = (current: BigIntStats | undefined) =>
    current?.isDirectory() === true && current.dev === root.dev && current.ino === root.ino;
  const discard = async (isUnreachable: () => boolean) => {
    const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!current || !isUnreachable()) return;
    if (!isSameDirectory(current)) throw new Error("Local generation moved before cleanup");
    await unseal(dir);
    await removeMarketplacePath(dir, () => isUnreachable() && isSameDirectory(lstatSync(dir, { bigint: true, throwIfNoEntry: false })));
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
        await writeNewNamespaceFile(CACHE, `${slot}/${root}/${file.path}`, file.data);
        await bindAveHomeFiles(path).chmod(path, 0o500);
        const { dev, ino } = lstatSync(path, { bigint: true });
        members.set(path, { length: file.data.length, digest: createHash("sha256").update(file.data).digest("hex"), dev, ino });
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
    const sealedDirectories = new Map<string, BigIntStats>();
    for (const path of directories) {
      await bindAveHomeFiles(path).chmod(path, 0o500);
      sealedDirectories.set(path, lstatSync(path, { bigint: true }));
    }

    const verify = () => {
      const current = lstatSync(dir, { bigint: true });
      if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) throw new Error("Local generation identity changed");
      let seen = 0;
      let directoriesSeen = 0;
      const visit = (parent: string) => {
        const sealed = sealedDirectories.get(parent);
        const current = lstatSync(parent, { bigint: true });
        if (!sealed || !current.isDirectory() || current.dev !== sealed.dev || current.ino !== sealed.ino) {
          throw new Error("Local generation directory identity changed");
        }
        directoriesSeen += 1;
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
          const path = join(parent, entry.name);
          if (entry.isDirectory() && directories.has(path)) {
            visit(path);
            continue;
          }
          const expected = members.get(path);
          if (!entry.isFile() || !expected) throw new Error("Local generation contains an unexpected member");
          const before = lstatSync(path, { bigint: true });
          const fd = openReadOnlyFileSync(path, process.platform === "win32" ? undefined : { noFollow: true });
          try {
            const opened = fstatSync(fd, { bigint: true });
            if (!before.isFile() || !opened.isFile() || opened.nlink !== 1n || opened.size !== BigInt(expected.length)
              || opened.dev !== before.dev || opened.ino !== before.ino
              || opened.dev !== expected.dev || opened.ino !== expected.ino) throw new Error("Local generation file identity changed");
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
      if (seen !== members.size || directoriesSeen !== sealedDirectories.size) throw new Error("Local generation is incomplete");
    };
    verify();
    const componentDir = (key: string): string => {
      const path = componentRoots.get(key);
      if (!path) throw new Error("Local component is absent from the sealed generation");
      return path;
    };
    const filesForComponent = (key: string): readonly string[] => {
      // Use only staged members. The separator keeps component-1 distinct from component-10.
      const prefix = componentDir(key) + sep;
      const paths: string[] = [];
      for (const path of members.keys()) if (path.startsWith(prefix)) paths.push(path);
      return Object.freeze(paths);
    };
    return { dir: payload, generationId, componentDir, componentFiles: filesForComponent, verify, discard };
  } catch (error) {
    try { await discard(() => true); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Local generation staging and cleanup failed");
    }
    throw error;
  }
}
