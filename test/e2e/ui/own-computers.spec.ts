import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { openInlineSettings } from "./inline-settings.js";
import { startScriptedModel } from "./scripted-model.js";
import { buildE2eBaseSettings, buildLlmSettings, launchSeededElectron, MAIN_ENTRY, type SeededElectronContext, teardownSeededElectron } from "./seeded-electron.js";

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

test("two computers of one account pair, and either side ends it", async () => {
  test.setTimeout(180_000);
  await withTwoComputers(buildE2eBaseSettings(true, "ko"), async ({ laptop, pages, shoot }) => {
    await expect(pages.laptop.getByTestId("own-computers")).toContainText("아직 없습니다");
    await pages.laptop.getByTestId("own-computers-add").click();
    const dialog = pages.laptop.getByTestId("own-computers-dialog");
    await expect(dialog.getByRole("button", { name: /living-room/ })).toBeDisabled();
    await shoot("list");
    await dialog.getByRole("button", { name: /^office/ }).click();

    const request = pages.office.getByTestId("own-computer-request");
    const digits = dialog.getByTestId("own-computer-digits");
    await expect(digits).toHaveText(/^\d{3} \d{3}$/);
    await expect(request.getByTestId("own-computer-digits")).toHaveText(await digits.textContent() ?? "");
    for (const box of await request.getByRole("checkbox").all()) await expect(box).not.toBeChecked();
    await shoot("digits");
    await pages.office.getByRole("button", { name: /^알림/ }).first().click();
    await expect(pages.office.getByRole("button", { name: "비교하기" })).toBeVisible();
    await shoot("notice");
    await pages.office.getByRole("button", { name: "비교하기" }).click();

    await request.getByRole("button", { name: "허용" }).click();
    await expect(request).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expect(pages.laptop.getByTestId("own-computers")).toContainText("연결됨");
    await expect(pages.office.getByTestId("own-computers")).toContainText("마지막 사용");
    await shoot("paired");

    const saved = await readFile(join(laptop.aveHome, "tailnet-sharing", "own-computers.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ outgoing: [{ name: "office" }], incoming: [] });

    await pages.office.getByRole("button", { name: "laptop 끊기" }).click();
    await shoot("cut");
    await pages.office.getByTestId("own-computers-cut-dialog").getByRole("button", { name: "끊기" }).click();
    await expect(pages.office.getByText("연결을 허용한 컴퓨터")).toHaveCount(0);

    // The page asks the paired computers again when it opens, at most every 15 seconds.
    await expect.poll(async () => {
      await pages.laptop.evaluate(() => window.aveApi.ownComputers.snapshot());
      return pages.laptop.getByTestId("own-computers").textContent();
    }, { timeout: 30_000, intervals: [1_000] }).toContain("상대 컴퓨터에서 연결이 끝났습니다");
    await pages.laptop.getByRole("button", { name: "office 끊기" }).click();
    await pages.laptop.getByTestId("own-computers-cut-dialog").getByRole("button", { name: "끊기" }).click();
    await expect(pages.laptop.getByTestId("own-computers")).toContainText("아직 없습니다");
  });
});

test("a job runs in the released folder in the default mode, asks only there, and ends with the pairing", async () => {
  test.setTimeout(240_000);
  const model = await startScriptedModel([
    { tool: "write_file", args: { path: "june.md", content: "June: 12\n" } },
    { tool: "write_file", args: { path: ".git/config", content: "[core]\n\thooksPath = /tmp/hooks\n" } },
    { text: "June is summed up." },
  ]);
  const settings = buildLlmSettings("openai-compatible", model.model);
  settings.appearance = buildE2eBaseSettings(true, "ko").appearance;
  (settings.llm as { vendors: Record<string, { baseUrl?: string }> }).vendors["openai-compatible"].baseUrl = model.baseUrl;
  try {
    await withTwoComputers(settings, async ({ office, pages, projects, shoot }) => {
      const reports = projects.find((path) => path.endsWith("reports")) ?? "";
      const gitConfig = join(reports, ".git", "config");
      await mkdir(join(reports, ".git"));
      await writeFile(gitConfig, "[core]\n");
      await pages.office.evaluate(async () => {
        await window.aveApi.setApiKey("openai-compatible", "sk-e2e-loopback");
        await window.ave.permission.setMode("allow");
      });
      await pages.laptop.getByTestId("own-computers-add").click();
      await pages.laptop.getByTestId("own-computers-dialog").getByRole("button", { name: /^office/ }).click();
      const request = pages.office.getByTestId("own-computer-request");
      await request.getByRole("button", { name: "허용" }).click();
      await expect(pages.laptop.getByTestId("own-computers")).toContainText("연결됨");

      const folder = createHash("sha256").update(await realpath(reports)).digest("hex").slice(0, 24);
      // Pairing permits nothing; the person permits work as a step of its own. There is no screen for it yet.
      await pages.office.getByText("다른 연결").click();
      expect(await pages.office.evaluate(async (folderId) => {
        const read = await window.aveApi.ownComputers.snapshot();
        return window.aveApi.ownComputers.allowWork(read.ok ? read.snapshot.incoming[0]?.id ?? "" : "", [folderId]);
      }, folder)).toEqual({ ok: true });
      const send = async (messageId: string) => {
        // The person's click; without a fresh one nothing is sent.
        await pages.laptop.getByText("다른 연결").click();
        return pages.laptop.evaluate(async ({ id, folderId }) => {
          const read = await window.aveApi.ownComputers.snapshot();
          const computer = read.ok ? read.snapshot.outgoing[0]?.id ?? "" : "";
          return { computer, sent: await window.aveApi.ownComputers.sendJob(computer, folderId, id, "Sum up June into june.md") };
        }, { id: messageId, folderId: folder });
      };
      const first = await send("message-1");
      expect(first.sent).toMatchObject({ ok: true });
      const again = await send("message-1");
      expect(again.sent).toMatchObject({ job: { id: first.sent.ok ? first.sent.job.id : "" } });
      const read = (id: string) => pages.laptop.evaluate(({ computer, folderId, job }) =>
        window.aveApi.ownComputers.readSentJob(computer, folderId, job), { computer: first.computer, folderId: folder, job: id });
      const idOf = (answer: typeof first) => answer.sent.ok ? answer.sent.job.id : "";

      // This computer is set to allow everything, and still each write asks here: a job runs in the default mode.
      const card = pages.office.getByTestId("tool-approval-panel");
      await expect(card).toContainText("june.md", { timeout: 30_000 });
      await expect(pages.laptop.getByTestId("tool-approval-panel")).toHaveCount(0);
      expect(await read(idOf(first))).toMatchObject({ job: { phase: "running", note: "그 컴퓨터에서 답을 기다립니다." } });
      await shoot("job");
      await card.getByRole("button", { name: "한 번만 허용" }).click();
      await expect(card).toContainText(".git/config", { timeout: 30_000 });
      expect(await readFile(join(reports, "june.md"), "utf8")).toBe("June: 12\n");
      await card.getByRole("button", { name: "거부", exact: true }).click();
      await expect.poll(() => read(idOf(first)), { timeout: 30_000 }).toMatchObject({
        job: { phase: "done", refused: ["write_file"], result: "June is summed up." },
      });
      expect(await readFile(gitConfig, "utf8")).toBe("[core]\n");

      const second = await send("message-2");
      await expect(card).toBeVisible({ timeout: 30_000 });
      await pages.laptop.getByRole("button", { name: "office 끊기" }).click();
      await pages.laptop.getByTestId("own-computers-cut-dialog").getByRole("button", { name: "끊기" }).click();
      await expect(card).toHaveCount(0);
      const stored = async () => JSON.parse(await readFile(join(office.aveHome, "tailnet-sharing", "own-computer-jobs.json"), "utf8")) as { jobs: { id: string; state: string }[] };
      await expect.poll(async () => (await stored()).jobs.find(({ id }) => id === idOf(second))?.state).toBe("TASK_STATE_CANCELED");
      expect(await read(idOf(second))).toMatchObject({ ok: false });
      expect(await readFile(gitConfig, "utf8")).toBe("[core]\n");
    });
  } finally {
    await model.close();
  }
});
