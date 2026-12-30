import { lstatSync, readdirSync, type FSWatcher } from "node:fs";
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
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE } from "../../../plugins/public-contract.js";
import * as home from "../../../shared/ave-home.js";
import { PluginStudioStore } from "../../../studio/store.js";
import { policySource } from "../../__tests__/fixtures/policy.js";
import { captureLocalCandidate, openLocalFolder } from "../local-content-capture.js";
import { LocalContent } from "../local-content.js";

const { DRIVE, SUBST_DRIVE } = vi.hoisted(() => ({ DRIVE: "Z:\\", SUBST_DRIVE: "Y:\\" }));
const WORKSPACE = `${DRIVE}workspace`;
const FOLDER = `${WORKSPACE}\\review`;
const ALIAS = `${WORKSPACE}\\alias`;
const DISCOVERY = `${WORKSPACE}\\.agents`;
const PROFILE_DISCOVERY = `${DRIVE}profile-home\\.agents`;
const ENTRY = `${FOLDER}\\SKILL.md`;
const originalPlatform = process.platform;
let fixture: string;
let editDuringRead: (() => Promise<void>) | undefined;
const openWatches = new Map<string, Set<FSWatcher>>();
let accessed: string[] | undefined;

function isFixturePath(path: unknown): path is string {
  return typeof path === "string" && (path.startsWith(DRIVE) || path.startsWith(SUBST_DRIVE));
}

