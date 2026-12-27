// Takes the system clipboard: "one computer works" copies and pastes for real, and what was on the clipboard before is lost.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { later, MODEL, startModel } from "./answering-model.js";
import { writePretendNgrok } from "./pretend-ngrok.js";
import { startServe } from "./pretend-serve.js";
import { startScriptedModel } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, MAIN_ENTRY, setWindowSize, type SeededElectronContext, teardownSeededElectron } from "./seeded-electron.js";

const OWNER = "owner@example.test";
const hostOf = (name: string) => `${name}.example.ts.net`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") throw new Error("Fixture port is unavailable");
  return address.port;
}

/** The real app twice, each with a home of its own, joined by a pretend Tailscale. */
async function withTwoComputers(officeSettings: ReturnType<typeof buildE2eBaseSettings>, run: (sides: {
  readonly laptop: SeededElectronContext; readonly office: SeededElectronContext;
  readonly pages: { readonly laptop: Page; readonly office: Page };
  readonly serve: Awaited<ReturnType<typeof startServe>>; readonly restartOfficeWithOldPairing: () => Promise<Page>; readonly projects: readonly string[]; readonly shoot: (name: string) => Promise<void>;
}) => Promise<void>): Promise<void> {
  const testInfo = test.info();
  const bin = testInfo.outputPath("cli");
  await mkdir(bin, { recursive: true });
  // Only a path for the CLI lookup; the fixture entry answers for it.
  await writeFile(join(bin, process.platform === "win32" ? "tailscale.exe" : "tailscale"), "", { mode: 0o700 });
  await writePretendNgrok(bin, testInfo.outputPath("tunnels.txt"));
  const ports = { laptop: await freePort(), office: await freePort() };
  const projects = ["shop-api", "reports", "ml-train"].map((name) => testInfo.outputPath("projects", name));
  for (const project of projects) await mkdir(project, { recursive: true });

  const serve = await startServe({ to: ports.office, host: hostOf("office"), login: OWNER, tls: true });

  const launch = (name: "laptop" | "office", others: Record<string, number | null>, prepareHome?: (aveHome: string, userDataDir: string) => Promise<void>) => launchSeededElectron({
    ...(prepareHome && { prepareHome }),
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    historyRows: [{ role: "user", content: "Own computers", createdAt: Date.now() }],
    settings: name === "office" ? officeSettings : buildE2eBaseSettings(true, "ko"),
    launchArgs: [
      `--host-resolver-rules=MAP ${hostOf("office")} 127.0.0.1:${serve.port}`,
      ...(process.platform === "linux" ? ["--password-store=basic"] : []),
    ],
    launchEnv: {
      // The pretend CLI only: a real one on this machine must not be reachable.
      PATH: [bin, ...(process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])].join(delimiter),
      AVE_TAILNET_FIXTURE_ENTRY: MAIN_ENTRY,
      AVE_TAILNET_FIXTURE_LOGIN: OWNER,
      AVE_TAILNET_FIXTURE_COMPUTERS: JSON.stringify(others),
      AVE_TAILNET_OBSERVER: "1",
      AVE_TAILNET_OBSERVER_AUTHORIZATION: "tailnet-identity",
      AVE_TAILNET_OBSERVER_PORT: String(ports[name]),
      AVE_TAILNET_PAIRED_SHARING: "1",
      AVE_TAILNET_WEB: "1",
      AVE_TAILNET_WEB_ORIGIN: `https://${hostOf(name)}`,
    },
  });
  const opened: SeededElectronContext[] = [];
  try {
    const office = await launch("office", { [hostOf("laptop")]: ports.laptop });
    opened.push(office);
    writePermissionSettingsFixture(office.aveHome, JSON.stringify({ permissions: { additionalDirectories: projects } }));
    const laptop = await launch("laptop", { [hostOf("office")]: ports.office, [hostOf("living-room")]: null });
    opened.push(laptop);
    const pages = {
      office: await openInlineSettings(office.app, office.page, "remote-surfaces"),
      laptop: await openInlineSettings(laptop.app, laptop.page, "remote-surfaces"),
    };
    const shoot = async (name: string) => {
      for (const [side, page] of Object.entries(pages)) {
        for (const theme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
          await page.waitForTimeout(150);
          await page.screenshot({ path: testInfo.outputPath(`${name}-${side}-${theme}.png`) });
        }
      }
    };
    /** Starts it again as it was before a card said what a pairing opens. */
    const restartOfficeWithOldPairing = async () => {
      const kept = testInfo.outputPath("kept");
      const folders = ["tailnet-sharing", "secrets"];
      for (const folder of folders) await cp(join(office.aveHome, folder), join(kept, folder), { recursive: true });
      const file = join(kept, "tailnet-sharing", "own-computers.json");
      const records = JSON.parse(await readFile(file, "utf8")) as { incoming: { environment?: true }[] };
      for (const incoming of records.incoming) delete incoming.environment;
      await writeFile(file, JSON.stringify(records));
      // On Windows the key that reads the kept secrets stands here, written some seconds after the start.
      const keyFile = process.platform === "win32" ? testInfo.outputPath("Local State") : undefined;
      if (keyFile !== undefined) {
        const written = join(office.userDataDir, "Local State");
        await expect.poll(() => readFile(written, "utf8").catch(() => ""), { timeout: 30_000 }).toContain("encrypted_key");
        await cp(written, keyFile);
      }
      opened.splice(opened.indexOf(office), 1);
      await teardownSeededElectron(office);
      const again = await launch("office", { [hostOf("laptop")]: ports.laptop }, async (aveHome, userDataDir) => {
        await cp(kept, aveHome, { recursive: true });
        if (keyFile !== undefined) await cp(keyFile, join(userDataDir, "Local State"));
      });
      opened.push(again);
      return openInlineSettings(again.app, again.page, "remote-surfaces");
    };
    await run({ laptop, office, pages, serve, projects, shoot, restartOfficeWithOldPairing });
  } finally {
    for (const context of opened) await teardownSeededElectron(context);
    await serve.close();
  }
}

