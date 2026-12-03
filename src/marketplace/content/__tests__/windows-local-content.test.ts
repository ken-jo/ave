import { lstatSync, readdirSync, type WatchFileOptions } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const FOLDER = `${DRIVE}review`;
const ALIAS = `${DRIVE}alias`;
const ENTRY = `${FOLDER}\\SKILL.md`;
const originalPlatform = process.platform;
let fixture: string;
let editDuringRead: (() => Promise<void>) | undefined;
const openWatches = new Set<string>();

function isFixturePath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith(DRIVE);
}

function fixturePath<T>(path: T): T | string {
  return isFixturePath(path) ? join(fixture, ...path.slice(DRIVE.length).split("\\")) : path;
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
    lstatSync: (...[path, options]: Parameters<typeof actual.lstatSync>) => actual.lstatSync(fixturePath(path), options),
    readlinkSync: (path: string) => windowsLinkText(actual.readlinkSync(fixturePath(path))),
    watch: (path: string, options: { persistent: boolean }, listener: () => void) => {
      const mapped = fixturePath(path);
      const watcher = actual.watch(mapped, options, listener);
      if (isFixturePath(path)) {
        openWatches.add(mapped);
        watcher.once("close", () => openWatches.delete(mapped));
      }
      return watcher;
    },
    watchFile: (path: string, options: WatchFileOptions & { bigint?: false }, listener: () => void) =>
      actual.watchFile(fixturePath(path), options, listener),
    unwatchFile: (path: string, listener: () => void) =>
      actual.unwatchFile(fixturePath(path), listener),
  };
});

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    lstat: (...[path, options]: Parameters<typeof actual.lstat>) => actual.lstat(fixturePath(path), options),
    readdir: (path: string) => actual.readdir(fixturePath(path)),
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
      const handle = await actual.open(fixturePath(path), flags);
      if (path === ENTRY && editDuringRead) await editDuringRead();
      return handle;
    },
  };
});

vi.mock("../../../main/windows-path-kind-launcher.js", async original => ({
  ...await original<typeof import("../../../main/windows-path-kind-launcher.js")>(),
  queryDosDevice: async () => "\\Device\\HarddiskVolume1",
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
  function fact(path: string) {
    const stat = lstatSync(path, { bigint: true });
    return { exists: true, directory: stat.isDirectory(), attributes: 16, reparseTag: 0,
      volumeSerial: String(stat.dev), fileId: String(stat.ino), volumeSerialNumber: String(stat.dev), fileIndex: String(stat.ino) };
  }
  return {
    ...actual,
    pinWindowsPaths: (paths: string[]) => paths.map(path => ({ ...fact(path), ancestors: [fact(DRIVE)] })),
  };
});

function save(body: string) {
  return fs.writeFile(fixturePath(ENTRY), `---\nname: review\ndescription: Review code\n---\n${body}`);
}

describe.skipIf(originalPlatform === "win32")("local content on a Windows drive", () => {
  withSourceHostResources();

  beforeEach(async () => {
    fixture = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "ave-win-local-")));
    vi.stubEnv("AVE_HOME", join(fixture, "profile"));
    await fs.mkdir(fixturePath(FOLDER));
    await save("First edit");
    setProcessPlatform("win32");
  });

  afterEach(async () => {
    setProcessPlatform(originalPlatform);
    vi.unstubAllEnvs();
    editDuringRead = undefined;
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
    const discovery = `${DRIVE}.agents`;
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
