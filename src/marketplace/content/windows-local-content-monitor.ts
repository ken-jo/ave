import { watch, type FSWatcher } from "node:fs";
import { win32 } from "node:path";
import { holdWindowsFolderWatchParent } from "../../main/windows-path-kind-launcher.js";
import { admitWindowsReparse, observeLocalWindowsPath, windowsPathKey } from "../../shared/windows-path-facts.js";
import type { FolderRoot } from "../net/source-input.js";
import type { FolderIdentity } from "../sources/folder-fs.js";

const POLL_INTERVAL_MS = 1_000;
const POLL_COMPONENTS_PER_TICK = 64;

export interface WindowsLocalContentTarget {
  path: string;
  parent?: string;
  root?: FolderRoot;
  directories?: ReadonlyMap<string, FolderIdentity>;
  studio?: boolean;
  missing?: boolean;
}

interface ParentWatch {
  targets: Map<string, Set<string>>;
  watcher?: FSWatcher;
}

interface DirectoryPoll {
  sourceId: string;
  path: string;
  target: WindowsLocalContentTarget;
  expected?: FolderIdentity;
  cost: number;
  stamp?: string;
}

const contains = (parent: string, path: string) => path === parent || path.startsWith(`${parent}\\`);

async function pollDirectory({ path, target, expected }: DirectoryPoll, signal: AbortSignal): Promise<string | undefined> {
  // A relative native lstat walk opens only a proved local volume. It stops at
  // any reparse point, even when an ancestor or the drive mapping changed.
  const facts = await observeLocalWindowsPath(path, signal);
  if (facts.exists === false && target.missing) return "missing";
  if (expected) {
    if (admitWindowsReparse(facts) !== true || !facts.directory) return;
    const matches = (row: typeof facts.ancestors[number] | undefined, identity: FolderIdentity) => {
      const dev = target.studio ? row?.volumeSerial : row?.volumeSerialNumber;
      const ino = target.studio ? row?.fileId : row?.fileIndex;
      return dev != null && ino != null && BigInt(dev) === identity.dev && BigInt(ino) === identity.ino;
    };
    if (!matches(facts, expected)) return;
    const root = target.root;
    const components = [...facts.ancestors, facts];
    if (root && ![...root.ancestors, root].every((identity, i) => matches(components[i], identity))) return;
  }
  return [...facts.ancestors, facts].map(({ exists, volumeSerial, fileId, reparseTag, changeTime }, index) =>
    [exists, volumeSerial, fileId, reparseTag, reparseTag || index === facts.ancestors.length ? changeTime : ""].join(":")).join("/");
}

export class WindowsLocalContentMonitor {
  private readonly parents = new Map<string, ParentWatch>();
  private polls: DirectoryPoll[] = [];
  private cursor = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private polling?: AbortController;
  private closed = false;

  constructor(private readonly markDirty: (sourceId: string) => void, private readonly allows: (path: string) => boolean) {}

