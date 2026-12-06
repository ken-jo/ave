import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import type { ElectronApplication, Page } from "playwright";
import { expect } from "@playwright/test";
import { startScriptedModel, type ScriptedModel } from "./scripted-model.js";
import { buildLlmSettings, launchSeededElectron, setWindowSize, teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

export const UNICODE_FILE = "한글-파일.md";
export const UNICODE_MARKER = "unicode-file-content-marker 한글 본문";
export const LONG_MARKER = "long-path-file-content-marker";
export const SOURCE_MARKER = "source-file-content-marker";
const LONG_PATH_LENGTH = 460;

export interface RealProject {
  root: string;
  name: string;
  /** Folder names from the root down to the long-path file. */
  longSegments: string[];
  longFile: string;
  longPath: string;
}

/** A committed git repository outside AVE_HOME: source files, a Korean file name and a file whose full path is ~460 characters. */
export function createRealProject(): RealProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "real-repo-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "core.longpaths=true", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), `export const marker = "${SOURCE_MARKER}";\n`);
  writeFileSync(join(root, "README.md"), "# Real repo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "source files");

  writeFileSync(join(root, UNICODE_FILE), `# 한글\n\n${UNICODE_MARKER}\n`);
  const longFile = "long-file.md";
  // Three folders that share what is left of the length budget, each well under the 255-character name limit.
  const budget = LONG_PATH_LENGTH - root.length - longFile.length - 4;
  const longSegments = [0, 1, 2].map((index) => {
    const size = Math.floor(budget / 3) + (index < budget % 3 ? 1 : 0);
    return `d${index}-${"n".repeat(size - 3)}`;
  });
  const dir = join(root, ...longSegments);
  mkdirSync(dir, { recursive: true });
  const longPath = join(dir, longFile);
  writeFileSync(longPath, `# Long\n\n${LONG_MARKER}\n`);
  expect(longPath.length).toBe(LONG_PATH_LENGTH);
  git("add", "-A");
  git("commit", "-q", "-m", "unicode and long-path files");
  expect(execFileSync("git", ["-c", "core.quotepath=false", "ls-files"], { cwd: root, encoding: "utf8" }).split("\n")).toEqual(
    expect.arrayContaining([UNICODE_FILE, relative(root, longPath).replaceAll("\\", "/"), "src/index.ts"]),
  );
  return { root, name: basename(root), longSegments, longFile, longPath };
}

export interface ImportFixture {
  context: SeededElectronContext;
  app: ElectronApplication;
  page: Page;
  project: RealProject;
  dispose(): Promise<void>;
}

/** Korean UI on the scripted loopback model, with a real repository ready to import. */
export async function launchImportFixture(title: string): Promise<ImportFixture> {
  const project = createRealProject();
  let model: ScriptedModel | undefined;
  let context: SeededElectronContext | undefined;
  const dispose = async () => {
    try {
      if (context) await teardownSeededElectron(context, { terminate: true });
    } finally {
      await model?.close();
      rmSync(project.root, { recursive: true, force: true });
    }
  };
  try {
    model = await startScriptedModel([{ text: "OK." }]);
    const settings = buildLlmSettings("openai-compatible", model.model);
    (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
    context = await launchSeededElectron({ sessionTitle: title, historyRows: [{ role: "user", content: title }], settings, seedApiKey: true });
    await setWindowSize(context.app, 1400, 840);
    return { context, app: context.app, page: context.page, project, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** The native folder picker answers with `folder`. */
export async function stubFolderPicker(app: ElectronApplication, folder: string): Promise<void> {
  await app.evaluate(({ dialog }, picked) => {
    Object.assign(dialog, { showOpenDialog: async () => ({ canceled: false, filePaths: [picked] }) });
  }, folder);
}

const samePath = (left: string, right: string) => left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase();

/** The project is listed in the sidebar's project menu and in the composer's project selector, without a reload. */
export async function expectProjectListed(page: Page, project: RealProject): Promise<void> {
  await page.getByTestId("sidebar-project-header").click();
  await expect(page.locator('[data-testid^="project-menu-project-"]').filter({ hasText: project.name })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Escape");

  // The composer offers its project selector while a conversation is empty.
  await page.getByTestId("sidebar-new-chat").click();
  await page.getByTestId("composer-project-selector-trigger").first().click();
  const item = page.getByTestId("composer-project-selector-item").filter({ hasText: project.name });
  await expect(item).toBeVisible({ timeout: 10_000 });
  const listed = await item.getAttribute("data-project-root");
  expect(listed !== null && samePath(listed, project.root)).toBe(true);
  await page.keyboard.press("Escape");
}
