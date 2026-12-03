import { lstatSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import { policySource } from "../../__tests__/fixtures/policy.js";
import { captureLocalCandidate, openLocalFolder } from "../local-content-capture.js";
import { LocalContent } from "../local-content.js";

const DRIVE = "Z:\\";
const WORKSPACE = `${DRIVE}workspace`;
const FOLDER = `${WORKSPACE}\\review`;
const ALIAS = `${WORKSPACE}\\alias`;
const ENTRY = `${FOLDER}\\SKILL.md`;
const originalPlatform = process.platform;
let fixture: string;
let editDuringRead: (() => Promise<void>) | undefined;
const openWatches = new Set<string>();
let refuseWatch: boolean;
let pollPaths: string[];
let accessed: string[] | undefined;
let watchListeners: Map<string, (event: string, name: string | null) => void>;

function isFixturePath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith(DRIVE);
}

function fixturePath<T>(path: T): T | string {
  return isFixturePath(path) ? join(fixture, ...path.slice(DRIVE.length).split("\\")) : path;
}

function recordPath(path: unknown): void {
  if (typeof path === "string") accessed?.push(path);
}

function windowsLinkText(text: string): string {
  return text.startsWith(`${fixture}/`) ? `${DRIVE}${text.slice(fixture.length + 1).replaceAll("/", "\\")}` : text;
}

vi.mock("node:path", async original => {
  const actual = await original<typeof import("node:path")>();
  return {
    ...actual,
    basename: (path: string, suffix?: string) => (isFixturePath(path) ? win32 : actual).basename(path, suffix),
    dirname: (path: string) => (isFixturePath(path) ? win32 : actual).dirname(path),
    join: (...parts: string[]) => (isFixturePath(parts[0]) ? win32 : actual).join(...parts),
  };
});

vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...[path, options]: Parameters<typeof actual.lstatSync>) => {
      recordPath(path);
      return actual.lstatSync(fixturePath(path), options);
    },
    readlinkSync: (path: string) => windowsLinkText(actual.readlinkSync(fixturePath(path))),
    watch: (path: string, options: { persistent: boolean; recursive?: boolean }, listener: (event: string, name: string | null) => void) => {
      if (refuseWatch && isFixturePath(path)) throw new Error("Recursive watch unavailable");
      const mapped = fixturePath(path);
      const watcher = actual.watch(mapped, { ...options, encoding: "utf8" }, listener);
      if (isFixturePath(path)) {
        expect(options.recursive).toBe(true);
        openWatches.add(mapped);
        watchListeners.set(path, listener);
        const close = watcher.close.bind(watcher);
        watcher.close = () => {
          openWatches.delete(mapped);
          if (watchListeners.get(path) === listener) watchListeners.delete(path);
          close();
        };
      }
      return watcher;
    },
    watchFile: () => { throw new Error("Per-file polls are unavailable"); },
  };
});

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    lstat: (...[path, options]: Parameters<typeof actual.lstat>) => {
      recordPath(path);
      return actual.lstat(fixturePath(path), options);
    },
    readdir: (path: string) => {
      recordPath(path);
      return actual.readdir(fixturePath(path));
    },
    rename: async (from: string, to: string) => {
      const source = fixturePath(from);
      // Model a Windows rename denied by a directory watch below the renamed path.
      if ([...openWatches].some((path) => path.startsWith(`${source}${sep}`))) {
        throw Object.assign(new Error("Open descendant directory watch"), { code: "EPERM" });
      }
      await actual.rename(source, fixturePath(to));
    },
    readlink: async (path: string) => windowsLinkText(await actual.readlink(fixturePath(path))),
    open: async (path: string, flags: number) => {
      recordPath(path);
      const handle = await actual.open(fixturePath(path), flags);
      if (path === ENTRY && editDuringRead) await editDuringRead();
      return handle;
    },
  };
});

vi.mock("../../../main/windows-path-kind-launcher.js", async original => ({
  ...await original<typeof import("../../../main/windows-path-kind-launcher.js")>(),
  queryDosDevice: async () => "\\Device\\HarddiskVolume1",
  holdWindowsFolderWatchParent: async (path: string) => {
    if (!lstatSync(path).isDirectory()) throw new Error("Expected a directory");
    return { path, finish: async () => {}, close: async () => {} };
  },
  listWindowsFolder: async (path: string) => readdirSync(fixturePath(path)),
  statWindowsFolderEntry: async (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    return { dev: stat.dev, ino: stat.ino, size: Number(stat.size), executable: false,
      kind: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "directory" : "file" };
  },
  readWindowsFolderFile: async (path: string) => {
    if (path === ENTRY && editDuringRead) await editDuringRead();
    return fs.readFile(fixturePath(path));
  },
}));

