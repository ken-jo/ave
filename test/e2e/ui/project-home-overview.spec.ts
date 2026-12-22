/**
 * The project home's overview in the running app (H PR6a, PR6b), seeded with real routines, runs, a work item and a chat, at
 * 1280x800, in github-light and github-dark:
 * a. one row per schedule item, each with a run track (a sink a step into its plate) holding its runs as marks, the track's
 *    label stating the real counts, and a status pill that says the status in words;
 * b. a routine whose run was refused for want of an approval is the signal pill (needs you), a failure the destructive pill,
 *    a run in progress (held open at the model) the running mark and the working pill, and every mark state clears 3:1 on the
 *    track while every pill's words clear 4.5:1 on their ground;
 * c. each mark is at least 8px wide, and the track is one tab stop the arrow keys walk, with a tooltip on the focused mark;
 * d. the 확인 필요 plate hosts the approval stack, its head card on the signal halo, unclipped by the plate, its scope line in full;
 * e. the recommended starts are flat chips with a hairline, and under the pointer a chip takes the raise;
 * f. the first visit says so; once the home has been left, 자리 비운 사이 counts the seeded runs since then in words;
 * g. 앞으로 24시간 draws the half-hourly routine as one band, a blocked routine's fire after midnight and a due work item as marks
 *    on a sink strip, each labelled, each clearing 3:1 on the strip, and lists them, a time after midnight named as tomorrow;
 * h. each routine row adds its success rate beside its one pill;
 * i. the recent chats list every project's newest with the project's name; the start band's chips come from the seeded state,
 *    a chip fills the input, the input opens a new chat with that text in its composer, and the latest-chat start reopens that
 *    chat with a draft in its own composer;
 * j. at 360px every plate stacks in one column, nothing runs past the home and the scope line reads in full.
 * The measured values go to the test's output as `project-home.json`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ElectronApplication } from "playwright";
import { openInlineSettings } from "./inline-settings.js";
import {
  applyScheme, buildIsolatedElectronEnv, buildLlmSettings, launchElectron, launchSeededElectron, MAIN_ENTRY, quitElectron, setWindowSize,
  teardownSeededElectron, type SeededElectronContext,
} from "./seeded-electron.js";

const CHAT_TITLE = "환불 API 응답 지연 원인 찾기";

/** An OpenAI-compatible endpoint that never answers a turn, so a routine fired against it stays running until the app closes. */
async function holdModel(): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "held-model", object: "model" }] }));
      return;
    }
    request.resume();
    response.on("close", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, server };
}

function seedRoutines(aveHome: string, now: number): void {
  const iso = (ms: number) => new Date(ms).toISOString();
  const minutes = (count: number) => count * 60_000;
  const ago = (count: number) => iso(now - minutes(count));
  const later = iso(now + minutes(20));
  // The daily items next fire tomorrow, so only the interval item has a queue today. The blocked item fires just after midnight:
  // outside today's queue, inside the next 24 hours.
  const tomorrow = iso(now + minutes(26 * 60));
  // Past the next local midnight and inside the next 24 hours, whatever the time the test runs at.
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const afterMidnight = iso(midnight.getTime() + Math.min(minutes(30), Math.floor((now + minutes(24 * 60) - midnight.getTime()) / 2)));
  const base = { trigger: "schedule", execution: "llm-session", prePrompt: "Summarize the project", createdAt: ago(600) };
  const runs = (id: string, statuses: readonly string[]) => statuses.map((status, index) => ({
    routineId: id, firedAt: ago((statuses.length - index) * 5),
    ...(status === "blocked" ? { status: "failed", reason: "routine-tool-calls-blocked" }
      : status === "failed" ? { status, reason: "provider timeout" }
      : status === "skipped" ? { status, reason: { code: "chat-busy" } } : { status }),
  }));
  const briefing = runs("briefing", Array.from({ length: 20 }, () => "done"));
  const ledger = runs("ledger", ["done", "done", "failed", "done", "done", "failed"]);
  // The last fire was stopped because every call it tried was refused: recorded as failed, shown as needing the user.
  const deps = runs("deps", ["done", "skipped", "done", "skipped", "blocked"]);
  const review = runs("review", ["done", "done", "done"]);
  mkdirSync(join(aveHome, "routine"), { recursive: true });
  writeFileSync(join(aveHome, "routine", "routines.json"), JSON.stringify({ version: 2, routines: [
    { ...base, id: "briefing", title: "아침 브리핑", schedule: { at: tomorrow, repeat: { kind: "daily" } }, lastFiredAt: briefing.at(-1)?.firedAt, runs: briefing },
    { ...base, id: "ledger", title: "정산 대사", schedule: { at: tomorrow, repeat: { kind: "daily" } }, lastFiredAt: ledger.at(-1)?.firedAt, runs: ledger,
      lastFailure: { kind: "error", reason: "provider timeout", firedAt: ledger.at(-1)?.firedAt, at: ledger.at(-1)?.firedAt } },
    { ...base, id: "deps", title: "의존성 점검", schedule: { at: afterMidnight, repeat: { kind: "daily" } }, lastFiredAt: deps.at(-1)?.firedAt, runs: deps,
      lastFailure: { kind: "error", reason: "routine-tool-calls-blocked", firedAt: deps.at(-1)?.firedAt, at: deps.at(-1)?.firedAt } },
    { ...base, id: "review", title: "PR 리뷰 요약", schedule: { at: later, repeat: { kind: "interval", intervalMs: minutes(30) } },
      lastFiredAt: review.at(-1)?.firedAt, runs: review },
  ] }));
}

