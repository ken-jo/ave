/** Two computers connected over ngrok from their settings pages: the real app twice, a stand-in for ngrok, and no network. */
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { writePermissionSettingsFixture } from "../../../src/__tests__/support/permission-settings-fixture.js";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import { closeInlineSettings, openInlineSettings } from "./inline-settings.js";
import { buildE2eBaseSettings, launchSeededElectron, MAIN_ENTRY, setWindowSize, type SeededElectronContext, teardownSeededElectron } from "./seeded-electron.js";

const PUBLIC_URL = "https://made-up.example";
const SYSTEM_PATH = ["/usr/bin", "/bin"];

// The app starts a program named ngrok.exe there, which a script cannot stand in for.
test.skip(process.platform === "win32", "the stand-in for ngrok is a shell script");

test("a key made on one computer connects the other, and both pages show and end it", async () => {
  test.setTimeout(540_000);
  const testInfo = test.info();
  // A real ngrok on this machine must not be reachable.
  for (const directory of SYSTEM_PATH) expect(existsSync(join(directory, "ngrok"))).toBe(false);
  const bin = testInfo.outputPath("bin");
  const report = testInfo.outputPath("ngrok-report.json");
  const behaviour = testInfo.outputPath("ngrok-behaviour.json");
  const behave = (how: { readonly opens?: boolean; readonly failure?: string }) => writeFile(behaviour, JSON.stringify({ opens: true, ...how, reportPath: report, publicUrl: PUBLIC_URL }));
  await mkdir(bin, { recursive: true });
  const program = fileURLToPath(new URL("../../../src/__tests__/support/fake-ngrok-program.mjs", import.meta.url));
  // Not installed at first.
  const putAway = testInfo.outputPath("ngrok-put-away");
  await writeFile(putAway, `#!/bin/sh\nexec "${process.execPath}" "${program}" "${behaviour}" "$@"\n`, { mode: 0o700 });
  const projects = ["shop-api", "reports"].map((name) => testInfo.outputPath("projects", name));
  for (const project of projects) await mkdir(project, { recursive: true });

  const launch = (computer: "office" | "laptop") => launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./ngrok-tunnel-fixture.mjs", import.meta.url)),
    historyRows: [{ role: "user", content: "Own computers", createdAt: Date.now() }],
    settings: buildE2eBaseSettings(true, "ko"),
    launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
    launchEnv: {
      PATH: [bin, ...SYSTEM_PATH].join(":"),
      AVE_NGROK_FIXTURE_ENTRY: MAIN_ENTRY,
      AVE_NGROK_FIXTURE_NAME: "made-up",
      AVE_NGROK_FIXTURE_REPORT: report,
      AVE_NGROK_FIXTURE_COMPUTER: computer,
    },
  });
  const opened: SeededElectronContext[] = [];
  try {
    const office = await launch("office");
    opened.push(office);
    writePermissionSettingsFixture(office.aveHome, JSON.stringify({ permissions: { additionalDirectories: projects } }));
    const laptop = await launch("laptop");
    opened.push(laptop);
    for (const { app } of opened) expect(await app.evaluate(() => process.env.PATH)).toBe([bin, ...SYSTEM_PATH].join(":"));
    const pages = {
      office: await openInlineSettings(office.app, office.page, "remote-surfaces"),
      laptop: await openInlineSettings(laptop.app, laptop.page, "remote-surfaces"),
    };
    /** In both themes and both sizes; nothing may be cut off at the side. */
    const shoot = async (side: "office" | "laptop", name: string) => {
      const page = pages[side];
      for (const [width, height] of [[480, 600], [1200, 860]] as const) {
        await setWindowSize(side === "office" ? office.app : laptop.app, width, height, page);
        for (const theme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
          await page.waitForTimeout(200);
          await page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${theme}.png`) });
        }
        const overflow = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.ave-settings-scroll, [role="dialog"]')].map((element) => element.scrollWidth - element.clientWidth));
        expect(Math.max(...overflow)).toBeLessThanOrEqual(1);
      }
    };
    const list = (page: Page) => page.getByTestId("connection-list");
    /** The open page asks the other computer by itself. */
    const laptopHears = (text: string) => expect(list(pages.laptop)).toContainText(text, { timeout: 40_000 });

    await expect(list(pages.office)).toContainText("연결된 것이 없습니다");
    await expect(list(pages.office)).toContainText("전에 Tailscale로 연결한 컴퓨터가 있다면");
    await shoot("office", "01-empty");
    await pages.office.getByRole("tab", { name: "A2A 연결" }).click();
    await shoot("office", "02-tab");
    await pages.office.getByTestId("grant-work").click();
    const grant = pages.office.getByTestId("grant-work-dialog");
    await expect(grant.getByTestId("ngrok-install-guide")).toBeVisible();
    await shoot("office", "03-not-installed");
    await rename(putAway, join(bin, "ngrok"));
    await grant.getByTestId("ngrok-setup:check-again").click();
    await expect(grant.getByTestId("ngrok-install-guide")).toHaveCount(0);

    await grant.getByRole("checkbox", { name: "reports" }).click();
    await behave({ failure: "4018" });
    await grant.getByRole("button", { name: "열고 키 만들기" }).click();
    await expect(grant.getByTestId("work-ngrok-sign-in")).toContainText("ngrok config add-authtoken <토큰>", { timeout: 30_000 });
    await shoot("office", "04-not-signed-in");
    await behave({ failure: "108" });
    await grant.getByRole("button", { name: "다시 확인" }).click();
    await expect(grant.getByTestId("work-ngrok-problem")).toHaveText("ngrok 계정의 한도에 도달했습니다. 이 계정으로 켜 둔 다른 ngrok이 있으면 끄고 다시 시도하세요.", { timeout: 30_000 });
    await shoot("office", "05-limit");

    // It runs and never says that it is open: giving up ends it at once.
    await behave({ opens: false });
    await grant.getByRole("button", { name: "열고 키 만들기" }).click();
    await expect(grant.getByRole("status")).toContainText("여는 중");
    await shoot("office", "06-opening");
    await grant.getByRole("button", { name: "취소" }).click();
    await expect.poll(() => pages.office.evaluate(async () => {
      const read = await window.aveApi.ownComputers.snapshot();
      return read.ok ? read.snapshot.ngrok?.state : read.error;
    }), { timeout: 10_000 }).toBe("closed");

    await behave({});
    await pages.office.getByTestId("grant-work").click();
    await grant.getByRole("checkbox", { name: "reports" }).click();
    await grant.getByRole("button", { name: "열고 키 만들기" }).click();
    const key = pages.office.getByTestId("work-key-dialog");
    // Read from the page: this spec leaves the clipboard of the machine alone.
    const line = await key.getByTestId("work-key-line").textContent({ timeout: 30_000 }) ?? "";
    expect(line).toMatch(/^[0-9A-Z-]+ made-up-\d+\.example$/);
    await shoot("office", "07-key");
    await key.getByRole("button", { name: "닫기", exact: true }).click();
    await expect(pages.office.getByTestId("show-work-key")).toBeVisible();
    await shoot("office", "08-key-waiting");
    await pages.office.getByTestId("show-work-key").click();

    await pages.laptop.getByRole("tab", { name: "A2A 연결" }).click();
    await pages.laptop.getByTestId("enter-work-key").click();
    const connect = pages.laptop.getByTestId("connect-by-key-dialog");
    const submit = connect.getByRole("button", { name: "연결", exact: true });
    await connect.getByRole("textbox").fill("made-up.example");
    await submit.click();
    await expect(connect.getByRole("alert")).toContainText("연결 키 모양이 아닙니다");
    await shoot("laptop", "09-bad-key");
    await connect.getByRole("textbox").fill(line);
    await submit.click();
    await expect(connect).toHaveCount(0, { timeout: 30_000 });
    await expect(list(pages.laptop)).toContainText("officeA2A 연결 · 일을 맡김ngrok연결됨 · reports", { timeout: 30_000 });
    await shoot("laptop", "10-sender");

    // The key was used, so it is gone, and the page says who came.
    await expect(key).toHaveCount(0);
    const paired = pages.office.getByTestId("own-computer-paired");
    await expect(paired).toContainText("laptop에서 연결 키로 이 컴퓨터에 연결했습니다맡길 수 있는 폴더: reports.");
    await expect(list(pages.office)).toContainText(/A2A 연결 · 연결 키로 받기ngrok열려 있음 · .+까지/);
    const officeCut = list(pages.office).getByRole("button", { name: "laptop A2A 연결(ngrok) 끊기" });
    await expect(officeCut).toHaveCount(1);
    await shoot("office", "11-paired");
    await paired.getByRole("button", { name: "확인" }).click();
    await expect(paired).toHaveCount(0);

    // The key works once.
    await pages.laptop.getByRole("tab", { name: "A2A 연결" }).click();
    await pages.laptop.getByTestId("enter-work-key").click();
    await connect.getByRole("textbox").fill(line);
    await submit.click();
    await expect(connect.getByRole("alert")).toContainText("이미 썼거나", { timeout: 30_000 });
    await connect.getByRole("button", { name: "취소" }).click();
    await pages.laptop.getByRole("tab", { name: "연결 관리" }).click();

    // A button that takes the focus is not under an approval card. The card is a stand-in of its place and size.
    await setWindowSize(office.app, 480, 600, pages.office);
    const cardBottom = await pages.office.evaluate((testId) => {
      const card = document.createElement("div");
      card.dataset.testid = testId;
      card.style.cssText = "position:fixed;top:60px;right:8px;width:440px;height:300px;z-index:40;background:Canvas";
      document.querySelector('[data-testid="connection-list"]')?.closest("[data-approval-scope]")?.append(card);
      return card.getBoundingClientRect().bottom;
    }, TEST_IDS.approvalLaneCard);
    const scroller = pages.office.locator(".ave-settings-scroll");
    await expect.poll(() => scroller.evaluate((element) => Number.parseFloat(getComputedStyle(element).scrollPaddingTop))).toBeGreaterThan(200);
    await officeCut.focus();
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await pages.office.keyboard.press("Shift+Tab");
    const focused = await pages.office.evaluate(() => ({ name: document.activeElement?.getAttribute("aria-label"), top: document.activeElement?.getBoundingClientRect().top ?? 0 }));
    expect(focused.name).toBe("이 컴퓨터 닫기");
    expect(focused.top).toBeGreaterThanOrEqual(cardBottom);
    await pages.office.evaluate((testId) => { document.querySelector(`[data-testid="${testId}"]`)?.remove(); }, TEST_IDS.approvalLaneCard);

    // Closed while a message is on its way there: it waits, and both places say what is needed.
    await closeInlineSettings(laptop.app, pages.laptop);
    const composer = pages.laptop.getByTestId(TEST_IDS.composerTextarea);
    const who = pages.laptop.getByRole("combobox", { name: "누가 합니까" });
    const job = pages.laptop.getByTestId("given-job");
    await who.selectOption({ label: "office · ngrok" });
    await composer.fill("Sum up May");
    await expect(list(pages.office)).toContainText("닫았다가 다시 열면 새 연결 키가 필요할 수 있습니다.");
    await list(pages.office).getByRole("button", { name: "이 컴퓨터 닫기" }).click();
    await expect(list(pages.office)).toContainText("닫혀 있음", { timeout: 20_000 });
    await pages.laptop.getByRole("button", { name: "맡기기", exact: true }).click();
    await expect(job.getByRole("heading")).toContainText("office에 보내는 중", { timeout: 30_000 });
    const needsKey = "그 컴퓨터가 닫혀 있거나 주소가 바뀌었습니다. 그 컴퓨터의 새 연결 키를 넣어 주세요.";
    await expect(job.getByRole("status")).toHaveText(needsKey, { timeout: 30_000 });
    await expect(job.getByRole("button", { name: "다시 시도" })).toBeVisible();
    await expect(job.getByRole("button", { name: "연결 키 입력" })).toBeVisible();
    await shoot("laptop", "19-waiting-job");
    await shoot("office", "12-closed");
    await openInlineSettings(laptop.app, pages.laptop, "remote-surfaces");
    await laptopHears(needsKey);
    await shoot("laptop", "13-unreached");

    // Opened again it has another address, says so at once, and makes a key only at a press.
    await list(pages.office).getByRole("button", { name: "이 컴퓨터 열기" }).click();
    await shoot("office", "14-reopen");
    await grant.getByRole("button", { name: "열기", exact: true }).click();
    await expect(grant).toHaveCount(0, { timeout: 30_000 });
    const moved = pages.office.getByTestId("own-computer-moved");
    await expect(moved).toContainText("이 컴퓨터의 주소가 바뀌었습니다laptop에 새 연결 키를 넣어야");
    await expect(key).toHaveCount(0);
    await shoot("office", "20-moved");
    await moved.getByRole("button", { name: "새 키 만들기" }).click();
    const renewing = await key.getByTestId("work-key-line").textContent({ timeout: 30_000 }) ?? "";
    expect(renewing.split(" ")[1]).not.toBe(line.split(" ")[1]);
    await shoot("office", "21-renew-key");
    // The same connection on both sides, and the job goes there by itself.
    await list(pages.laptop).getByRole("button", { name: "office의 새 연결 키 입력" }).click();
    await connect.getByRole("textbox").fill(renewing);
    await submit.click();
    await expect(connect).toHaveCount(0, { timeout: 30_000 });
    await laptopHears("연결됨 · reports");
    await expect(list(pages.laptop).getByRole("button", { name: "office A2A 연결(ngrok) 끊기" })).toHaveCount(1);
    await expect(moved).toHaveCount(0);
    await expect(key).toHaveCount(0);
    await expect(paired).toHaveCount(0);
    await expect(officeCut).toHaveCount(1);
    await closeInlineSettings(laptop.app, pages.laptop);
    await expect(job.getByRole("heading")).not.toContainText("보내는 중", { timeout: 20_000 });
    // No model is set up in this app, so the job is over at once.
    await job.getByRole("button", { name: "닫기", exact: true }).click({ timeout: 30_000 });
    await expect(job).toHaveCount(0);

    // An ordinary key would replace the folders of the connected computer, and both dialogs say so.
    const replaces = "이미 연결한 컴퓨터에 쓰면 허용한 폴더가 지금 고른 폴더로 바뀝니다.";
    await pages.office.getByRole("tab", { name: "A2A 연결" }).click();
    await pages.office.getByTestId("grant-work").click();
    await expect(grant).toContainText(replaces);
    await grant.getByRole("checkbox", { name: "reports" }).click();
    await shoot("office", "22-grant-connected");
    await grant.getByRole("button", { name: "키 만들기", exact: true }).click();
    await expect(key).toContainText(replaces, { timeout: 30_000 });
    await shoot("office", "23-key-connected");
    await key.getByRole("button", { name: "키 없애기" }).click();
    await expect(key).toHaveCount(0);
    await pages.office.getByRole("tab", { name: "연결 관리" }).click();

    // Cut from the other side while a message is on its way there: the page and the job say that it is refused.
    await who.selectOption({ label: "office · ngrok" });
    await composer.fill("Sum up June");
    await officeCut.click();
    await pages.office.getByTestId("connection-question").getByRole("button", { name: "끊기" }).click();
    await expect(officeCut).toHaveCount(0);
    await pages.laptop.getByRole("button", { name: "맡기기", exact: true }).click();
    await expect(job.getByRole("status")).toHaveText("지금은 받지 않음 · 그 컴퓨터에서 끊었다면 새 연결 키가 필요합니다", { timeout: 30_000 });
    await expect(who.locator("option", { hasText: "office · ngrok · 지금은 받지 않음" })).toHaveCount(1);
    await shoot("laptop", "15-refused-job");
    await openInlineSettings(laptop.app, pages.laptop, "remote-surfaces");
    await expect(list(pages.laptop)).toContainText("officeA2A 연결 · 일을 맡김ngrok지금은 받지 않음");
    await shoot("laptop", "16-refused");

    // Connected again it is a new connection: the job of the old one is over, and can be given anew.
    await pages.office.getByRole("tab", { name: "A2A 연결" }).click();
    await pages.office.getByTestId("grant-work").click();
    await grant.getByRole("checkbox", { name: "reports" }).click();
    await grant.getByRole("button", { name: "키 만들기", exact: true }).click();
    const nextLine = await key.getByTestId("work-key-line").textContent({ timeout: 30_000 }) ?? "";
    await pages.laptop.getByRole("tab", { name: "A2A 연결" }).click();
    await pages.laptop.getByTestId("enter-work-key").click();
    await connect.getByRole("textbox").fill(nextLine);
    await submit.click();
    await expect(connect).toHaveCount(0, { timeout: 30_000 });
    await expect(list(pages.laptop)).toContainText("연결됨 · reports", { timeout: 30_000 });
    await expect(list(pages.laptop).getByRole("button", { name: "office A2A 연결(ngrok) 끊기" })).toHaveCount(1);
    await closeInlineSettings(laptop.app, pages.laptop);
    await expect(job.getByRole("heading")).toContainText("office에 맡기지 못했습니다");
    await expect(who.locator("option:checked")).toHaveText("office · ngrok · 연결 끊김");
    await shoot("laptop", "17-undelivered");
    await job.getByRole("button", { name: "다시 맡기기" }).click();
    await expect(composer).toHaveValue("Sum up June");
    await expect(who.locator("option:checked")).toHaveText("office · ngrok");
    await expect(job).toHaveCount(0);
    await openInlineSettings(laptop.app, pages.laptop, "remote-surfaces");
    await paired.getByRole("button", { name: "확인" }).click();

    // Cut on this side: gone there too, because it can be reached.
    await list(pages.laptop).getByRole("button", { name: "office A2A 연결(ngrok) 끊기" }).click();
    await shoot("laptop", "18-cut");
    await pages.laptop.getByTestId("connection-question").getByRole("button", { name: "끊기" }).click();
    await expect(list(pages.laptop)).toContainText("연결된 것이 없습니다");
    await expect(officeCut).toHaveCount(0, { timeout: 20_000 });
    await list(pages.office).getByRole("button", { name: "이 컴퓨터 닫기" }).click();
    await expect(list(pages.office)).toContainText("연결된 것이 없습니다", { timeout: 20_000 });
  } finally {
    for (const context of opened) await teardownSeededElectron(context);
  }
});