vi.mock("../../../shared/windows-path-facts.js", async original => {
  const actual = await original<typeof import("../../../shared/windows-path-facts.js")>();
  const nodeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  function fact(path: string) {
    recordPath(path);
    const stat = nodeFs.lstatSync(fixturePath(path), { bigint: true });
    return { exists: true, directory: stat.isDirectory(), attributes: stat.isSymbolicLink() ? 0x400 : 16,
      reparseTag: stat.isSymbolicLink() ? 0xa0000003 : 0, changeTime: String(stat.ctimeNs),
      volumeSerial: String(stat.dev), fileId: String(stat.ino), volumeSerialNumber: String(stat.dev), fileIndex: String(stat.ino) };
  }
  return {
    ...actual,
    pinWindowsPaths: (paths: string[]) => paths.map(path => ({ ...fact(path), ancestors: [fact(DRIVE)] })),
    observeLocalWindowsPath: async (path: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      expect(isFixturePath(path)).toBe(true);
      pollPaths.push(path);
      const prefixes = [DRIVE];
      let current = DRIVE;
      for (const segment of path.slice(DRIVE.length).split("\\").filter(Boolean)) {
        current = win32.join(current, segment);
        prefixes.push(current);
      }
      let stopped: { exists: false | null } | undefined;
      const rows = prefixes.map((prefix) => {
        if (stopped) return stopped;
        try {
          const row = fact(prefix);
          if (row.reparseTag !== 0) stopped = { exists: null };
          return row;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          stopped = { exists: false };
          return stopped;
        }
      });
      return { ...rows.at(-1), ancestors: rows.slice(0, -1) };
    },
  };
});

function save(body: string) {
  return fs.writeFile(fixturePath(ENTRY), `---\nname: review\ndescription: Review code\n---\n${body}`);
}

function createRuntime(activity = createConversationActivityCoordinator()) {
  const home = join(fixture, "profile");
  return new LocalContent({
    activity, skills: new SkillStore({ userDir: join(home, "skills") }),
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), onPublished: () => {}, checkFiles: async () => {},
  });
}

