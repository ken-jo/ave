import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { openInlineSettings } from "./inline-settings.js";
import { buildE2eBaseSettings, launchSeededElectron, MAIN_ENTRY, type SeededElectronContext, teardownSeededElectron } from "./seeded-electron.js";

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

test("two computers of one account pair, and either side ends it", async () => {
  test.setTimeout(180_000);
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
    settings: buildE2eBaseSettings(true, "ko"),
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
    await expect(request.getByRole("alert")).toBeVisible();
    await request.getByLabel("reports").click();
    await request.getByRole("button", { name: "허용" }).click();
    await expect(request).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expect(pages.laptop.getByTestId("own-computers")).toContainText("연결됨");
    await expect(pages.office.getByTestId("own-computers")).toContainText("reports · 마지막 사용");
    await shoot("paired");

    const saved = await readFile(join(laptop.aveHome, "tailnet-sharing", "own-computers.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ outgoing: [{ name: "office" }], incoming: [] });

    await pages.office.getByRole("button", { name: "laptop 끊기" }).click();
    await shoot("cut");
    await pages.office.getByTestId("own-computers-cut-dialog").getByRole("button", { name: "끊기" }).click();
    await expect(pages.office.getByText("이 컴퓨터에 일을 맡기는 컴퓨터")).toHaveCount(0);

    // The page asks the paired computers again when it opens, at most every 15 seconds.
    await expect.poll(async () => {
      await pages.laptop.evaluate(() => window.aveApi.ownComputers.snapshot());
      return pages.laptop.getByTestId("own-computers").textContent();
    }, { timeout: 30_000, intervals: [1_000] }).toContain("상대 컴퓨터에서 연결이 끝났습니다");
    await pages.laptop.getByRole("button", { name: "office 끊기" }).click();
    await pages.laptop.getByTestId("own-computers-cut-dialog").getByRole("button", { name: "끊기" }).click();
    await expect(pages.laptop.getByTestId("own-computers")).toContainText("아직 없습니다");
  } finally {
    for (const context of opened) await teardownSeededElectron(context);
  }
});