/** A planned work item due in five hours, and one whose run completed 30 minutes ago (counted as done while away). */
function seedBoard(aveHome: string, now: number): void {
  const iso = (ms: number) => new Date(ms).toISOString();
  const created = iso(now - 86_400_000);
  mkdirSync(join(aveHome, "work-board"), { recursive: true });
  writeFileSync(join(aveHome, "work-board", "board.json"), JSON.stringify({ version: 1, nextId: 3, items: [
    { id: 1, title: "문서 정리 작업 계획", status: "planned", priority: "medium", due_at: iso(now + 5 * 3_600_000), created_at: created, updated_at: created },
    { id: 2, title: "릴리즈 노트 초안", status: "in_progress", priority: "medium", created_at: created, updated_at: iso(now - 1_800_000),
      runStatus: "completed", runId: "run-2", runUpdatedAt: iso(now - 1_800_000),
      runHistory: [{ runId: "run-2", startedAt: iso(now - 2_400_000), endedAt: iso(now - 1_800_000), status: "completed" }] },
  ] }));
}

/** Reads the home's plates, tracks, marks, pills and chips. */
function probe(page: Page) {
  return page.evaluate(() => {
    const parse = (value: string): [number, number, number, number] | null => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
    };
    const luminance = ([r, g, b]: number[]) => {
      const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
    };
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 1000) / 1000;
    };
    const mix = (top: number[], under: number[], alpha: number) => [0, 1, 2].map((i) => Math.round((top[i] ?? 0) * alpha + (under[i] ?? 0) * (1 - alpha)));
    /** The colour painted behind an element's content: its translucent backgrounds over the first opaque one. */
    const ground = (el: Element | null): number[] => {
      const stack: [number, number, number, number][] = [];
      let base: number[] = [255, 255, 255];
      for (let at = el; at; at = at.parentElement) {
        const c = parse(getComputedStyle(at).backgroundColor);
        if (!c || c[3] === 0) continue;
        if (c[3] >= 0.99) { base = c.slice(0, 3); break; }
        stack.push(c);
      }
      return stack.reverse().reduce((under, top) => mix(top, under, top[3]), base);
    };
    const colourOf = (value: string) => (parse(value) ?? [0, 0, 0, 0]).slice(0, 3);
    /** The one painted colour in a shadow list (the composed empty layers are transparent), for the queued mark's outline. */
    const shadowColour = (shadow: string) => {
      const painted = [...shadow.matchAll(/rgba?\([^)]*\)/g)].map((m) => parse(m[0])).filter((c) => c !== null && c[3] > 0);
      if (painted.length !== 1) throw new Error(`expected one painted shadow colour: ${shadow}`);
      return (painted[0] as number[]).slice(0, 3);
    };
    const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
    const plate = (id: string) => {
      const el = byId(id);
      if (!el) return null;
      const style = getComputedStyle(el);
      return { ground: ground(el), onPanel: contrast(ground(el), ground(el.parentElement)), shadow: style.boxShadow, border: style.borderTopWidth };
    };
    // Each state's silhouette and every colour it paints (a fill, or the --mark-queued outline), each against the track.
    const marks: Record<string, { shape: string; width: number; height: number; parts: number; onTrack: number; hit: { width: number; height: number }; animation: string; pulse: string }> = {};
    for (const trigger of Array.from(document.querySelectorAll<HTMLElement>("[data-run-state]"))) {
      const state = trigger.getAttribute("data-run-state") ?? "";
      if (marks[state]) continue;
      const mark = trigger.querySelector<HTMLElement>("[data-mark]");
      const track = trigger.closest("[data-testid='home-routine-track']");
      if (!mark || !track) continue;
      const box = mark.getBoundingClientRect();
      const hit = trigger.getBoundingClientRect();
      const painted: number[][] = [];
      for (const el of [mark, ...Array.from(mark.querySelectorAll<HTMLElement>("*"))]) {
        const style = getComputedStyle(el);
        const fill = parse(style.backgroundColor);
        if (fill && fill[3] > 0) painted.push(fill.slice(0, 3));
        if (style.boxShadow !== "none" && /inset/.test(style.boxShadow)) painted.push(shadowColour(style.boxShadow));
      }
      marks[state] = {
        shape: mark.getAttribute("data-mark-shape") ?? "",
        width: box.width,
        height: box.height,
        parts: mark.children.length,
        onTrack: Math.min(...painted.map((colour) => contrast(colour, ground(track)))),
        hit: { width: hit.width, height: hit.height },
        // The mark's own animation (its outline) and its pulsing part's: only the running fill pulses.
        animation: getComputedStyle(mark).animationName,
        pulse: getComputedStyle(mark.querySelector<HTMLElement>("[data-mark-pulse]") ?? mark).animationName,
      };
    }
    const track = document.querySelector("[data-testid='home-routine-track']");
    const pills: Record<string, { text: number; dot: number | null; shadow: string }> = {};
    for (const pill of Array.from(document.querySelectorAll<HTMLElement>("[data-testid='home-routine-status']"))) {
      const status = pill.getAttribute("data-status") ?? "";
      const pillGround = ground(pill);
      const dot = pill.querySelector<HTMLElement>("span[aria-hidden='true']");
      pills[status] = {
        text: contrast(colourOf(getComputedStyle(pill).color), pillGround),
        dot: dot ? contrast(colourOf(getComputedStyle(dot).backgroundColor), pillGround) : null,
        shadow: getComputedStyle(pill).boxShadow,
      };
    }
    // The next-24-hours strip: each mark's painted colour against the strip's sink.
    const strip = byId("home-next-day-strip");
    const stripMarks: Record<string, number> = {};
    for (const mark of Array.from(document.querySelectorAll<HTMLElement>("[data-testid='home-next-day-mark']"))) {
      const shape = mark.querySelector<HTMLElement>("[data-mark-shape]");
      const shapeName = shape?.getAttribute("data-mark-shape") ?? "";
      const painted = [shape, ...Array.from(shape?.querySelectorAll<HTMLElement>("*") ?? [])]
        .map((el) => (el ? parse(getComputedStyle(el).backgroundColor) : null)).filter((c): c is [number, number, number, number] => c !== null && c[3] > 0);
      if (!strip || painted.length === 0) continue;
      const onStrip = Math.min(...painted.map((c) => contrast(c.slice(0, 3), ground(strip))));
      stripMarks[shapeName] = Math.min(stripMarks[shapeName] ?? Number.POSITIVE_INFINITY, onStrip);
    }
    // A frequent routine's band: its colour against the strip.
    const bands = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='home-next-day-band']"))
      .map((band) => (strip ? contrast(colourOf(getComputedStyle(band).backgroundColor), ground(strip)) : 0));
    // The approval stack's scope line: never cut short.
    const scopeLine = byId("work-approvals-scope") as HTMLElement | null;
    const scope = scopeLine ? { clipped: scopeLine.scrollWidth - scopeLine.clientWidth, text: scopeLine.textContent ?? "" } : null;
    const awayPills = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='home-away-row'] > span:first-child")).map((pill) => ({
      text: contrast(colourOf(getComputedStyle(pill).color), ground(pill)),
      dot: (() => { const dot = pill.querySelector<HTMLElement>("span[aria-hidden='true']"); return dot ? contrast(colourOf(getComputedStyle(dot).backgroundColor), ground(pill)) : null; })(),
    }));
    const chip = byId("home-start-chip");
    const head = byId("work-approval-head");
    const approvals = byId("project-home-work-approvals");
    const headBox = head?.getBoundingClientRect();
    const approvalsBox = approvals?.getBoundingClientRect();
    // The depth census on the home (docs/DESIGN.md, Depth): a blurred inset shadow is a marked recess, and no recess sits in one.
    const unmarkedRecesses: string[] = [];
    const nestedRecesses: string[] = [];
    let recesses = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-testid='project-home'] *"))) {
      const shadow = getComputedStyle(el).boxShadow;
      const blurredInset = shadow.split(/,(?![^(]*\))/).some((layer) => /inset/.test(layer) && Number(/\)\s+-?[\d.]+px\s+-?[\d.]+px\s+([\d.]+)px/.exec(layer)?.[1] ?? 0) > 0);
      const recess = el.getAttribute("data-depth")?.startsWith("sink") ?? false;
      const name = el.getAttribute("data-testid") ?? el.className.toString().slice(0, 60);
      if (blurredInset) recesses += 1;
      if (blurredInset && !recess) unmarkedRecesses.push(name);
      if (recess && el.parentElement?.closest("[data-depth^='sink']")) nestedRecesses.push(name);
    }
    return {
      census: { unmarkedRecesses, nestedRecesses },
      recesses,
      plates: {
        start: plate("project-home-start"), recent: plate("project-home-recent"), approvals: plate("project-home-work-approvals"),
        away: plate("project-home-away"), nextDay: plate("project-home-next-day"), routines: plate("project-home-routines"), surfaces: plate("project-home-surfaces"),
      },
      strip: strip ? { sinkOnPlate: contrast(ground(strip), ground(strip.parentElement)), depth: strip.getAttribute("data-depth") } : null,
      stripMarks,
      bands,
      scope,
      awayPills,
      track: track ? { sinkOnPlate: contrast(ground(track), ground(track.parentElement)), shadow: getComputedStyle(track).boxShadow } : null,
      marks,
      pills,
      chip: chip ? {
        border: getComputedStyle(chip).borderTopWidth,
        borderOnGround: contrast(colourOf(getComputedStyle(chip).borderTopColor), ground(chip.parentElement)),
        shadow: getComputedStyle(chip).boxShadow,
      } : null,
      approvalHead: head ? { shadow: getComputedStyle(head).boxShadow, insidePlate: !!approvalsBox && !!headBox && headBox.left >= approvalsBox.left && headBox.right <= approvalsBox.right } : null,
      approvalsOverflow: approvals ? getComputedStyle(approvals).overflow : null,
    };
  });
}

