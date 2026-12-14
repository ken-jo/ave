import { createHash } from "node:crypto";
import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageBoxOptions } from "electron";
import type { ElectronApplication, Page } from "playwright";
import type { DevelopmentEnvVar } from "../../../src/shared/development-env-policy.js";
import {
  INSTALLED_EXTENSION_VERSION,
  INSTALLED_SOURCE_ID,
  LINKED_EXTENSION_ENTRY,
  LINKED_EXTENSION_ID,
  LINKED_EXTENSION_TOOL,
  LINKED_EXTENSION_VERSION,
  linkedExtensionEntry,
  writeInstalledExtensionSource,
  writeLinkedExtension,
} from "../fixtures/linked-extension.js";
import { admitFixturePlugins } from "./admit-fixture-plugins.js";
import { expect, test } from "./fixtures.js";
import type { TestT } from "./i18n.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { startScriptedModel } from "./scripted-model.js";
import { quitElectron } from "./seeded-electron.js";
import { liveByTestId } from "./live-locator.js";

const LEGACY_RELOAD_FLAG: Exclude<"AVE_DEV_RELOAD", DevelopmentEnvVar> = "AVE_DEV_RELOAD";

type ExtensionReview = Pick<MessageBoxOptions, "message" | "detail" | "buttons" | "defaultId" | "cancelId">;
type DialogState = {
  folder: string;
  reviews: ExtensionReview[];
  answer?: (response: number) => void;
};

async function stubDialogs(app: ElectronApplication, folder: string, t: TestT): Promise<void> {
  await app.evaluate(({ dialog }, { folder, networkWarning }) => {
    const state: DialogState = { folder, reviews: [] };
    Object.assign(globalThis, { linkedExtensionDialogs: state });
    Object.assign(dialog, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [state.folder] }),
      showMessageBox: async (options: MessageBoxOptions) => {
        const { message, detail, buttons, defaultId, cancelId } = options;
        if (message === networkWarning && detail === state.folder) {
          return { response: 1, checkboxChecked: false };
        }
        state.reviews.push({ message, detail, buttons, defaultId, cancelId });
        const response = await new Promise<number>((resolve) => { state.answer = resolve; });
        return { response, checkboxChecked: false };
      },
    });
  }, { folder, networkWarning: t("pluginStudio.networkFolderConfirm") });
}

async function latestReview(app: ElectronApplication, count: number): Promise<ExtensionReview> {
  const reviews = () => app.evaluate(() =>
    (globalThis as typeof globalThis & { linkedExtensionDialogs: DialogState }).linkedExtensionDialogs.reviews,
  );
  await expect.poll(reviews).toHaveLength(count);
  const review = (await reviews())[count - 1];
  if (!review) throw new Error("Local extension approval dialog did not open");
  return review;
}

async function answerReview(app: ElectronApplication, response: number): Promise<void> {
  await app.evaluate((_, response) => {
    const state = (globalThis as typeof globalThis & { linkedExtensionDialogs: DialogState }).linkedExtensionDialogs;
    if (!state.answer) throw new Error("Local extension approval dialog is missing");
    const answer = state.answer;
    delete state.answer;
    answer(response);
  }, response);
}

async function approveReviewedBuild(app: ElectronApplication, count: number, folder: string, t: TestT): Promise<string> {
  const review = await latestReview(app, count);
  const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  let response = 0;
  try {
    expect(review).toMatchObject({
      message: t("pluginStudio.reviewLocalExtension", {
        name: LINKED_EXTENSION_ID,
        version: LINKED_EXTENSION_VERSION,
      }),
      buttons: [t("common.cancel"), t("pluginStudio.useLocalBuild")],
      defaultId: 0,
      cancelId: 0,
    });
    const lines = review.detail?.split("\n");
    if (lines?.length !== 5) throw new Error("Local extension approval detail is incomplete");
    const [reviewedFolder, scope, entry, authority, reviewedFingerprint] = lines;
    expect([reviewedFolder, scope, entry]).toEqual([
      folder,
      t("pluginStudio.profileScope"),
      JSON.stringify(LINKED_EXTENSION_ENTRY),
    ]);
    expect(JSON.parse(authority)).toMatchObject({
      capabilities: [],
      requires: { hostProtocol: "5" },
    });
    const files = await Promise.all([LINKED_EXTENSION_ENTRY, "plugin.json"].map(async (path) => ({
      path,
      sha256: hash(await readFile(join(folder, path))),
    })));
    const fingerprint = hash(JSON.stringify([LINKED_EXTENSION_VERSION, files]));
    expect(reviewedFingerprint).toBe(fingerprint);
    response = 1;
    return fingerprint;
  } finally {
    await answerReview(app, response);
  }
}

