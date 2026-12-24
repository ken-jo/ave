import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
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
  readonly projects: readonly string[]; readonly shoot: (name: string) => Promise<void>;
}) => Promise<void>): Promise<void> {
  const testInfo = test.info();
  const bin = testInfo.outputPath("cli");
  await mkdir(bin, { recursive: true });
  // Only a path for the CLI lookup; the fixture entry answers for it.
  await writeFile(join(bin, process.platform === "win32" ? "tailscale.exe" : "tailscale"), "", { mode: 0o700 });
  const ports = { laptop: await freePort(), office: await freePort() };
  const projects = ["shop-api", "reports", "ml-train"].map((name) => testInfo.outputPath("projects", name));
  for (const project of projects) await mkdir(project, { recursive: true });

  const launch = (name: "laptop" | "office", others: Record<string, number | null>) => launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    historyRows: [{ role: "user", content: "Own computers", createdAt: Date.now() }],
    settings: name === "office" ? officeSettings : buildE2eBaseSettings(true, "ko"),
    launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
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
    await run({ laptop, office, pages, projects, shoot });
  } finally {
    for (const context of opened) await teardownSeededElectron(context);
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