  async update(
    sources: ReadonlyMap<string, readonly WindowsLocalContentTarget[]>, movablePaths: readonly string[], reopen: boolean,
  ): Promise<void> {
    if (this.closed) return;
    const movable = movablePaths.map(windowsPathKey);
    const wanted = new Map<string, { path: string; entry: ParentWatch }>();
    const fallbacks: Array<{ sourceId: string; target: WindowsLocalContentTarget; entry?: ParentWatch }> = [];
    for (const [sourceId, targets] of sources) for (const target of targets) {
      if (!this.allows(target.path)) continue;
      const path = target.parent ?? win32.dirname(target.path);
      const key = windowsPathKey(path);
      const root = windowsPathKey(win32.parse(path).root);
      const [name] = win32.relative(path, target.path).toLowerCase().split("\\", 1);
      if (!name || key === root || !/^[a-z]:\\/iu.test(path) || movable.some((item) => contains(item, key)) || !this.allows(path)) {
        fallbacks.push({ sourceId, target });
        continue;
      }
      let parent = wanted.get(key);
      if (!parent) {
        const entry = (!reopen && this.parents.get(key)) || { targets: new Map<string, Set<string>>() };
        entry.targets.clear();
        parent = { path, entry };
        wanted.set(key, parent);
      }
      const names = parent.entry.targets.get(sourceId) ?? new Set<string>();
      names.add(name);
      parent.entry.targets.set(sourceId, names);
      fallbacks.push({ sourceId, target, entry: parent.entry });
    }
    for (const [key, entry] of this.parents) if (reopen || !wanted.has(key)) {
      entry.watcher?.close();
      this.parents.delete(key);
    }
    for (const [key, { path, entry }] of wanted) {
      for (const sourceId of entry.targets.keys()) if (!sources.has(sourceId)) entry.targets.delete(sourceId);
      if (this.closed || !entry.targets.size) continue;
      if (!this.parents.has(key)) {
        this.parents.set(key, entry);
        await this.openParent(path, entry);
      }
    }
    if (this.closed) return;
    const previousPolls = new Map(this.polls.map((entry) => [`${entry.sourceId}\0${entry.path}`, entry]));
    this.polls = [];
    for (const { sourceId, target, entry } of fallbacks) {
      if (entry?.watcher || (entry && !entry.targets.has(sourceId)) || !sources.has(sourceId)) continue;
      for (const [path, expected] of target.directories ?? [[target.path, undefined]] as const) {
        // Charge even the ancestor probes against the shared budget.
        if (!/^[a-z]:\\/iu.test(path)) continue;
        const cost = path.split("\\").length;
        if (cost > POLL_COMPONENTS_PER_TICK) continue;
        const previous = previousPolls.get(`${sourceId}\0${path}`);
        const stamp = previous?.target === target ? previous.stamp : target.missing ? "missing" : undefined;
        this.polls.push({ sourceId, path, target, expected, cost, stamp });
      }
    }
    this.cursor %= Math.max(1, this.polls.length);
    this.updateTimer();
  }

  private async openParent(path: string, entry: ParentWatch): Promise<void> {
    let watcher: FSWatcher | undefined;
    try {
      // Keep the local, non-reparse parent pinned through the pathname open.
      const held = await holdWindowsFolderWatchParent(path);
      try {
        if (this.closed || !entry.targets.size || !this.allows(path)) return;
        watcher = watch(held.path, { recursive: true, persistent: false }, (_event, filename) => {
          const name = filename?.split(/[\\/]/u)[0]?.toLowerCase();
          for (const [sourceId, names] of entry.targets) if (!name || names.has(name)) this.markDirty(sourceId);
        });
        watcher.on("error", () => {
          watcher?.close();
          entry.watcher = undefined;
          for (const sourceId of entry.targets.keys()) this.markDirty(sourceId);
        });
        entry.watcher = watcher;
        await held.finish();
      } finally {
        await held.close();
      }
    } catch {
      watcher?.close();
      entry.watcher = undefined;
    }
  }

  private updateTimer(): void {
    if (this.polls.length && !this.timer && !this.polling) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        const controller = new AbortController();
        this.polling = controller;
        void this.poll(controller.signal).finally(() => {
          this.polling = undefined;
          this.updateTimer();
        });
      }, POLL_INTERVAL_MS);
      this.timer.unref();
    } else if (!this.polls.length) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private async poll(signal: AbortSignal): Promise<void> {
    const polls = this.polls;
    let budget = POLL_COMPONENTS_PER_TICK;
    for (let count = polls.length; count > 0; count--) {
      const entry = polls[this.cursor];
      if (!entry || entry.cost > budget) break;
      budget -= entry.cost;
      this.cursor = (this.cursor + 1) % polls.length;
      let stamp: string | undefined;
      try {
        if (this.allows(entry.path)) stamp = await pollDirectory(entry, signal);
      } catch {
        // An unavailable path needs readmission before any further observation.
      }
      if (polls !== this.polls || signal.aborted) return;
      if (stamp === undefined || (entry.stamp !== undefined && entry.stamp !== stamp)) {
        this.remove(entry.sourceId);
        this.markDirty(entry.sourceId);
        break;
      }
      entry.stamp = stamp;
    }
  }

  remove(sourceId: string): void {
    for (const [key, entry] of this.parents) {
      entry.targets.delete(sourceId);
      if (!entry.targets.size) {
        entry.watcher?.close();
        this.parents.delete(key);
      }
    }
    this.polls = this.polls.filter((entry) => entry.sourceId !== sourceId);
    this.cursor %= Math.max(1, this.polls.length);
    this.updateTimer();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.polling?.abort();
    this.polls = [];
    for (const { watcher } of this.parents.values()) watcher?.close();
    this.parents.clear();
  }
}