let context: SeededElectronContext | undefined;
let held: Server | undefined;
test.afterEach(async () => {
  if (context) await teardownSeededElectron(context, { terminate: true });
  context = undefined;
  held?.closeAllConnections();
  held?.close();
  held = undefined;
});

test("the project home shows where to start, the recent chats, what needs you, what happened while away, the next 24 hours and each routine's runs and health, in light and dark", async () => {
  const testInfo = test.info();
  test.setTimeout(240_000);
  const model = await holdModel();
  held = model.server;
  const settings = buildLlmSettings("openai-compatible", "held-model");
  const llm = settings.llm as { vendors: Record<string, { baseUrl?: string }> };
  llm.vendors["openai-compatible"] = { ...llm.vendors["openai-compatible"], baseUrl: model.baseUrl };
  const seededAt = Date.now();
  const first = await launchSeededElectron({
    settings,
    seedApiKey: true,
    sessionTitle: CHAT_TITLE,
    historyRows: [{ role: "user", content: "응답 지연 원인을 찾아줘", createdAt: seededAt - 60_000 }],
    prepareHome: (aveHome) => {
      seedRoutines(aveHome, seededAt);
      seedBoard(aveHome, seededAt);
    },
  });
  context = first;
  // Files written outside Ave are held by home trust until the user approves them; the stores read them on restart.
  const review = await openInlineSettings(first.app, first.page, "permissions");
  const pending = review.getByTestId("home-trust-row").filter({ hasText: "routine/routines.json" });
  await pending.getByTestId("home-trust-approve").click();
  await expect(pending).toHaveCount(0);
  const board = review.getByTestId("home-trust-row").filter({ hasText: "work-board/board.json" });
  if (await board.count() > 0) {
    await board.getByTestId("home-trust-approve").click();
    await expect(board).toHaveCount(0);
  }
  // f. The first visit says so, with no counts.
  await first.page.getByTestId("sidebar-project-home").click();
  const firstHome = first.page.getByTestId("project-home");
  await expect(firstHome.getByTestId("home-away-first-visit")).toBeVisible({ timeout: 30_000 });
  await expect(firstHome.getByTestId("home-away-row")).toHaveCount(0);
  const projectRoot = (await firstHome.getByTestId("project-home-path").textContent()) ?? "";
  expect(projectRoot).not.toBe("");
  // Leaving the home records the visit; then the record is moved back three hours, before every seeded run, as if the user had
  // last looked then.
  await first.page.getByTestId("pane-close").first().click();
  await expect(firstHome).toHaveCount(0);
  const awaySince = new Date(seededAt - 3 * 3_600_000).toISOString();
  await first.page.evaluate(async ({ root, at }) => {
    const api = (window as unknown as { aveApi: { getSettings(): Promise<{ system?: { homeSeenAtByProject?: Record<string, string> } }>; updateSettings(patch: unknown): Promise<unknown> } }).aveApi;
    const recorded = (await api.getSettings()).system?.homeSeenAtByProject ?? {};
    const keys = Object.keys(recorded);
    if (keys.length !== 1) throw new Error(`expected the one visit just recorded, got ${JSON.stringify(recorded)} for ${root}`);
    await api.updateSettings({ system: { homeSeenAtByProject: { [keys[0] as string]: at } } });
  }, { root: projectRoot, at: awaySince });
  await quitElectron(first.app);
  const app: ElectronApplication = await launchElectron({
    args: [MAIN_ENTRY, `--user-data-dir=${first.userDataDir}`, "--no-sandbox"],
    env: buildIsolatedElectronEnv({
      HOME: first.tempHome, USERPROFILE: first.tempHome, AVE_HOME: first.aveHome, AVE_DEV: "1", AVE_E2E: "1",
      AVE_MAIN_ENTRY: MAIN_ENTRY, NODE_ENV: "test", ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    }),
    timeout: 30_000,
  });
  const page = await app.firstWindow();
  context = { ...first, app, page };
  await page.getByTestId("main-toolbar").first().waitFor({ timeout: 60_000 });
  await setWindowSize(app, 1280, 800, page);

  await page.getByTestId("sidebar-project-home").click();
  const home = page.getByTestId("project-home");
  await expect(home.getByTestId("home-routine-row")).toHaveCount(4, { timeout: 30_000 });

  // A run held open at the model: the routine is running until the app closes.
  const fired = await page.evaluate(() => (window as unknown as { aveApi: { triggerRoutineNow(id: string): Promise<{ ok: boolean }> } }).aveApi.triggerRoutineNow("review"));
  expect(fired.ok).toBe(true);
  const row = (id: string) => home.locator(`[data-testid="home-routine-row"][data-routine-id="${id}"]`);
  await expect(row("review").getByTestId("home-routine-status")).toHaveAttribute("data-status", "running", { timeout: 30_000 });

  // a. Each track says its real counts.
  await expect(row("briefing").getByTestId("home-routine-track")).toHaveAttribute("aria-label", "아침 브리핑 실행: 완료 20, 확인 필요 0, 실패 0, 건너뜀 0, 실행 중 0, 예정 0. 트랙에는 최근 20개와 다음 예정 0개를 표시합니다");
  await expect(row("ledger").getByTestId("home-routine-track")).toHaveAttribute("aria-label", "정산 대사 실행: 완료 4, 확인 필요 0, 실패 2, 건너뜀 0, 실행 중 0, 예정 0. 트랙에는 최근 6개와 다음 예정 0개를 표시합니다");
  await expect(row("deps").getByTestId("home-routine-track")).toHaveAttribute("aria-label", "의존성 점검 실행: 완료 2, 확인 필요 1, 실패 0, 건너뜀 2, 실행 중 0, 예정 0. 트랙에는 최근 5개와 다음 예정 0개를 표시합니다");
  await expect(row("review").getByTestId("home-routine-track")).toHaveAttribute("aria-label", /^PR 리뷰 요약 실행: 완료 3, 확인 필요 0, 실패 0, 건너뜀 0, 실행 중 1, 예정 \d+\. 트랙에는 최근 4개와 다음 예정 [0-4]개를 표시합니다$/);
  // b. The statuses in words.
  await expect(row("deps").getByTestId("home-routine-status")).toHaveText("확인 필요");
  await expect(row("deps").getByTestId("home-routine-status")).toHaveAttribute("data-signal", "routine");
  // h. One pill per row: the latest fire broke once (not twice in a row), so the pill says failed; the rate stands beside it.
  await expect(row("ledger").getByTestId("home-routine-status")).toHaveText("실패");
  await expect(row("ledger").getByTestId("home-routine-health")).toHaveText("성공 67%");
  await expect(row("briefing").getByTestId("home-routine-health")).toHaveText("성공 100%");
  // done, done and the blocked fire ran; the two skips did not.
  await expect(row("deps").getByTestId("home-routine-health")).toHaveText("성공 67%");
  await expect(row("review").getByTestId("home-routine-status")).toHaveText("실행 중");
  await expect(row("briefing").getByTestId("home-routine-status")).toHaveText("정상");
  // d. The approval stack: the routine that needs you is its head card, the signal there as on its row; only the run that broke
  // is danger.
  const stack = home.getByTestId("project-home-work-approvals");
  await expect(stack.getByTestId("work-approval-head")).toBeVisible();
  const stackChip = (title: string) => stack.locator("[data-approval-key]").filter({ hasText: title }).getByTestId("work-approval-kind");
  await expect(stackChip("의존성 점검")).toHaveAttribute("data-signal", "routine");
  await expect(stackChip("의존성 점검")).toHaveText("루틴 주의");
  await expect(stackChip("정산 대사")).toHaveText("루틴 실패");
  // i. The recent chats: every project's newest, each with its project's name.
  const recentChat = home.getByTestId("home-recent-chat").filter({ hasText: CHAT_TITLE });
  await expect(recentChat).toHaveCount(1);
  await expect(recentChat.getByTestId("home-recent-chat-project")).toHaveText("기본 프로젝트");
  // f. 자리 비운 사이 since the record: 20 + 4 + 2 + 3 routine fires done and the work run completed, 2 that broke, 1 stopped for
  // an approval.
  const awayCard = home.getByTestId("project-home-away");
  await expect(awayCard.locator("[data-testid='home-away-row'][data-away='completed']")).toHaveAttribute("data-count", "30");
  await expect(awayCard.locator("[data-testid='home-away-row'][data-away='failed']")).toHaveAttribute("data-count", "2");
  await expect(awayCard.locator("[data-testid='home-away-row'][data-away='needs-you']")).toHaveAttribute("data-count", "1");
  await expect(awayCard.locator("[data-testid='home-away-row'][data-away='needs-you']")).toContainText("확인 필요 1");
  // In the app's language, whatever the system's.
  await expect(awayCard.getByTestId("home-away-since")).toHaveText(/^\d{4}\. \d{1,2}\. \d{1,2}\. .+ 이후$/);
  // g. The next 24 hours: the half-hourly item's fires as one band (not a mark a half hour), the blocked item's fire after
  // midnight (the signal, named as tomorrow), the due work item.
  const nextDay = home.getByTestId("project-home-next-day");
  const strip = nextDay.getByTestId("home-next-day-strip");
  await expect(strip).toHaveAttribute("data-depth", "sink");
  await expect(strip.getByTestId("home-next-day-band")).toHaveCount(1);
  await expect(strip.getByTestId("home-next-day-band")).toHaveAttribute("data-id", "review");
  await expect(strip.getByTestId("home-next-day-band")).toHaveAttribute("aria-label", /^PR 리뷰 요약: \d+회, \d\d:\d\d–(내일 )?\d\d:\d\d$/);
  await expect(strip.getByTestId("home-next-day-mark")).toHaveCount(2);
  await expect(strip.locator("[data-testid='home-next-day-mark'][data-needs-you='true']")).toHaveCount(1);
  await expect(strip.locator("[data-testid='home-next-day-mark'][data-needs-you='true']")).toHaveAttribute("aria-label", /^내일 \d\d:\d\d 의존성 점검 · 확인 필요$/);
  for (const label of await strip.getByTestId("home-next-day-mark").evaluateAll((marks) => marks.map((mark) => mark.getAttribute("aria-label") ?? ""))) {
    expect(label, "every mark names what it holds").toMatch(/^(내일 )?\d\d:\d\d .+/);
  }
  const nextRows = nextDay.getByTestId("home-next-day-row");
  await expect(nextRows.first()).toHaveAttribute("data-id", "deps");
  // A time after midnight says tomorrow, so the list never reads as going backwards.
  await expect(nextRows.first().getByTestId("home-next-day-when")).toHaveText(/^내일\d\d:\d\d$/);
  await expect(nextDay.locator("[data-testid='home-next-day-row'][data-kind='due']")).toContainText("문서 정리 작업 계획");
  await expect(nextDay.locator("[data-testid='home-next-day-row'][data-id='review']")).toContainText(/외 \d+회/);
  await expect(nextDay.getByTestId("home-next-day-counts")).toHaveText(/^실행 \d+ · 마감 1$/);
  // i. The recommended starts, from the seeded state, in their fixed order.
  const chips = home.getByTestId("home-start-chip");
  await expect(chips).toHaveCount(4);
  expect(await chips.evaluateAll((all) => all.map((chip) => chip.getAttribute("data-chip")))).toEqual(["routine-failing", "approvals", "away", "latest-chat"]);
  await expect(chips.nth(0)).toContainText("\"정산 대사\" 루틴이 실패하는 원인을 찾아 고쳐 줘");
  await expect(chips.nth(0)).toContainText("최근 실행 실패");
  await expect(chips.nth(2)).toContainText("자리 비운 사이 33건");
  // The latest chat the user had: the suggestions session is newer, but it holds cards, not a conversation to continue.
  await expect(chips.nth(3)).toContainText(`"${CHAT_TITLE}" 대화에서 하던 일을 이어서 하자`);

  // c. Keyboard: one tab stop per track, the arrow keys walk the marks, the focused mark names its run in a tooltip.
  const ledgerTrack = row("ledger").getByTestId("home-routine-track");
  await ledgerTrack.locator("[data-run-state][tabindex='0']").focus();
  await page.keyboard.press("ArrowLeft");
  const focused = ledgerTrack.locator("[data-run-state]:focus");
  /** The tooltip the focused mark names as its description: the one open for it. */
  const tooltipOf = async () => {
    await expect(focused).toHaveAttribute("aria-describedby", /.+/);
    return page.locator(`[id="${await focused.getAttribute("aria-describedby")}"]`);
  };
  await expect(focused).toHaveAttribute("data-run-state", "done");
  await expect(await tooltipOf()).toContainText("완료");
  await page.keyboard.press("End");
  await expect(focused).toHaveAttribute("data-run-state", "failed");
  await expect(await tooltipOf()).toContainText("실행 실패");
  await expect(ledgerTrack.locator("[data-run-state][tabindex='0']")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("run-mark-tooltip")).toHaveCount(0);
  // Opened by the pointer, the tooltip can be hovered itself and Escape dismisses it (WCAG 1.4.13).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const hoverMark = row("briefing").getByTestId("run-mark").last();
  await hoverMark.hover();
  const hoverTip = page.getByTestId("run-mark-tooltip");
  await expect(hoverTip).toBeVisible();
  await hoverTip.hover();
  await page.waitForTimeout(300);
  await expect(hoverTip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hoverTip).toHaveCount(0);
  await page.mouse.move(0, 0);

  const out = testInfo.outputPath("measure");
  mkdirSync(out, { recursive: true });
  const measured: Record<string, unknown> = {};
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(page, mode, scheme);
    await page.waitForTimeout(400);
    const rest = await probe(page);
    const chip = home.getByTestId("home-start-chip").first();
    await chip.hover();
    await page.waitForTimeout(400);
    const hovered = await chip.evaluate((el) => ({ shadow: getComputedStyle(el).boxShadow, border: getComputedStyle(el).borderTopColor }));
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(out, `project-home-${scheme}.png`) });
    measured[scheme] = { ...rest, chipHover: hovered };

    expect(rest.census, `${scheme}: depth census`).toEqual({ unmarkedRecesses: [], nestedRecesses: [] });
    // The census sees the recesses it judges: the start input, the next-24-hours strip and the four run tracks at least.
    expect(rest.recesses, `${scheme}: recesses found`).toBeGreaterThanOrEqual(6);
    for (const plate of Object.values(rest.plates)) {
      expect(plate, `${scheme}: plate`).not.toBeNull();
      expect(plate?.border, `${scheme}: plates draw no border`).toBe("0px");
      expect(plate?.shadow, `${scheme}: plates are shadow-only`).not.toBe("none");
    }
    expect(rest.track?.sinkOnPlate ?? 0, `${scheme}: track a step into its plate`).toBeGreaterThanOrEqual(1.06);
    expect(rest.strip?.sinkOnPlate ?? 0, `${scheme}: strip a step into its plate`).toBeGreaterThanOrEqual(1.06);
    // g. Every mark kind on the strip clears 3:1 on it (the due time's short bar and the needs-you diamond), and so does the band.
    expect(Object.keys(rest.stripMarks).sort(), `${scheme}: strip mark kinds`).toEqual(["diamond", "short"]);
    expect(rest.bands, `${scheme}: one band`).toHaveLength(1);
    for (const band of rest.bands) expect(band, `${scheme}: band on the strip`).toBeGreaterThanOrEqual(3);
    // d. The stack's scope line reads in full in the three-column row.
    expect(rest.scope?.clipped, `${scheme}: scope line not cut short (${rest.scope?.text})`).toBeLessThanOrEqual(0);
    expect(rest.scope?.text, `${scheme}: scope line`).toMatch(/^업무 승인 · 이 프로젝트 \d+ · 공통 \d+$/);
    for (const [shape, onStrip] of Object.entries(rest.stripMarks)) {
      expect(onStrip, `${scheme}: ${shape} strip mark on the strip`).toBeGreaterThanOrEqual(3);
    }
    expect(rest.awayPills, `${scheme}: away pills`).toHaveLength(3);
    for (const pill of rest.awayPills) {
      expect(pill.text, `${scheme}: away pill words`).toBeGreaterThanOrEqual(4.5);
      if (pill.dot !== null) expect(pill.dot, `${scheme}: away pill dot`).toBeGreaterThanOrEqual(3);
    }
    expect(Object.keys(rest.marks).sort(), `${scheme}: every mark state on screen`).toEqual(["done", "failed", "needs-you", "running", "skipped"].concat(
      Object.keys(rest.marks).includes("queued") ? ["queued"] : []).sort());
    for (const [state, mark] of Object.entries(rest.marks)) {
      expect(mark.width, `${scheme}: ${state} mark width`).toBeGreaterThanOrEqual(8);
      expect(mark.onTrack, `${scheme}: ${state} mark on the track`).toBeGreaterThanOrEqual(3);
      // The pointer aims at the mark's whole column: the track's height and the full pitch.
      expect(mark.hit.height, `${scheme}: ${state} hit column height`).toBeGreaterThanOrEqual(24);
      expect(mark.hit.width, `${scheme}: ${state} hit column width`).toBeGreaterThanOrEqual(10);
    }
    // No state is told by colour alone: each draws its own silhouette; running pulses (motion is allowed in this run).
    const shapes = Object.fromEntries(Object.entries(rest.marks).map(([state, mark]) => [state, mark.shape]));
    expect(new Set(Object.values(shapes)).size, `${scheme}: one silhouette per state ${JSON.stringify(shapes)}`).toBe(Object.keys(shapes).length);
    expect(rest.marks.failed?.parts, `${scheme}: failed is the broken bar`).toBe(2);
    expect(rest.marks.running?.pulse, `${scheme}: the running fill pulses`).toBe("ave-working-pulse");
    expect(rest.marks.running?.animation, `${scheme}: the running outline holds still`).toBe("none");
    expect(rest.marks["needs-you"]?.shape, `${scheme}: the blocked fire is the needs-you diamond`).toBe("diamond");
    for (const [status, pill] of Object.entries(rest.pills)) {
      expect(pill.text, `${scheme}: ${status} pill words`).toBeGreaterThanOrEqual(4.5);
      if (pill.dot !== null) expect(pill.dot, `${scheme}: ${status} pill dot`).toBeGreaterThanOrEqual(3);
      // Flat: a pill draws no shadow of its own, except the needs-you dot's ring, which is on the dot.
      expect(pill.shadow, `${scheme}: ${status} pill is flat`).toBe("none");
    }
    expect(Object.keys(rest.pills).sort()).toEqual(["failed", "needs-you", "ok", "running"]);
    expect(rest.approvalHead?.shadow ?? "", `${scheme}: the head card carries the halo`).toMatch(/rgba?\(/);
    expect(rest.approvalHead?.insidePlate, `${scheme}: the head card sits inside its plate`).toBe(true);
    expect(rest.approvalsOverflow, `${scheme}: the plate does not clip the halo`).toBe("visible");
    expect(rest.chip?.border, `${scheme}: chip hairline at rest`).toBe("1px");
    expect(hovered.shadow, `${scheme}: chip raises under the pointer`).not.toBe(rest.chip?.shadow);
  }
  // The narrowest window: the plates stack in one column and every track stays inside its plate (it wraps to a line of its own
  // and shrinks to its marks' width rather than run past the edge).
  await applyScheme(page, "light", "github-light");
  await setWindowSize(app, 360, 800, page);
  await page.waitForTimeout(400);
  const narrow = await home.evaluate((root) => {
    const plate = root.querySelector<HTMLElement>("[data-testid='project-home-routines']");
    const planes = root.querySelector<HTMLElement>("[data-testid='project-home-planes']");
    const startRow = root.querySelector<HTMLElement>("[data-testid='project-home-row-start']");
    if (!plate || !planes || !startRow) throw new Error("no routines plate");
    const inner = plate.getBoundingClientRect();
    const tracks = Array.from(plate.querySelectorAll<HTMLElement>("[data-testid='home-routine-track']")).map((track) => {
      const box = track.getBoundingClientRect();
      return { left: box.left - inner.left, right: inner.right - box.right, width: box.width, scroll: track.scrollWidth - track.clientWidth };
    });
    const columns = Math.max(getComputedStyle(planes).gridTemplateColumns.split(" ").length, getComputedStyle(startRow).gridTemplateColumns.split(" ").length);
    const name = root.querySelector<HTMLElement>("[data-testid='project-home-title']");
    const titleClipped = name ? name.scrollWidth - name.clientWidth : Number.NaN;
    const edge = root.getBoundingClientRect().right;
    const past = Array.from(root.querySelectorAll<HTMLElement>("*")).filter((el) => el.getBoundingClientRect().right > edge + 0.5)
      .map((el) => `${el.tagName}.${el.getAttribute("data-testid") ?? String(el.className).slice(0, 50)}:${Math.round(el.getBoundingClientRect().right - edge)}`).slice(0, 12);
    const scopeLine = root.querySelector<HTMLElement>("[data-testid='work-approvals-scope']");
    const scopeClipped = scopeLine ? scopeLine.scrollWidth - scopeLine.clientWidth : Number.NaN;
    return { scopeClipped, plateWidth: inner.width, columns, tracks, plateOverflow: plate.scrollWidth - plate.clientWidth, homeOverflow: root.scrollWidth - root.clientWidth, past, rootWidth: root.clientWidth, titleClipped };
  });
  measured.narrow = narrow;
  expect(narrow.columns, "one column at the narrowest window").toBe(1);
  expect(narrow.plateOverflow, "routines plate does not overflow").toBeLessThanOrEqual(0);
  expect(narrow.titleClipped, "the project name is not cut short by the controls").toBeLessThanOrEqual(0);
  expect(narrow.homeOverflow, `home does not overflow ${JSON.stringify(narrow.past)}`).toBeLessThanOrEqual(0);
  for (const track of narrow.tracks) {
    expect(track.right, `track inside its plate ${JSON.stringify(track)}`).toBeGreaterThanOrEqual(0);
    expect(track.scroll, "track does not clip its marks").toBeLessThanOrEqual(0);
  }
  expect(narrow.scopeClipped, "the stack's scope line is not cut short at the narrowest window").toBeLessThanOrEqual(0);
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(page, mode, scheme);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(out, `project-home-narrow-${scheme}.png`) });
  }
  await applyScheme(page, "light", "github-light");

  // i. A chip fills the input and sends nothing; the input opens a new chat with the text in its composer.
  await setWindowSize(app, 1280, 800, page);
  const away = home.getByTestId("home-start-chip").filter({ hasText: "자리 비운 사이" });
  await away.click();
  const input = home.getByTestId("home-start-input");
  await expect(input).toHaveValue("자리 비운 사이 끝난 일과 실패한 일을 요약해 줘");
  await expect(input).toBeFocused();
  await input.fill("정산 대사 실패 원인 정리해 줘");
  await home.getByTestId("home-start-submit").click();
  await expect(page.getByTestId("project-home")).toHaveCount(0);
  await expect(page.getByTestId("composer-textarea").first()).toHaveValue("정산 대사 실패 원인 정리해 줘");

  // i. The latest-chat start reopens that chat, not a new one, with a draft in its own composer, unsent.
  await page.getByTestId("sidebar-project-home").click();
  const again = page.getByTestId("project-home");
  const chatId = await again.getByTestId("home-recent-chat").filter({ hasText: CHAT_TITLE }).getAttribute("data-session-id");
  expect(chatId).toBeTruthy();
  await again.locator("[data-testid='home-start-chip'][data-chip='latest-chat']").click();
  await expect(page.getByTestId("project-home")).toHaveCount(0);
  await expect(page.getByTestId(`sidebar-session-${chatId}`)).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("composer-textarea").first()).toHaveValue("하던 일을 이어서 하자.");

  // A draft the user left in that chat is theirs: the start keeps it as it is and puts the caret there. A new
  // chat from the home starts empty in a tile of its own; the draft waits in the first tile, whose composer is hidden meanwhile.
  const composer = page.getByTestId("composer-textarea").first();
  await composer.fill("내가 쓰던 초안: 환불 지연 재현 절차");
  await page.getByTestId("sidebar-project-home").click();
  await page.getByTestId("project-home").getByTestId("project-home-new-chat").click();
  await expect(page.locator("[data-testid='composer-textarea']:visible")).toHaveValue("");
  await expect(page.getByTestId(`sidebar-session-${chatId}`)).not.toHaveAttribute("aria-current", "page");
  await page.getByTestId("sidebar-project-home").click();
  await page.getByTestId("project-home").locator("[data-testid='home-start-chip'][data-chip='latest-chat']").click();
  await expect(page.getByTestId(`sidebar-session-${chatId}`)).toHaveAttribute("aria-current", "page");
  await expect(composer).toHaveValue("내가 쓰던 초안: 환불 지연 재현 절차");
  await expect(composer).toBeFocused();

  writeFileSync(join(out, "project-home.json"), `${JSON.stringify(measured, null, 2)}\n`);
  console.log(`[project-home] ${JSON.stringify(measured)}`);
});