async function expectGreeting(page: Page, expected: "v1" | "v2" | "installed", t: TestT): Promise<void> {
  const done = "Finished checking the active extension.";
  // Each new chat uses normal model activation for either build.
  const model = await startScriptedModel([
    { tool: "request_plugin", args: { pluginId: LINKED_EXTENSION_ID } },
    { tool: LINKED_EXTENSION_TOOL, args: {} },
    { text: done },
  ]);
  try {
    const settings = await page.evaluate(({ model, baseUrl }) => window.aveApi.updateSettings({
      llm: {
        provider: "openai-compatible",
        vendors: { "openai-compatible": { model, baseUrl } },
      },
    }), { model: model.model, baseUrl: model.baseUrl });
    expect(settings).toMatchObject({
      llm: {
        provider: "openai-compatible",
        vendors: { "openai-compatible": { model: model.model, baseUrl: model.baseUrl } },
      },
    });
    await page.getByTestId("sidebar-new-chat").click();
    const composer = page.getByTestId("composer-textarea").first();
    await expect(composer).toBeEnabled();
    await composer.fill(`Activate ${LINKED_EXTENSION_ID} and call ${LINKED_EXTENSION_TOOL} once.`);
    await page.getByTestId("composer-send-button").first().click();
    await expect(page.getByText(done, { exact: true })).toBeVisible({ timeout: 30_000 });
    const results = model.toolResults();
    expect(results).toHaveLength(2);
    expect(results[0]).toContain(t("be_pluginExpansion.activated", { pluginId: LINKED_EXTENSION_ID }));
    expect(results[1]).toMatch(new RegExp(`"greeting"\\s*:\\s*"${expected}"`, "u"));
  } finally {
    await model.close();
  }
}

async function installSameIdFixture(page: Page, app: ElectronApplication, folder: string, t: TestT): Promise<void> {
  await app.evaluate((_, folder) => {
    (globalThis as typeof globalThis & { linkedExtensionDialogs: DialogState }).linkedExtensionDialogs.folder = folder;
  }, folder);
  await page.getByTestId("git-marketplace:add-menu").click();
  await page.getByRole("menuitem", { name: t("gitMarketplace.addMarketplace") }).click();
  await page.getByTestId("git-marketplace:add:choose-folder").click();
  await expect(page.getByTestId("git-marketplace:add:preview")).toContainText("Linked Extension Fixtures");
  await page.getByTestId("git-marketplace:add:id").fill(INSTALLED_SOURCE_ID);
  await page.getByTestId("git-marketplace:add:confirm").click();
  await expect(page.getByTestId("git-marketplace:add")).toHaveCount(0);

  await page.getByRole("button", { name: t("gitMarketplace.backToBrowse") }).click();
  const card = page.getByTestId(`git-marketplace:card:${INSTALLED_SOURCE_ID}:plugin:${LINKED_EXTENSION_ID}`);
  const status = card.getByTestId("git-marketplace:card:state");
  await expect(status).toHaveText(t("gitMarketplace.state.install"));
  await status.click();

  const sheet = liveByTestId(page, "git-marketplace:sheet");
  await sheet.getByTestId("git-marketplace:plan").click();
  const review = sheet.getByTestId("git-marketplace:review");
  await expect(review).toBeVisible();
  await expect(review).toContainText(t("gitMarketplace.action.install"));
  await expect(review).toContainText(`${LINKED_EXTENSION_ID} ${INSTALLED_EXTENSION_VERSION}`);
  await expect(review).toContainText(t("gitMarketplace.rung.folder"));
  await expect(review).toContainText(t("gitMarketplace.review.runsCode"));
  const confirm = sheet.getByTestId("git-marketplace:confirm");
  await expect(confirm).toBeEnabled();
  await confirm.click();

  const result = sheet.getByTestId("git-marketplace:done");
  await expect(result).toContainText(t("gitMarketplace.install.done", {
    name: LINKED_EXTENSION_ID, version: INSTALLED_EXTENSION_VERSION,
  }));
  await expect(result).toContainText(`folder · ${t("gitMarketplace.rung.used")}`);
  await sheet.getByTestId("git-marketplace:sheet:close").click();
  await expect(status).toHaveText(t("gitMarketplace.state.installed"));
  await page.getByRole("button", { name: t("pluginStudio.localDevelopment"), exact: true }).click();
}

test.use({
  devFlag: false,
  launchEnv: { AVE_DEV: undefined, [LEGACY_RELOAD_FLAG]: undefined },
  seedApiKey: false,
  onboardingCompleted: true,
  seedLocale: "en",
  seedViewFixturePlugin: false,
});

const admittedTest = test.extend<{ admitted: { app: ElectronApplication; mainWindow: Page } }>({
  admitted: async ({ app, mainWindow, aveHome, userDataDir, tempHome, launchEnv, devFlag }, use) => {
    const admitted = await admitFixturePlugins({ app, mainWindow, aveHome, userDataDir, tempHome }, launchEnv, devFlag);
    try {
      await use(admitted);
    } finally {
      await quitElectron(admitted.app);
    }
  },
});
admittedTest.setTimeout(240_000);

