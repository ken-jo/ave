import { lstatSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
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
  };
});

vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof fs>();
  return {
    ...actual,
    lstat: (...[path, options]: Parameters<typeof actual.lstat>) => actual.lstat(fixturePath(path), options),
    readdir: (path: string) => actual.readdir(fixturePath(path)),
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
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("Other edit");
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