const list = (page: Page) => page.getByTestId("connection-list");
const answer = (page: Page, name: string) => page.getByTestId("connection-question").getByRole("button", { name }).click();

async function pair({ laptop, office }: { readonly laptop: Page; readonly office: Page }): Promise<void> {
  await laptop.getByRole("tab", { name: "원격 연결" }).click();
  await laptop.getByTestId("own-computers-add").click();
  await laptop.getByTestId("own-computers-dialog").getByRole("button", { name: /^office/ }).click();
  await office.getByTestId("own-computer-request").getByRole("button", { name: "허용" }).click();
  await expect(laptop.getByTestId("own-computers-dialog")).toHaveCount(0);
  await expect(list(laptop)).toContainText("office원격 연결 · 여기서 엶Tailscale연결됨");
}

/** Until the laptop has asked the paired computers again: a look at the page does it, at most every 15 seconds. */
const eventually = (page: Page, read: () => Promise<string | null>) => expect.poll(async () => {
  await page.evaluate(() => window.aveApi.ownComputers.snapshot());
  return read();
}, { timeout: 40_000, intervals: [1_000] });

test("two computers of one account pair, and either side ends it", async () => {
  test.setTimeout(180_000);
  await withTwoComputers(buildE2eBaseSettings(true, "ko"), async ({ laptop, pages, shoot }) => {
    await expect(list(pages.laptop)).toContainText("연결된 것이 없습니다");
    await shoot("empty");
    await pages.laptop.getByRole("button", { name: "원격 연결 추가" }).click();
    await pages.laptop.getByTestId("own-computers-add").click();
    const dialog = pages.laptop.getByTestId("own-computers-dialog");
    await expect(dialog.getByRole("button", { name: /living-room/ })).toBeDisabled();
    await dialog.getByRole("button", { name: /^office/ }).click();

    const request = pages.office.getByTestId("own-computer-request");
    const digits = dialog.getByTestId("own-computer-digits");
    await expect(digits).toHaveText(/^\d{3} \d{3}$/);
    await expect(request.getByTestId("own-computer-digits")).toHaveText(await digits.textContent() ?? "");
    await shoot("digits");
    await pages.office.getByRole("button", { name: /^알림/ }).first().click();
    await pages.office.getByRole("button", { name: "비교하기" }).click();

    await request.getByRole("button", { name: "허용" }).click();
    await expect(request).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    // What was added is in sight on both sides.
    await expect(list(pages.laptop)).toContainText("office원격 연결 · 여기서 엶Tailscale연결됨");
    await expect(list(pages.office)).toContainText("laptop원격 연결 · 이 컴퓨터를 엶Tailscale허용됨 · 마지막 사용");
    const saved = await readFile(join(laptop.aveHome, "tailnet-sharing", "own-computers.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ outgoing: [{ name: "office" }], incoming: [] });

    await pages.office.getByRole("button", { name: "laptop 원격 연결 끊기" }).click();
    await answer(pages.office, "끊기");
    await expect(list(pages.office)).toContainText("연결된 것이 없습니다");
    await eventually(pages.laptop, () => list(pages.laptop).textContent()).toContain("상대 컴퓨터에서 연결이 끝났습니다");
    await pages.laptop.getByRole("button", { name: "office 지우기" }).click();
    await expect(list(pages.laptop)).toContainText("연결된 것이 없습니다");
  });
});

test("a message goes to the other computer, works in the permitted folder, and comes back as a result", async () => {
  test.setTimeout(300_000);
  const model = await startScriptedModel([
    { tool: "write_file", args: { path: "june.md", content: "June: 12\n" } },
    // The container is the one of the shell itself; Windows has no `bash`.
    ...(process.platform === "win32" ? [] : [{ tool: "bash", args: { command: "cat june.md; perl -e 'open(F, \"../shop-api/notes.txt\"); print <F>'; echo ran" } }]),
    { tool: "write_file", args: { path: ".git/config", content: "[core]\n\thooksPath = /tmp/hooks\n" } },
    { text: "June is summed up." },
  ]);
  const settings = buildLlmSettings("openai-compatible", model.model);
  settings.appearance = buildE2eBaseSettings(true, "ko").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  try {
    await withTwoComputers(settings, async ({ laptop, office, pages, projects, shoot }) => {
      const reports = projects.find((path) => path.endsWith("reports")) ?? "";
      const gitConfig = join(reports, ".git", "config");
      await mkdir(join(reports, ".git"));
      await writeFile(join(reports, "..", "shop-api", "notes.txt"), "of another project");
      await writeFile(gitConfig, "[core]\n");
      await pages.office.evaluate(async () => {
        await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback");
        await window.ave.permission.setMode("allow");
      });
      await pair(pages);

      // Pairing permits nothing. The person permits work on the computer that will do it.
      await pages.office.getByRole("tab", { name: "A2A 연결" }).click();
      await pages.office.getByTestId("grant-work").click();
      const grant = pages.office.getByTestId("grant-work-dialog");
      await grant.getByRole("checkbox", { name: "reports" }).click();
      await shoot("grant");
      await grant.getByRole("button", { name: "허용" }).click();
      await expect(list(pages.office)).toContainText("laptopA2A 연결 · 일을 받음Tailscale허용됨 · reports");
      await eventually(pages.laptop, () => list(pages.laptop).textContent()).toContain("officeA2A 연결 · 일을 맡김Tailscale연결됨 · reports");
      await shoot("connected");

      await closeInlineSettings(laptop.app, pages.laptop);
      const dock = pages.laptop.locator('[data-composer-surface="main"]').first();
      const composer = dock.getByTestId("composer-textarea");
      const who = dock.getByRole("combobox", { name: "누가 합니까" });
      await who.selectOption({ label: "office" });
      await expect(dock.getByTestId("worker-choice")).toContainText("글만 보냅니다");
      await composer.fill("Sum up June into june.md");
      await shoot("composer");
      await dock.getByRole("button", { name: "맡기기" }).click();
      await expect(composer).toHaveValue("");
      const job = pages.laptop.getByTestId("given-job");

      // This computer is set to allow everything, and still the job runs in the default mode: what can be undone in its folder
      // needs nobody, a protected file asks here.
      const card = pages.office.getByTestId("tool-approval-panel");
      if (process.platform !== "win32") {
        await expect(card).toContainText("laptop에서 맡긴 일", { timeout: 30_000 });
        await expect(card).toContainText("cat june.md");
        await card.getByRole("button", { name: "한 번만 허용" }).click();
      }
      await expect(card).toContainText(".git/config", { timeout: 30_000 });
      expect(await readFile(join(reports, "june.md"), "utf8")).toBe("June: 12\n");
      if (process.platform === "darwin") expect(model.toolResults()[1]).toMatch(/June: 12[\s\S]*ran/);
      expect(model.toolResults().join("\n")).not.toContain("of another project");
      await expect(pages.laptop.getByTestId("tool-approval-panel")).toHaveCount(0);
      await expect(job).toContainText("office에서 하는 중reports그 컴퓨터에서 답을 기다립니다.", { timeout: 15_000 });
      await shoot("job-running");
      // The card floats over the page; what ends a connection or the job stays in reach, also in a small window.
      for (const [width, height] of [[820, 600], [480, 600], [1200, 860]] as const) {
        await setWindowSize(office.app, width, height, pages.office);
        const ends = list(pages.office).getByRole("button", { name: /(끊기|중단)$/ });
        expect(await ends.count()).toBeGreaterThanOrEqual(3);
        for (const button of await ends.all()) await button.click({ trial: true, timeout: 5_000 });
        await shoot(`card-over-list-${width}`);
      }
      await card.getByRole("button", { name: "거부", exact: true }).click();
      await expect(job).toContainText("office에서 끝냈습니다", { timeout: 30_000 });
      await expect(job.getByTestId("given-job-result")).toHaveText("June is summed up.");
      await expect(job).toContainText("거부된 작업 1개파일 쓰기");
      expect(await readFile(gitConfig, "utf8")).toBe("[core]\n");
      await job.getByRole("button", { name: "대화에 넣기" }).click();
      await expect(composer).toHaveValue(/Pasted text #1/);
      await expect(who).toHaveValue("");
      await shoot("job-done");

      // On the computer that did it, the person takes the changes back.
      await pages.office.getByRole("button", { name: /되돌리기$/ }).click();
      await answer(pages.office, "되돌리기");
      await expect.poll(() => readFile(join(reports, "june.md"), "utf8").catch(() => null)).toBeNull();

      // An attachment stays here, so the message is held back until it is gone.
      await who.selectOption({ label: "office" });
      await expect(dock.getByRole("button", { name: "맡기기" })).toBeDisabled();
      await composer.fill("Once more");
      await dock.getByRole("button", { name: "맡기기" }).click();
      await expect(card).toBeVisible({ timeout: 30_000 });

      await openInlineSettings(laptop.app, pages.laptop, "remote-surfaces");
      await pages.laptop.getByRole("button", { name: "office 원격 연결 끊기" }).click();
      await expect(pages.laptop.getByTestId("connection-question")).toContainText("A2A 연결과 맡긴 일도 함께 끝납니다");
      await answer(pages.laptop, "끊기");
      await expect(card).toHaveCount(0);
      const stored = async () => JSON.parse(await readFile(join(office.aveHome, "tailnet-sharing", "own-computer-jobs.json"), "utf8")) as { jobs: { state: string }[] };
      await expect.poll(async () => (await stored()).jobs.map(({ state }) => state)).toEqual(["TASK_STATE_CANCELED", "TASK_STATE_COMPLETED"]);
      expect(await readFile(gitConfig, "utf8")).toBe("[core]\n");
      await closeInlineSettings(laptop.app, pages.laptop);
      await expect(job.last()).toContainText("연결이 끊겨 결과를 받을 수 없습니다");
    });
  } finally {
    await model.close();
  }
});

/** Its strip, which is this Ave's, and below it the page of the other computer. */
async function openThere(laptop: SeededElectronContext, from: Page): Promise<{ readonly strip: Page; readonly there: Page }> {
  const strip = laptop.app.waitForEvent("window", (page) => page.url().startsWith("data:text/html"));
  const there = laptop.app.waitForEvent("window", (page) => !page.url().startsWith("data:text/html"));
  await from.getByRole("button", { name: "office 열기" }).click();
  await expect((await there).getByTestId("sidebar-new-chat")).toBeVisible({ timeout: 40_000 });
  return { strip: await strip, there: await there };
}

test("one computer works in the other: conversation, card, terminal, a broken line, and the end of it", async () => {
  test.setTimeout(300_000);
  const testInfo = test.info();
  const outside = testInfo.outputPath("outside.txt");
  const untilCut = later<string>();
  const model = await startModel({
    "Hello from the laptop": { text: "First answer from the office." },
    "Write the file": { call: ["write_file", { path: outside, content: "written there\n" }], text: "The file is written." },
    "Run Git Bash": { call: ["bash", { command: "uname -s" }], text: "Git Bash has answered." },
    "Give a link": { text: "Read [the page](https://site.example.test/page)." },
    "Make a page": { call: ["render_html", { title: "Sales page", html: "<h1>Sales of the office</h1><input>" }], text: "The page is made." },
    "A long one": { begin: "It begins well.", text: untilCut.value },
  });
  const settings = buildLlmSettings("openai-compatible", MODEL);
  settings.appearance = buildE2eBaseSettings(true, "ko").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  try {
    await withTwoComputers(settings, async ({ laptop, office, pages, serve }) => {
      await office.page.evaluate(() => window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback"));
      await pages.laptop.getByRole("tab", { name: "원격 연결" }).click();
      await pages.laptop.getByTestId("own-computers-add").click();
      await pages.laptop.getByTestId("own-computers-dialog").getByRole("button", { name: /^office/ }).click();
      const request = pages.office.getByTestId("own-computer-request");
      await expect(request).toContainText("허용하면 laptop에서 이 컴퓨터의 모든 대화를 보고, 승인하고, 터미널을 쓸 수 있습니다.");
      await pages.office.screenshot({ path: testInfo.outputPath("consent.png") });
      await request.getByRole("button", { name: "허용" }).click();
      await expect(list(pages.laptop)).toContainText("office원격 연결 · 여기서 엶연결됨");
      const inUse = pages.office.getByTestId("remote-use-indicator");
      // Room for it in the title band, also beside the window buttons of Windows.
      await (await office.app.browserWindow(office.page)).evaluate((window) => { window.setContentSize(1500, 860); });
      await expect(inUse).toHaveCount(0);

      const { strip, there } = await openThere(laptop, pages.laptop);
      const resize = (width: number) => laptop.app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows().find((window) => window.getTitle() === "office")?.setContentSize(size, 800);
      }, width);
      const shoot = async (name: string) => {
        for (const width of [1280, 620]) {
          await resize(width);
          for (const colorScheme of ["light", "dark"] as const) {
            for (const [part, page] of Object.entries({ strip, there })) {
              await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
              await page.waitForTimeout(150);
              await page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${colorScheme}-${part}.png`) });
            }
          }
        }
        await resize(1280);
      };
      await expect(strip.getByText("office", { exact: true })).toBeVisible();
      await expect(strip.getByText("여기서 한 일은 그 컴퓨터에서 일어납니다.")).toBeVisible();
      expect(await laptop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.getTitle()))).toContain("office");
      await expect(inUse).toHaveText("laptop에서 사용 중");
      // A window that is itself seen from afar says nothing of who uses it.
      await expect(there.getByTestId("remote-use-indicator")).toHaveCount(0);

      const composer = there.locator('[data-composer-surface="main"] [data-testid="composer-textarea"]').first();
      const say = async (text: string) => {
        await composer.fill(text);
        await composer.press("Enter");
      };
      await say("Hello from the laptop");
      await expect(there.getByText("First answer from the office.")).toBeVisible();
      await say("Write the file");
      await there.getByRole("button", { name: "한 번만 허용" }).click();
      await expect(there.getByText("The file is written.")).toBeVisible();
      expect(await readFile(outside, "utf8")).toBe("written there\n");
      await expect(there.getByText(/승인에 답하지 않아/u)).toHaveCount(0);
      if (process.platform === "win32") {
        // Git Bash runs without isolation, which is allowed there once or for the conversation, and by no saved rule.
        await say("Run Git Bash");
        await expect(there.getByRole("button", { name: "한 번만 허용" })).toBeEnabled();
        const forConversation = there.getByRole("button", { name: "이번 대화 동안 허용" });
        await expect(forConversation).toBeEnabled();
        const more = there.getByRole("button", { name: "허용 선택지 더 보기" });
        await more.click();
        await expect(there.getByTestId("approval-choice-allow-session")).not.toHaveAttribute("aria-disabled", "true");
        for (const choice of await there.getByRole("menuitem").all()) {
          if (await choice.getAttribute("data-testid") !== "approval-choice-allow-session") await expect(choice).toHaveAttribute("aria-disabled", "true");
        }
        await more.click();
        await expect(there.getByRole("menuitem")).toHaveCount(0);
        await forConversation.click();
        await expect(there.getByText("Git Bash has answered.")).toHaveCount(1);
        // The same command again: no card.
        await say("Run Git Bash");
        await expect(there.getByText("Git Bash has answered.")).toHaveCount(2);
      }
      // What stays at the office says so.
      await there.getByTestId("iab-attach-button").click();
      await expect(there.getByTestId("refused-from-afar")).toHaveText("연결한 컴퓨터 앞에서만 할 수 있습니다.");
      await expect(there.getByTestId("refused-from-afar")).toHaveCount(0);
      await there.getByTestId("notification-bell").click();
      await expect(there.getByRole("dialog")).toBeVisible();
      await expect(there.getByText(/앞에서만|못했습니다/u)).toHaveCount(0);
      await there.keyboard.press("Escape");
      await shoot("conversation");

      const refused = there.getByTestId("refused-from-afar");
      const staysThere = async (act: () => Promise<unknown>) => {
        await expect(refused).toHaveCount(0, { timeout: 10_000 });
        await act();
        await expect(refused).toHaveText("연결한 컴퓨터 앞에서만 할 수 있습니다.");
        await expect(there.getByText("The file is written.")).toBeVisible();
      };
      await staysThere(() => there.keyboard.press("ControlOrMeta+f"));
      await staysThere(() => there.keyboard.press("ControlOrMeta+Shift+/"));
      await staysThere(() => there.keyboard.press("ControlOrMeta+k"));
      await expect(there.getByTestId("slash-picker-trigger")).toHaveCount(0);
      await composer.fill("/");
      await expect(there.getByText("새 터미널 패널").first()).toBeVisible();
      await expect(there.getByText(/설정 열기|업무 보드 보기|스케줄 보기|새 웹 패널/u)).toHaveCount(0);
      await expect(there.getByText(/^\/(?:memory|model|permission|remember)/u)).toHaveCount(0);
      await there.screenshot({ path: testInfo.outputPath("commands.png") });
      await staysThere(() => say("/memory"));
      await expect(composer).toHaveValue("/memory");
      await composer.fill("");
      await say("Give a link");
      await staysThere(() => there.getByRole("link", { name: "the page" }).click());

      // A page made there runs here, in this Ave's closed session for such pages.
      await say("Make a page");
      await expect(there.getByText("The page is made.")).toBeVisible();
      await expect(async () => {
        const open = there.getByTestId("html-preview-open");
        if (!await open.isVisible()) await there.getByRole("button", { name: /^작업 완료/u }).last().click();
        await open.click({ timeout: 2_000 });
      }).toPass();
      await expect.poll(() => laptop.app.evaluate(({ session, webContents }) => {
        const page = webContents.getAllWebContents().find((contents) => contents.getType() === "webview" && contents.session === session.fromPartition("ave-render-html"));
        return page?.executeJavaScript("document.body.innerText") as Promise<string> | undefined;
      })).toContain("Sales of the office");
      await there.screenshot({ path: testInfo.outputPath("made-page.png") });
      // That screen cannot have this computer's clipboard put into the page's field, where it could read it.
      await laptop.app.evaluate(({ clipboard }) => { clipboard.writeText("made-up value"); });
      expect(await there.evaluate(async () => {
        const page = document.querySelector("webview") as unknown as Record<"paste" | "pasteAndMatchStyle", () => void> & {
          focus: () => void; executeJavaScript: (code: string) => Promise<string>; sendInputEvent: (event: object) => Promise<void>;
        };
        page.focus();
        await page.executeJavaScript("document.querySelector('input').focus()");
        page.paste();
        page.pasteAndMatchStyle();
        await page.sendInputEvent({ type: "char", keyCode: "x" });
        await new Promise((resolve) => { setTimeout(resolve, 500); });
        return await page.executeJavaScript("document.querySelector('input').value");
      })).toBe("");
      // The office opens a link to it on the press here, which this computer's main process vouches for.
      expect(await office.app.evaluate(() => process.env.PATH ?? "")).toBe(
        [testInfo.outputPath("cli"), ...(process.platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])].join(delimiter));
      await there.getByTestId("share-artifact-private").click();
      const share = there.getByTestId("artifact-share-dialog");
      if (process.platform === "win32") {
        await expect(share.getByTestId("ngrok-install-guide")).toContainText("연결한 컴퓨터에 ngrok을 설치하세요");
        await share.getByRole("button", { name: "취소" }).click();
      } else {
        await share.getByTestId("artifact-share-start").click();
        await expect(share.getByTestId("artifact-share-link")).toContainText("https://made-up.example/");
        expect(await office.page.evaluate(async () => (await window.aveApi.artifactShare?.snapshot())?.state)).toBe("running");
        await share.getByTestId("artifact-share-dialog-stop").click();
        await expect(share.getByTestId("artifact-share-ended")).toBeVisible();
        await share.getByRole("button", { name: "닫기" }).last().click();
      }
      await there.getByTestId("chat-side-panel-close").click();

      // Copying there writes to this computer's clipboard, and pasting takes from it; the page cannot read it.
      const paste = () => laptop.app.evaluate(({ webContents }, url) => {
        webContents.getAllWebContents().find((contents) => contents.getURL() === url)?.paste();
      }, there.url());
      await there.getByText("First answer from the office.").hover();
      await there.getByRole("button", { name: "복사", exact: true }).first().click();
      await expect.poll(() => laptop.app.evaluate(({ clipboard }) => clipboard.readText())).toBe("First answer from the office.");
      await expect(composer).toHaveValue("");
      await composer.focus();
      await paste();
      await expect(composer).toHaveValue("First answer from the office.");
      await composer.fill("");
      expect(await there.evaluate(() => navigator.clipboard.readText().then(() => "read", (error: Error) => error.name))).toBe("NotAllowedError");
      await staysThere(() => composer.evaluate((element) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }));
        element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
      }));

      const windows = process.platform === "win32";
      const rows = there.locator(".xterm-rows").first();
      const type = async (text: string) => {
        await there.locator(".xterm-helper-textarea").first().focus();
        await there.keyboard.type(`${text}\n`);
      };
      await expect(refused).toHaveCount(0, { timeout: 10_000 });
      await there.getByTestId("sidebar-terminal").click();
      await expect(there.locator(".xterm-helper-textarea").first()).toBeAttached({ timeout: 30_000 });
      await type(windows ? 'clear; "pid-$PID-"' : "PS1='% '; clear; echo pid-$$-");
      await expect(rows).toContainText(/pid-\d+-/u, { timeout: 30_000 });
      const shell = Number(/pid-(\d+)-/u.exec(await rows.textContent() ?? "")?.[1]);
      expect(() => process.kill(shell, 0)).not.toThrow();
      await there.locator(".xterm-helper-textarea").first().focus();
      await paste();
      await expect(rows).toContainText("First answer from the office.");
      await expect(refused).toHaveCount(0);
      await there.keyboard.press("Control+c");
      await expect(there.getByTestId("terminal-pane-host-chip")).toContainText("에이전트 접근 없음");
      await expect(there.getByTestId("pane-action-surface.chat")).toHaveCount(0);
      await shoot("terminal");
      await type("clear; echo https://site.example.test/$((1+1))".replace("$((1+1))", windows ? "$(1+1)" : "$((1+1))"));
      await expect(rows).toContainText("site.example.test/2");
      await expect(refused).toHaveCount(0, { timeout: 10_000 });
      const box = await rows.locator("> div", { hasText: "https://site.example.test/2" }).last().boundingBox();
      await there.keyboard.down("ControlOrMeta");
      await there.mouse.move((box?.x ?? 0) + 30, (box?.y ?? 0) + 6);
      await there.mouse.move((box?.x ?? 0) + 40, (box?.y ?? 0) + 6);
      await there.mouse.click((box?.x ?? 0) + 40, (box?.y ?? 0) + 6);
      await there.keyboard.up("ControlOrMeta");
      await expect(refused).toHaveText("연결한 컴퓨터 앞에서만 할 수 있습니다.");
      await expect(list(pages.office)).toContainText("지금 사용 중 · 대화 열림 · 터미널 1개 열림");

      serve.cutLine();
      await expect(there.getByTestId("connection-broken")).toBeVisible();
      await expect(strip.getByText("office", { exact: true })).toBeVisible();
      await expect(inUse).toHaveText("laptop에서 연 작업 있음");
      await shoot("broken");
      serve.mend();
      await expect(there.getByTestId("connection-broken")).toHaveCount(0);
      await expect(inUse).toHaveText("laptop에서 사용 중");
      await type("echo again-$((1+1))-".replace("$((1+1))", windows ? "$(1+1)" : "$((1+1))"));
      await expect(rows).toContainText("again-2-");

      await there.getByText("Hello from the laptop").first().click();
      await say("A long one");
      await expect(there.getByText("It begins well.")).toBeVisible();
      await inUse.click();
      await pages.office.waitForTimeout(300);
      for (const colorScheme of ["light", "dark"] as const) {
        await pages.office.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await pages.office.waitForTimeout(150);
        await pages.office.screenshot({ path: testInfo.outputPath(`office-in-use-${colorScheme}.png`) });
      }
      await pages.office.getByTestId("remote-use-cut").click();
      await expect(async () => { expect(() => process.kill(shell, 0)).toThrow(); }).toPass({ timeout: 10_000 });
      await expect.poll(() => model.dropped("A long one")).toBe(true);
      await expect(inUse).toHaveCount(0);
      await expect(list(pages.office)).toContainText("연결된 것이 없습니다");
      await shoot("ended");
      await eventually(pages.laptop, () => list(pages.laptop).textContent()).toContain("상대 컴퓨터에서 연결이 끝났습니다");
    });
  } finally {
    untilCut.settle("");
    await model.close();
  }
});

test("a pairing made before asks once more on the opened computer", async () => {
  test.setTimeout(180_000);
  const testInfo = test.info();
  await withTwoComputers(buildE2eBaseSettings(true, "ko"), async ({ laptop, pages, restartOfficeWithOldPairing }) => {
    await pair(pages);
    const office = await restartOfficeWithOldPairing();
    await expect(list(office)).toContainText("laptop원격 연결 · 이 컴퓨터를 엶");
    const open = pages.laptop.getByRole("button", { name: "office 열기" });
    await open.click();
    await expect(pages.laptop.getByText("office에서 먼저 허용해야 합니다.")).toBeVisible();
    const card = office.getByTestId("own-computer-environment-request");
    await expect(card).toContainText("허용하면 laptop에서 이 컴퓨터의 모든 대화를 보고, 승인하고, 터미널을 쓸 수 있습니다.");
    await office.screenshot({ path: testInfo.outputPath("consent-again.png") });
    await card.getByRole("button", { name: "허용" }).click();
    await expect(card).toHaveCount(0);
    const { strip, there } = await openThere(laptop, pages.laptop);
    await expect(strip.getByText("office", { exact: true })).toBeVisible();
    // A page that closes itself takes the window with it.
    await there.evaluate(() => { setTimeout(() => window.close(), 0); });
    await expect.poll(() => laptop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.getTitle()))).not.toContain("office");
  });
});