admittedTest("a linked extension reloads and switches with an installed build of the same ID", async ({
  admitted: { app, mainWindow }, userDataDir, t,
}, testInfo) => {
  const fixtureRoot = await realpath(userDataDir);
  const checkout = join(fixtureRoot, "linked-checkout");
  const installedSource = join(fixtureRoot, "installed-source");
  const manifestPath = join(checkout, "plugin.json");
  const entryPath = join(checkout, LINKED_EXTENSION_ENTRY);
  await writeLinkedExtension(checkout);
  await writeInstalledExtensionSource(installedSource);
  const originalManifest = await readFile(manifestPath);
  await stubDialogs(app, checkout, t);

  const openLocalContent = async () => {
    await openInlineSettings(app, mainWindow, "marketplace");
    await mainWindow.getByRole("button", { name: t("pluginStudio.localDevelopment"), exact: true }).click();
  };
  const source = mainWindow.getByRole("listitem").filter({
    has: mainWindow.getByText(checkout, { exact: true }),
  });
  const useLocal = source.getByRole("button", { name: t("pluginStudio.useLocalBuild"), exact: true });
  const stopLocal = source.getByRole("button", { name: t("pluginStudio.stopUsingLocalBuild"), exact: true });
  const reload = mainWindow.getByRole("button", { name: t("pluginStudio.reloadLocalContent"), exact: true });
  const runGreeting = async (expected: "v1" | "v2" | "installed") => {
    await closeInlineSettings(app, mainWindow);
    await expectGreeting(mainWindow, expected, t);
  };

  expect(await mainWindow.evaluate(() => window.aveApi.setApiKey("openai-compatible", "fixture-loopback-key"))).toEqual({ ok: true });
  const mode = await mainWindow.evaluate(() => window.ave.permission.setMode("allow"));
  expect(mode.ok).toBe(true);

  await test.step("Link the checkout in Plugins Settings", async () => {
    await openLocalContent();
    await mainWindow.getByRole("button", { name: t("pluginStudio.linkFolder"), exact: true }).click();
    await expect(source).toBeVisible();
    await expect(source).toContainText(t("pluginStudio.profileScope"));
  });

  const initialFingerprint = await test.step("Reload, approve the reviewed entry, and call v1", async () => {
    await reload.click();
    await useLocal.click();
    const fingerprint = await approveReviewedBuild(app, 1, checkout, t);
    await expect(stopLocal).toBeEnabled();
    await runGreeting("v1");
    return fingerprint;
  });

  await test.step("Require fresh approval for changed executable bytes and call v2", async () => {
    await writeFile(entryPath, linkedExtensionEntry("v2"));
    await openLocalContent();
    await expect(stopLocal).toBeEnabled();
    await reload.click();
    await expect(useLocal).toBeEnabled();
    await expect(stopLocal).toHaveCount(0);
    await mainWindow.screenshot({ path: testInfo.outputPath("linked-extension-pending.png") });
    await useLocal.click();
    expect(await approveReviewedBuild(app, 2, checkout, t)).not.toBe(initialFingerprint);
    await expect(stopLocal).toBeEnabled();
    await runGreeting("v2");
  });

  await test.step("Switch between the installed extension and the same-ID local build", async () => {
    await openLocalContent();
    // The installer requires the local generation to stop before adding the managed copy.
    await stopLocal.click();
    await expect(stopLocal).toHaveCount(0);
    await installSameIdFixture(mainWindow, app, installedSource, t);
    await reload.click();
    await useLocal.click();
    await expect(stopLocal).toBeEnabled();
    await stopLocal.click();
    await expect(stopLocal).toHaveCount(0);
    await runGreeting("installed");

    await openLocalContent();
    // Stopping releases the sealed local generation. Reload captures it for the next switch.
    await reload.click();
    await useLocal.click();
    await expect(stopLocal).toBeEnabled();
    await runGreeting("v2");
  });

  await test.step("Unlink the active local source and leave the checkout intact", async () => {
    await openLocalContent();
    await expect(stopLocal).toBeEnabled();
    await source.getByRole("button", { name: t("pluginStudio.unlinkFolder"), exact: true }).click();
    await expect(source).toHaveCount(0);
    expect((await readdir(checkout)).sort()).toEqual(["dist", "plugin.json"]);
    expect(await readdir(join(checkout, "dist"))).toEqual(["hostPlugin.js"]);
    expect(await readFile(manifestPath)).toEqual(originalManifest);
    expect(await readFile(entryPath, "utf8")).toBe(linkedExtensionEntry("v2"));
    await runGreeting("installed");
  });

  await test.step("Check that the retired development install route is absent", async () => {
    await openInlineSettings(app, mainWindow, "plugin-config");
    await expect(mainWindow.getByTestId("plugin-config:install-folder")).toBeVisible();
    await expect(mainWindow.getByTestId("plugin-config:install-unreviewed")).toHaveCount(0);
    expect(await mainWindow.evaluate(() => "installLocalPlugin" in window.aveApi)).toBe(false);
    expect(await app.evaluate((_, retiredFlag) => ({
      development: process.env.AVE_DEV,
      legacyReload: process.env[retiredFlag],
    }), LEGACY_RELOAD_FLAG)).toEqual({ development: undefined, legacyReload: undefined });
  });
});