describe.skipIf(originalPlatform === "win32")("local content on a Windows drive", () => {
  withSourceHostResources();

  beforeEach(async () => {
    refuseWatch = false;
    pollPaths = [];
    watchListeners = new Map();
    fixture = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ave-win-local-")));
    vi.stubEnv("AVE_HOME", join(fixture, "profile"));
    await fs.mkdir(fixturePath(FOLDER), { recursive: true });
    await save("First edit");
    setProcessPlatform("win32");
  });

  afterEach(async () => {
    vi.useRealTimers();
    setProcessPlatform(originalPlatform);
    vi.unstubAllEnvs();
    editDuringRead = undefined;
    accessed = undefined;
    await fs.rm(fixture, { recursive: true, force: true });
  });

  it.each(["new", "saved"])("reloads a junction with a %s alias registration", async registration => {
    await fs.symlink(fixturePath(FOLDER), fixturePath(ALIAS), "junction");
    const guide = join(FOLDER, "guide");
    await fs.mkdir(fixturePath(guide));
    await fs.writeFile(fixturePath(join(guide, "steps.md")), "Inside");
    await fs.symlink(fixturePath(guide), fixturePath(join(FOLDER, "references")), "junction");
    const home = join(fixture, "profile");
    const skills = new SkillStore({ userDir: join(home, "skills") });
    const runtime = new LocalContent({
      activity: createConversationActivityCoordinator(), skills,
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      policy: policySource(), onPublished: () => {},
      checkFiles: async (files) => {
        expect(files).toContainEqual(expect.objectContaining({ path: "references/steps.md", data: Buffer.from("Inside") }));
      },
    });
    try {
      if (registration === "new") {
        await runtime.add(ALIAS, "skills");
      } else {
        const stat = await fs.lstat(FOLDER, { bigint: true });
        const registry = join(home, "plugins");
        await fs.mkdir(registry, { recursive: true });
        await fs.writeFile(join(registry, "local-content.json"), JSON.stringify([{
          path: ALIAS, kind: "skills", physicalPath: FOLDER, identity: `${stat.dev}:${stat.ino}`, networkConsented: false,
        }]));
        await runtime.restore();
      }
      expect(runtime.list()).toMatchObject([{ path: ALIAS, candidates: ["review"] }]);
      const selector = skills.listCatalogSync()[0]?.name;
      if (!selector) throw new Error("Expected a restored skill");
      expect((await skills.load(selector))?.body).toBe("First edit");
      expect([...openWatches]).toEqual([fixturePath(WORKSPACE)]);
      await save("Other edit");
      await vi.waitFor(async () => expect((await skills.load(selector))?.body).toBe("Other edit"), { timeout: 5_000 });
      await fs.rename(FOLDER, `${FOLDER}-old`);
      expect(await skills.load(selector)).toBeNull();
      await fs.rename(`${FOLDER}-old`, FOLDER);
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("Other edit");
    } finally {
      runtime.close();
    }
  });

  it("renames and recreates an automatic root while monitoring nested content", async () => {
    const discovery = join(WORKSPACE, ".agents");
    const root = join(discovery, "skills");
    const nested = join(root, "review");
    await fs.mkdir(fixturePath(root), { recursive: true });
    await fs.rename(FOLDER, nested);
    const entry = join(nested, "SKILL.md");
    const saveNested = (body: string) =>
      fs.writeFile(fixturePath(entry), `---\nname: review\ndescription: Review code\n---\n${body}`);
    const home = join(fixture, "profile");
    const skills = new SkillStore({ userDir: join(home, "skills") });
    const runtime = new LocalContent({
      activity: createConversationActivityCoordinator(), skills,
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      policy: policySource(), onPublished: () => {}, checkFiles: async () => {},
    });
    try {
      await runtime.restore(discovery);
      const selector = skills.listCatalogSync()[0]?.name;
      if (!selector) throw new Error("Expected a discovered skill");
      expect((await skills.load(selector))?.body).toBe("First edit");

      await fs.rename(root, `${root}-old`);
      expect(await skills.load(selector)).toBeNull();
      await fs.mkdir(fixturePath(nested), { recursive: true });
      await saveNested("Replacement");
      await vi.waitFor(() => expect(runtime.list()).toContainEqual(expect.objectContaining({
        path: root, candidates: [], warning: expect.stringMatching(/identity changed/u),
      })), { timeout: 5_000 });
      expect(await skills.load(selector)).toBeNull();
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("Replacement");

      await fs.rename(discovery, `${discovery}-old`);
      expect(await skills.load(selector)).toBeNull();
      await fs.mkdir(fixturePath(nested), { recursive: true });
      await saveNested("Recreated");
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("Recreated");
      await fs.rm(fixturePath(root), { recursive: true });
      await vi.waitFor(() => expect(runtime.list()).toContainEqual(expect.objectContaining({
        path: root, candidates: [],
      })), { timeout: 5_000 });
      await fs.mkdir(fixturePath(nested), { recursive: true });
      await saveNested("After deletion");
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("After deletion");
    } finally {
      runtime.close();
    }
  });

  it("bounds shared fallback to directory probes for a large discovery root", async () => {
    refuseWatch = true;
    const roots = [join(WORKSPACE, "skills"), join(WORKSPACE, "more-skills")] as const;
    for (let index = 0; index < 20; index++) {
      const name = `skill-${index}`;
      const folder = join(roots[index % 2 === 0 ? 0 : 1], name);
      const references = join(folder, "references");
      await fs.mkdir(fixturePath(references), { recursive: true });
      await fs.writeFile(fixturePath(join(folder, "SKILL.md")), `---\nname: ${name}\ndescription: Review code\n---\nBody`);
      await Promise.all(Array.from({ length: 249 }, (_, file) =>
        fs.writeFile(fixturePath(join(references, `note-${file}.md`)), "Note")));
    }
    const runtime = createRuntime();
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (const root of roots) {
        const source = await runtime.add(root, "skills", { automatic: true });
        expect(source.candidates).toHaveLength(10);
      }
      expect(openWatches.size).toBe(0);
      const seen = new Set<string>();
      for (let second = 0; second < 5; second++) {
        pollPaths.length = 0;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(pollPaths.length).toBeGreaterThan(0);
        expect(pollPaths.reduce((total, path) => total + path.split("\\").length, 0)).toBeLessThanOrEqual(64);
        for (const path of pollPaths) {
          expect(path).not.toMatch(/\.md$/u);
          seen.add(path);
        }
      }
      expect(seen.size).toBe(42);
      for (const source of runtime.list()) await runtime.detach(source.id);
      pollPaths.length = 0;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pollPaths).toEqual([]);
    } finally {
      runtime.close();
    }
  }, 60_000);

  it("detects directory changes when the source has a drive-root parent", async () => {
    const runtime = createRuntime();
    const root = join(DRIVE, "skills");
    const nested = join(root, "review");
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await fs.mkdir(fixturePath(root));
      await runtime.add(root, "skills", { automatic: true });
      expect(openWatches.size).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pollPaths).toEqual([root]);
      await fs.rename(FOLDER, nested);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(runtime.list()[0]?.candidates).toEqual(["review"]));
    } finally {
      runtime.close();
    }
  });

  it("only marks dirty while busy and refuses a network junction at capture", async () => {
    const activity = createConversationActivityCoordinator();
    const runtime = createRuntime(activity);
    const discovery = join(WORKSPACE, ".agents");
    const root = join(discovery, "skills");
    await fs.mkdir(fixturePath(root), { recursive: true });
    await fs.rename(FOLDER, join(root, "review"));
    const { promise, resolve } = deferred<void>();
    try {
      await runtime.add(root, "skills", { automatic: true });
      const notify = watchListeners.get(discovery);
      if (!notify) throw new Error("Missing parent notification");
      const turn = activity.trackTurn(() => promise);
      await fs.rename(discovery, `${discovery}-old`);
      await fs.symlink("\\\\remote\\share", fixturePath(discovery), "junction");
      accessed = [];
      notify("change", "skills\\SKILL.md");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(accessed).toEqual([]);
      resolve();
      await turn;
      await vi.waitFor(() => expect(runtime.list()[0]?.warning).toMatch(/network location/u));
      expect(accessed).toContain(discovery);
      expect(accessed.some((path) => path.startsWith(`${discovery}\\`) || path.startsWith("\\\\remote"))).toBe(false);
      await vi.waitFor(() => expect(openWatches.size).toBe(0));
    } finally {
      resolve();
      runtime.close();
    }
  });

  it.each(["local", "network"])("stops fallback probes at an ancestor replaced by a %s junction", async (kind) => {
    refuseWatch = true;
    const discovery = join(WORKSPACE, ".agents");
    const root = join(discovery, "skills");
    const nested = join(root, "review");
    await fs.mkdir(fixturePath(root), { recursive: true });
    await fs.rename(FOLDER, nested);
    const activity = createConversationActivityCoordinator();
    const runtime = createRuntime(activity);
    const { promise, resolve } = deferred<void>();
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await runtime.add(root, "skills", { automatic: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pollPaths).toEqual([root, nested]);
      const turn = activity.trackTurn(() => promise);
      const moved = `${discovery}-old`;
      await fs.rename(discovery, moved);
      const target = kind === "local" ? fixturePath(moved) : "\\\\remote\\share";
      await fs.symlink(target, fixturePath(discovery), "junction");
      accessed = [];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pollPaths).toEqual([root, nested, root]);
      expect(accessed).toEqual([DRIVE, WORKSPACE, discovery]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(accessed).toEqual([DRIVE, WORKSPACE, discovery]);
      resolve();
      await turn;
      await vi.waitFor(() => expect(runtime.list()[0]?.warning).toMatch(/identity changed|network location/u));
      expect(runtime.list()[0]?.candidates).toEqual([]);
      expect(accessed.some((path) => path.startsWith(`${discovery}\\`) || path.startsWith("\\\\remote"))).toBe(false);
    } finally {
      resolve();
      runtime.close();
    }
  });

  it("rejects a hard-linked skill during capture", async () => {
    await fs.link(fixturePath(ENTRY), join(fixture, "duplicate.md"));
    await expect(captureLocalCandidate(await openLocalFolder(FOLDER), "skills")).rejects.toThrow(/hard-linked/u);
  });

  it("rejects a same-size edit during capture", async () => {
    await fs.utimes(fixturePath(ENTRY), 1, 1);
    editDuringRead = () => save("Other edit");
    await expect(captureLocalCandidate(await openLocalFolder(FOLDER), "skills")).rejects.toThrow(/File changed during capture/u);
  });
});