function fixturePath<T>(path: T): T | string {
  if (typeof path === "string" && path.startsWith(SUBST_DRIVE)) {
    return join(fixture, "workspace", ...path.slice(SUBST_DRIVE.length).split("\\"));
  }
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
    relative: (from: string, to: string) => (isFixturePath(from) && isFixturePath(to) ? win32 : actual).relative(from, to),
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
    realpathSync: (path: string, ...options: unknown[]) => {
      if (!isFixturePath(path)) return Reflect.apply(actual.realpathSync, undefined, [path, ...options]);
      return windowsLinkText(actual.realpathSync(fixturePath(path)));
    },
    watch: (path: string, options: { persistent: boolean; recursive?: boolean }, listener: (event: string, name: string | null) => void) => {
      const watcher = actual.watch(fixturePath(path), { ...options, encoding: "utf8" }, listener);
      if (isFixturePath(path)) {
        const watchers = openWatches.get(path) ?? new Set();
        watchers.add(watcher);
        openWatches.set(path, watchers);
        const close = watcher.close.bind(watcher);
        watcher.close = () => {
          watchers.delete(watcher);
          if (!watchers.size) openWatches.delete(path);
          close();
        };
      }
      return watcher;
    },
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
    readdir: ((path, ...options) => {
      recordPath(path);
      return Reflect.apply(actual.readdir, undefined, [fixturePath(path), ...options]);
    }) as typeof fs.readdir,
    rename: async (from: string, to: string) => {
      const source = fixturePath(from);
      // Model a Windows rename denied by a watch on the folder or a descendant.
      for (const path of openWatches.keys()) {
        const watched = fixturePath(path);
        if (watched === source || watched.startsWith(source + sep)) {
          throw Object.assign(new Error("Open directory watch"), { code: "EPERM" });
        }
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

vi.mock("../../../main/windows-paths/path-kind-launcher.js", async original => ({
  ...await original<typeof import("../../../main/windows-paths/path-kind-launcher.js")>(),
  queryDosDevice: async (drive: string) => drive === SUBST_DRIVE.slice(0, 2) ? `\\??\\${WORKSPACE}` : "\\Device\\HarddiskVolume1",
}));

vi.mock("../../../main/windows-folder-capture.js", () => ({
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
    pinWindowsPathForRead: async (path: string) => ({ ...fact(path), ancestors: [fact(DRIVE)] }),
    pinWindowsPaths: (paths: string[]) => paths.map(path => ({ ...fact(path), ancestors: [fact(DRIVE)] })),
  };
});

function save(body: string) {
  return fs.writeFile(fixturePath(ENTRY), `---\nname: review\ndescription: Review code\n---\n${body}`);
}

function createRuntime(activity = createConversationActivityCoordinator(), skills = new SkillStore({ userDir: join(fixture, "profile", "skills") }), onPublished = () => {}) {
  const home = join(fixture, "profile");
  return new LocalContent({
    activity, skills,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), onPublished, checkFiles: async () => {},
    workspaceAllowed: (path) => path === WORKSPACE,
  });
}

describe.skipIf(originalPlatform === "win32")("local content on a Windows drive", () => {
  withSourceHostResources();

  beforeEach(async () => {
    fixture = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ave-win-local-")));
    vi.stubEnv("AVE_HOME", join(fixture, "profile"));
    await fs.mkdir(fixturePath(FOLDER), { recursive: true });
    await save("First edit");
    setProcessPlatform("win32");
  });

  afterEach(async () => {
    setProcessPlatform(originalPlatform);
    vi.unstubAllEnvs();
    editDuringRead = undefined;
    accessed = undefined;
    await fs.rm(fixture, { recursive: true, force: true });
    expect(openWatches.size).toBe(0);
  });

  it("captures a discovered extension through a contained junction and removes it on reload", async () => {
    const plugins = `${DISCOVERY}\\plugins`;
    const extension = `${plugins}\\sample-build`;
    const output = `${extension}\\output`;
    await fs.mkdir(fixturePath(output), { recursive: true });
    await fs.writeFile(fixturePath(`${extension}\\plugin.json`), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "sample-build", version: "1.0.0", description: "Sample build",
      extensions: { [AVE_EXTENSION_NAMESPACE]: { displayName: "Sample Build", entry: "dist/main.js", tools: [] } },
    }));
    await fs.writeFile(fixturePath(`${output}\\main.js`), "export default function createPlugin() {}");
    await fs.symlink(fixturePath(output), fixturePath(`${extension}\\dist`), "junction");
    const runtime = createRuntime();
    try {
      const linked = await runtime.add(plugins, "plugins", { workspace: WORKSPACE, automatic: true });
      expect(linked).toMatchObject({ candidates: ["sample-build"], scope: "project", reviews: [] });
      expect(linked.warning).toContain("linked extension activation is unavailable");
      expect(runtime.list()).toEqual([]);
      await fs.rm(fixturePath(extension), { recursive: true });
      const [source] = await runtime.reload(WORKSPACE);
      expect(source?.candidates).toEqual([]);
    } finally {
      runtime.close();
    }
  });

  it("captures contained links and omits escaping links in a registered Studio draft", async () => {
    const aveHome = vi.spyOn(home, "aveHome").mockReturnValue(WORKSPACE);
    const draft = `${WORKSPACE}\\draft`;
    const server = `${draft}\\server`;
    try {
      await fs.mkdir(fixturePath(server), { recursive: true });
      await fs.writeFile(fixturePath(`${draft}\\plugin.json`), JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_URL, name: "draft-fixture", version: "1.0.0", description: "Notes",
      }));
      await fs.writeFile(fixturePath(`${server}\\notes.md`), "draft notes");
      await fs.writeFile(fixturePath(`${WORKSPACE}\\outside.txt`), "outside the draft");
      await fs.symlink("notes.md", fixturePath(`${server}\\alias.md`));
      await fs.symlink("../../outside.txt", fixturePath(`${server}\\escape.txt`));
      const capture = await captureLocalCandidate(await openLocalFolder(draft, { studio: true }), "plugins");
      expect(capture?.kind).toBe("plugin");
      if (capture?.kind !== "plugin") throw new Error("Studio draft was not captured");
      const files = capture.record.installFiles();
      expect(files.find(file => file.path === "server/alias.md")?.data.toString()).toBe("draft notes");
      expect(files.some(file => file.path === "server/escape.txt")).toBe(false);
    } finally {
      aveHome.mockRestore();
    }
  });

  it("checks the completed Studio write on the ordinary route and refuses a linked draft record", async () => {
    const store = new PluginStudioStore();
    vi.spyOn(store, "localPackagePath").mockReturnValue(`${FOLDER}\\package`);
    const record = fixturePath(`${FOLDER}\\draft.json`);
    const createdAt = new Date(0).toISOString();
    const draft = { version: 1, name: "review", createdAt, updatedAt: createdAt, parts: [], diagnostics: [], pendingHooks: [] };
    await fs.writeFile(record, JSON.stringify(draft));
    const check = await store.bindCompletedWrite("review");
    await expect(check()).resolves.toBeUndefined();
    await fs.writeFile(record, JSON.stringify({ ...draft, sharedAt: "2026-01-01T00:00:00Z" }));
    await expect(check()).rejects.toThrow("Studio draft changed during local capture");
    await fs.rename(record, fixturePath(`${FOLDER}\\other.json`));
    await fs.symlink("other.json", record);
    await expect(store.bindCompletedWrite("review")).rejects.toThrow("Symbolic link in package");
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
      expect([...openWatches.keys()]).toEqual([FOLDER]);
      await save("Other edit");
      await vi.waitFor(async () => expect((await skills.load(selector))?.body).toBe("Other edit"), { timeout: 5_000 });
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("Other edit");
    } finally {
      runtime.close();
    }
  });

  it("renames, deletes and recreates content inside an automatic root while watched", async () => {
    const discovery = DISCOVERY;
    const root = join(discovery, "skills");
    const nested = join(root, "review");
    await fs.mkdir(fixturePath(root), { recursive: true });
    await fs.rename(FOLDER, nested);
    const home = join(fixture, "profile");
    const skills = new SkillStore({ userDir: join(home, "skills") });
    const runtime = createRuntime(undefined, skills);
    try {
      await runtime.restore(discovery);
      const selector = skills.listCatalogSync()[0]?.name;
      if (!selector) throw new Error("Expected a discovered skill");
      expect((await skills.load(selector))?.body).toBe("First edit");
      expect([...openWatches.keys()]).toEqual([root]);

      const moved = join(root, "moved");
      await fs.rename(nested, moved);
      expect(await skills.load(selector)).toBeNull();
      await fs.writeFile(fixturePath(join(moved, "SKILL.md")), "---\nname: moved\ndescription: Review code\n---\nMoved");
      await vi.waitFor(() => expect(runtime.list()[0]?.candidates).toEqual(["moved"]), { timeout: 5_000 });
      await fs.rm(fixturePath(moved), { recursive: true });
      await vi.waitFor(() => expect(runtime.list()[0]?.candidates).toEqual([]), { timeout: 5_000 });
      await fs.mkdir(fixturePath(nested));
      await fs.writeFile(fixturePath(join(nested, "SKILL.md")), "---\nname: review\ndescription: Review code\n---\nRecreated");
      await vi.waitFor(async () => expect((await skills.load(selector))?.body).toBe("Recreated"), { timeout: 5_000 });
      expect([...openWatches.keys()]).toEqual([root]);
    } finally {
      runtime.close();
    }
  });

  it("shares the physical root watcher and releases it when the last source is unlinked", async () => {
    const runtime = createRuntime();
    await fs.symlink(fixturePath(FOLDER), fixturePath(ALIAS), "junction");
    try {
      const linked = await runtime.add(FOLDER, "skills");
      const alias = await runtime.add(ALIAS, "skills");
      expect([...openWatches.keys()]).toEqual([FOLDER]);
      expect(openWatches.get(FOLDER)?.size).toBe(1);
      const moved = `${FOLDER}-old`;
      await expect(fs.rename(FOLDER, moved)).rejects.toMatchObject({ code: "EPERM" });

      await runtime.detach(linked.id);
      expect(openWatches.get(FOLDER)?.size).toBe(1);
      await runtime.detach(alias.id);
      expect(openWatches.size).toBe(0);
      await fs.rename(FOLDER, moved);
      await fs.mkdir(fixturePath(FOLDER));
      await save("Replacement");
      expect((await runtime.add(ALIAS, "skills")).candidates).toEqual(["review"]);
      expect(openWatches.get(FOLDER)?.size).toBe(1);
    } finally {
      runtime.close();
    }
  });

  it("keeps watching a linked root after a parse failure and picks up the corrected save", async () => {
    const skills = new SkillStore({ userDir: join(fixture, "profile", "skills") });
    const runtime = createRuntime(undefined, skills);
    try {
      await runtime.add(FOLDER, "skills");
      const watcher = [...openWatches.get(FOLDER) ?? []][0];
      expect(watcher).toBeDefined();
      await fs.writeFile(fixturePath(ENTRY), "Invalid frontmatter");
      await vi.waitFor(() => expect(runtime.list()[0]?.warning).toMatch(/Invalid portable skill/u));
      expect([...openWatches.get(FOLDER) ?? []]).toEqual([watcher]);

      await save("Corrected edit");
      await vi.waitFor(async () => {
        expect(runtime.list()[0]?.warning).toBeUndefined();
        const selector = skills.listCatalogSync()[0]?.name;
        if (!selector) throw new Error("Expected a recovered skill");
        expect((await skills.load(selector))?.body).toBe("Corrected edit");
      }, { timeout: 5_000 });
      expect([...openWatches.get(FOLDER) ?? []]).toEqual([watcher]);
    } finally {
      runtime.close();
    }
  });

  it.each(["local", "network"])("defers capture while busy and rejects a root redirected to a %s junction", async (kind) => {
    const activity = createConversationActivityCoordinator();
    const runtime = createRuntime(activity);
    const discovery = join(WORKSPACE, ".agents");
    const root = join(discovery, "skills");
    await fs.mkdir(fixturePath(root), { recursive: true });
    await fs.rename(FOLDER, join(root, "review"));
    await fs.symlink(fixturePath(discovery), fixturePath(ALIAS), "junction");
    const selected = join(ALIAS, "skills");
    const moved = join(WORKSPACE, "replacement");
    await fs.mkdir(fixturePath(join(moved, "skills")), { recursive: true });
    const { promise, resolve } = deferred<void>();
    try {
      await runtime.add(selected, "skills");
      expect([...openWatches.keys()]).toEqual([root]);
      const turn = activity.trackTurn(() => promise);
      await fs.unlink(fixturePath(ALIAS));
      const target = kind === "local" ? fixturePath(moved) : "\\\\remote\\share";
      await fs.symlink(target, fixturePath(ALIAS), "junction");
      accessed = [];
      const watcher = [...openWatches.get(root) ?? []][0];
      if (!watcher) throw new Error("Missing root watcher");
      watcher.emit("change", "change", "review\\SKILL.md");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(accessed).toEqual([]);
      resolve();
      await turn;
      await vi.waitFor(() => expect(runtime.list()[0]?.warning).toMatch(/identity changed|network location/u));
      expect(runtime.list()[0]?.candidates).toEqual([]);
      expect(accessed).toContain(ALIAS);
      expect(accessed.some((path) => path.startsWith("\\\\remote") || path.endsWith("SKILL.md"))).toBe(false);
      expect(openWatches.size).toBe(0);
    } finally {
      resolve();
      runtime.close();
    }
  });

  it("shares a root watcher across drive spellings and unlinks each source independently", async () => {
    const runtime = createRuntime();
    const alternate = join(SUBST_DRIVE, "review");
    try {
      const direct = await openLocalFolder(FOLDER);
      const viaSubst = await openLocalFolder(alternate);
      expect([viaSubst.root.dev, viaSubst.root.ino]).toEqual([direct.root.dev, direct.root.ino]);
      const linked = await runtime.add(FOLDER, "skills");
      const alias = await runtime.add(alternate, "skills");
      expect(runtime.list()).toMatchObject([
        { path: FOLDER, candidates: ["review"] },
        { path: alternate, candidates: ["review"] },
      ]);
      expect([...openWatches.keys()]).toEqual([FOLDER]);
      expect(openWatches.get(FOLDER)?.size).toBe(1);

      await runtime.detach(linked.id);
      expect(runtime.list()).toMatchObject([{ path: alternate, candidates: ["review"] }]);
      expect(openWatches.get(FOLDER)?.size).toBe(1);
      await runtime.detach(alias.id);
      expect(openWatches.size).toBe(0);
    } finally {
      runtime.close();
    }
  });

  it("keeps the profile discovery parent movable with both roots absent", async () => {
    const runtime = createRuntime();
    try {
      await fs.mkdir(fixturePath(PROFILE_DISCOVERY), { recursive: true });
      await runtime.restore(PROFILE_DISCOVERY);
      await fs.rename(PROFILE_DISCOVERY, `${PROFILE_DISCOVERY}-moved`);
      expect(openWatches.size).toBe(0);
    } finally {
      runtime.close();
    }
  });

  it.each(["idle", "reload"] as const)("checks a redirected discovery parent before probing its missing roots at %s", async (trigger) => {
    const activity = createConversationActivityCoordinator();
    const runtime = createRuntime(activity);
    try {
      await fs.mkdir(fixturePath(PROFILE_DISCOVERY), { recursive: true });
      await runtime.restore(PROFILE_DISCOVERY);
      await fs.rename(PROFILE_DISCOVERY, `${PROFILE_DISCOVERY}-moved`);
      await fs.symlink("\\\\remote\\share", fixturePath(PROFILE_DISCOVERY), "junction");
      accessed = [];

      if (trigger === "idle") await activity.trackTurn(async () => {});
      else await runtime.reload();
      await vi.waitFor(() => {
        expect(accessed).not.toContain(join(PROFILE_DISCOVERY, "skills"));
        expect(accessed).not.toContain(join(PROFILE_DISCOVERY, "plugins"));
        expect(runtime.list().map((source) => source.warning)).toEqual([
          expect.stringMatching(/network location/u), expect.stringMatching(/network location/u),
        ]);
      });
      expect(accessed.some((path) => path.startsWith("\\\\remote"))).toBe(false);
      expect(openWatches.size).toBe(0);
    } finally {
      runtime.close();
    }
  });

  it("publishes idle discovery only when a missing root is admitted", async () => {
    const activity = createConversationActivityCoordinator();
    const onPublished = vi.fn();
    const runtime = createRuntime(activity, undefined, onPublished);
    const finishIdleTurn = async () => {
      await activity.trackTurn(async () => {});
      // biome-ignore lint/complexity/useLiteralKeys: Wait for idle work without exposing the private queue.
      await runtime["tail"];
    };
    try {
      await fs.mkdir(fixturePath(PROFILE_DISCOVERY), { recursive: true });
      await runtime.restore(PROFILE_DISCOVERY);
      onPublished.mockClear();

      await finishIdleTurn();
      await finishIdleTurn();
      expect(onPublished).not.toHaveBeenCalled();

      const root = join(PROFILE_DISCOVERY, "skills");
      await fs.mkdir(fixturePath(root));
      await finishIdleTurn();
      expect([...openWatches.keys()]).toEqual([root]);
      expect(onPublished).toHaveBeenCalledTimes(1);
    } finally {
      runtime.close();
    }
  });

  it.each(["idle", "reload"] as const)("discovers new profile and project roots at %s", async (trigger) => {
    const activity = createConversationActivityCoordinator();
    const runtime = createRuntime(activity);
    const parents = [PROFILE_DISCOVERY, DISCOVERY];
    const roots = parents.map((parent) => join(parent, "skills"));
    try {
      for (const parent of parents) await fs.mkdir(fixturePath(parent), { recursive: true });
      await runtime.restore(PROFILE_DISCOVERY);
      for (const kind of ["skills", "plugins"] as const) {
        await runtime.add(join(DISCOVERY, kind), kind, { workspace: WORKSPACE, automatic: true });
      }
      const missingRoots = parents.flatMap((parent) => ["skills", "plugins"].map((kind) => join(parent, kind)));
      accessed = [];
      await activity.trackTurn(async () => {});
      await vi.waitFor(() => expect(accessed?.filter((path) => missingRoots.includes(path))).toEqual(missingRoots));
      accessed = undefined;

      for (const root of roots) {
        const skill = join(root, "review");
        await fs.mkdir(fixturePath(skill), { recursive: true });
        await fs.writeFile(fixturePath(join(skill, "SKILL.md")), "---\nname: review\ndescription: Review code\n---\nFirst save");
      }
      if (trigger === "idle") await activity.trackTurn(async () => {});
      else await runtime.reload(WORKSPACE);
      await vi.waitFor(() => {
        const sources = runtime.list(WORKSPACE).filter((source) => roots.includes(source.path));
        expect(sources.map((source) => source.candidates)).toEqual([["review"], ["review"]]);
        expect([...openWatches.keys()]).toEqual(roots);
      }, { timeout: 2500 });
    } finally {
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
