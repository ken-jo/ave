import { sendRendererEvent } from "./renderer-events.js";
// Pin composer and queue structure from docs/blueprints/composer-redesign-message-queue.md.
// Queue delivery uses a loopback provider so both turns finish without live credentials.
import { test, expect, type ElectronFixtures } from './fixtures.js';
import type { Locator } from "@playwright/test";
import { TEST_IDS, testIdSelector } from "../../../src/shared/test-ids.js";
import { createServer, type ServerResponse } from 'node:http';
import type { ChatStreamEvent } from "../../../src/lib/chat-stream-state.js";
import type { AddressInfo } from 'node:net';
import { buildLlmSettings, setWindowSize } from './seeded-electron.js';
import type { AveApi } from "../../../src/ui/renderer/types.js";
import { NEW_CHAT_FOCUS_SETTLE_MS } from "../../../src/ui/renderer/components/new-chat-focus-hold.js";

// Scope locators to the main dock because the side chat renders the same controls and test ids.
const MAIN = '[data-composer-surface="main"] ';


test('idle: composer input-bar contains textarea only (no Send/Stop/Guide buttons)', async ({ mainWindow }) => {
  const textarea = mainWindow.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
  await expect(textarea).toBeVisible();

  const inputBar = mainWindow.locator(MAIN + testIdSelector(TEST_IDS.composerInputBar));
  await expect(inputBar).toBeVisible();
  const buttonsInsideInputBar = inputBar.locator('> button');
  await expect(buttonsInsideInputBar).toHaveCount(0);
});

test('idle: unified InputActionBar 가 TokenRing + Send 를 표시', async ({ mainWindow }) => {
  const row = mainWindow.locator(MAIN + '[data-testid="input-action-bar"]');
  await expect(row).toBeVisible();
  await expect(row.getByTestId("iab-status-ring")).toBeVisible();

  const sendBtn = mainWindow.locator(MAIN + '[data-testid="composer-send-button"]');
  await expect(sendBtn).toBeVisible();
});

test('idle: cancel button 미노출 (busy 일 때만)', async ({ mainWindow }) => {
  // Stop is a state of the shared turn control while busy with an empty draft.
  const cancelBtn = mainWindow.locator(MAIN + '[data-testid="composer-cancel-button"]');
  await expect(cancelBtn).toHaveCount(0);
});

test('idle: MessageQueuePanel 미렌더 (큐 비어 있음 sentinel)', async ({ mainWindow }) => {
  const panel = mainWindow.locator(MAIN + '[data-testid="message-queue-panel"]');
  await expect(panel).toHaveCount(0);
});

test.describe('renderer debug stream env', () => {
  test.use({ launchEnv: { AVE_DEV_CONSOLE: '1' } });

  test('dev console flag does not enable renderer debugStream by default', async ({ mainWindow }) => {
    const env = await mainWindow.evaluate(() => {
      const ave = (window as unknown as {
        ave?: {
          env?: {
            isDev?: boolean;
            isE2E?: boolean;
            enableDevConsole?: boolean;
            debugStream?: boolean;
          };
        };
      }).ave;
      return ave?.env ?? null;
    });

    expect(env).toMatchObject({
      isDev: true,
      isE2E: true,
      enableDevConsole: true,
      debugStream: false,
    });
    await expect.poll(() => mainWindow.evaluate(() => Boolean(document.getElementById('eruda')?.shadowRoot))).toBe(true);
    const fonts = await mainWindow.evaluate(async () => {
      const faces = await document.fonts.load('12px "eruda-icon"');
      return faces.map(face => ({ family: face.family, status: face.status }));
    });
    expect(fonts).toContainEqual({ family: 'eruda-icon', status: 'loaded' });
  });
});

test('InputActionBar: command → attach leading controls and reasoning status are visible', async ({ mainWindow }) => {
  const attachBtn = mainWindow.locator(MAIN + '[data-testid="iab-attach-button"]');
  await expect(attachBtn).toBeVisible();
  const leadingIds = await mainWindow.locator('[data-testid="iab-leading"] [data-testid]').evaluateAll(
    (nodes) => nodes.map((node) => node.getAttribute('data-testid')),
  );
  expect(leadingIds).toEqual([
    'slash-picker-trigger',
    'iab-attach-button',
  ]);
  await expect(mainWindow.locator('[data-testid="iab-status-reasoning"]')).toBeVisible();
});

test('큐 항목 수정 (더블클릭) — input 진입 + Enter commit', async ({ mainWindow }) => {
  // Wait for the queue store exposed by the development E2E harness rather than skipping.
  await mainWindow.waitForFunction(
    () => typeof (window as unknown as { __ave_message_queue_store__?: { add?: unknown } })
      .__ave_message_queue_store__?.add === "function",
  );
  await mainWindow.evaluate(() => {
    (window as unknown as { __ave_message_queue_store__: { add: (text: string) => void } })
      .__ave_message_queue_store__.add("original text");
  });
  const row = mainWindow.locator(MAIN + '[data-testid="message-queue-row-text"]').first();
  await expect(row).toBeVisible();
  await row.dblclick();
  const input = mainWindow.locator(MAIN + '[data-testid="message-queue-row-edit"]');
  await expect(input).toBeVisible();
  await input.fill("edited text");
  await input.press("Enter");
  await expect(mainWindow.locator(MAIN + '[data-testid="message-queue-row-text"]').first()).toContainText("edited text");
});

test('queue reorder keeps row focus and updates accessible positions', async ({ mainWindow, t }: Pick<ElectronFixtures, 'mainWindow' | 't'>) => {
  await mainWindow.waitForFunction(
    () => typeof (window as unknown as { __ave_message_queue_store__?: { add?: unknown } })
      .__ave_message_queue_store__?.add === "function",
  );
  await mainWindow.evaluate(() => {
    const store = (window as unknown as { __ave_message_queue_store__: { add: (text: string) => void } })
      .__ave_message_queue_store__;
    store.add("first queued");
    store.add("second queued");
    store.add("third queued");
  });
  const queue = mainWindow.locator(MAIN + '[data-testid="message-queue-panel"]').getByRole('list', { name: t('messageQueuePanel.panelTitle') });
  const rows = queue.getByRole('listitem');
  const texts = mainWindow.locator(MAIN + '[data-testid="message-queue-row-text"]');
  await expect(texts).toHaveText(["first queued", "second queued", "third queued"]);
  await rows.first().focus();
  await rows.first().getByRole('button', { name: t('messageQueuePanel.moveDownAriaLabel', { text: 'first queued' }), exact: true }).click();
  await expect(texts).toHaveText(["second queued", "first queued", "third queued"]);
  await expect(rows.nth(1)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute('aria-posinset', '2');
  await rows.nth(1).press('Alt+ArrowDown');
  await expect(texts).toHaveText(["second queued", "third queued", "first queued"]);
  await expect(rows.nth(2)).toBeFocused();
  await expect(rows.nth(2).getByRole('button', { name: t('messageQueuePanel.moveDownAriaLabel', { text: 'first queued' }), exact: true })).toBeDisabled();
  await rows.nth(2).press('Alt+ArrowUp');
  await expect(texts).toHaveText(["second queued", "first queued", "third queued"]);
});

test('focused composer line stays inside the queue panel edges, and a narrow queue keeps its row text', async ({ mainWindow }) => {
  await mainWindow.waitForFunction(
    () => typeof (window as unknown as { __ave_message_queue_store__?: { add?: unknown } })
      .__ave_message_queue_store__?.add === "function",
  );
  await mainWindow.evaluate(async () => {
    const store = (window as unknown as { __ave_message_queue_store__: { add: (text: string) => Promise<boolean> } })
      .__ave_message_queue_store__;
    await store.add("BEFORE lunch, summarise the open review threads");
    await store.add("BEFORE dinner, list the failing checks");
  });
  const panel = mainWindow.locator(`${MAIN}[data-testid="message-queue-panel"]`);
  const texts = panel.locator('[data-testid="message-queue-row-text"]');
  await expect(texts).toHaveCount(2);

  // The focus line is the frame's own border, so its outer edge lines up with the queue panel above it.
  await mainWindow.locator(`${MAIN}${testIdSelector(TEST_IDS.composerTextarea)}`).focus();
  const line = await mainWindow.evaluate((main) => {
    const frame = document.querySelector<HTMLElement>(`${main}[data-testid="composer-frame"]`);
    const queue = document.querySelector<HTMLElement>(`${main}[data-testid="message-queue-panel"]`);
    if (!frame || !queue) throw new Error("composer frame or queue panel not rendered");
    const style = getComputedStyle(frame);
    const f = frame.getBoundingClientRect();
    const q = queue.getBoundingClientRect();
    const probe = document.createElement('span');
    probe.style.color = 'hsl(var(--ui-line))';
    frame.append(probe);
    const uiLine = getComputedStyle(probe).color;
    probe.remove();
    return {
      focused: frame.matches(':focus-within'),
      outline: style.outlineStyle,
      width: style.borderTopWidth,
      color: style.borderTopColor,
      uiLine,
      left: f.left,
      right: f.right,
      queueLeft: q.left,
      queueRight: q.right,
    };
  }, MAIN);
  expect(line.focused).toBe(true);
  expect(line.outline).toBe('none');
  expect(line.width).toBe('1px');
  expect(line.color).toBe(line.uiLine);
  expect(Math.abs(line.left - line.queueLeft)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(line.right - line.queueRight)).toBeLessThanOrEqual(0.5);

  // A four-tile layout leaves the composer about 235 px. The panel is a size container, so constrain the dock column
  // to that width and measure the real layout: the mode chip drops to its glyph and the text keeps the width.
  await mainWindow.evaluate((main) => {
    const dock = document.querySelector<HTMLElement>(`${main}[data-testid="composer-queue-dock"]`);
    if (!dock) throw new Error("composer queue dock not rendered");
    dock.style.width = '235px';
  }, MAIN);
  await expect.poll(() => panel.evaluate((node) => Math.round(node.getBoundingClientRect().width))).toBeLessThanOrEqual(235);
  const narrow = await panel.evaluate((node) => [...node.querySelectorAll('[data-testid="message-queue-row"]')].map((row) => {
    const text = row.querySelector<HTMLElement>('[data-testid="message-queue-row-text"]');
    const chip = row.querySelector<HTMLElement>('[data-testid="message-queue-row-mode"]');
    const icon = chip?.querySelector<SVGElement>('[data-testid="message-queue-row-mode-icon"]');
    if (!text || !chip || !icon) throw new Error("queue row text, mode chip or its glyph not rendered");
    return {
      textWidth: text.getBoundingClientRect().width,
      chipWidth: chip.getBoundingClientRect().width,
      iconShown: getComputedStyle(icon).display !== 'none',
      chipName: chip.textContent,
      chipTitle: chip.getAttribute('title'),
    };
  }));
  expect(narrow).toHaveLength(2);
  for (const row of narrow) {
    expect(row.iconShown).toBe(true);
    expect(row.chipWidth).toBeLessThanOrEqual(24);
    expect(row.textWidth).toBeGreaterThan(row.chipWidth * 3);
    expect(row.chipName).toBeTruthy();
    expect(row.chipTitle).toBeTruthy();
  }
});

const QUEUE_CASES = {
  queue: 'queue sends after the response and labels the delivered message',
  steer: "busy Enter steers verbatim and renders the reply in the running turn",
  newChat: 'queue-auto delivers queued input and New Chat opens a fresh session beside a held turn',
  rapidQueue: "two consecutive Alt+Enter submissions queue separate drafts",
};
for (const mode of ["queue", "steer", "rapidQueue", "newChat"] as const) {
test(QUEUE_CASES[mode], async ({ app, mainWindow, t }, testInfo) => {
  const initialText = "Start the first response";
  const queuedText = "끝나면 요약";
  type ModelRequest = {
    model: string;
    messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
  };
  const requests: ModelRequest[] = [];
  const lastUserText = (request: ModelRequest) => {
    const content = request.messages.findLast((message) => message.role === "user")?.content;
    // The first text part is the input; later parts carry host-supplied context.
    return Array.isArray(content)
      ? content.find((part) => part.type === "text")?.text
      : content;
  };
  let finishInitialTurn: (() => void) | undefined;
  const capacityTurns = new Map<string, () => void>();
  const capacityPromptPrefix = "Hold chat slot ";
  let readiness: { before: unknown; after: unknown } | undefined;
  const complete = (response: ServerResponse, text: string) => {
    const chunk = (delta: Record<string, string>, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: "queue-response", object: "chat.completion.chunk", created: 0, model: "queue-model",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    response.write(chunk({ content: text }, null));
    response.write(chunk({}, "stop"));
    response.end("data: [DONE]\n\n");
  };
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "queue-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as ModelRequest;
    requests.push(body);
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    // Hold the real first turn until the second keyboard submission is visibly queued.
    const prompt = lastUserText(body);
    if (prompt?.startsWith(capacityPromptPrefix)) {
      capacityTurns.set(prompt, () => complete(response, "Slot response completed."));
      response.flushHeaders();
      return;
    }
    if (prompt === initialText) {
      finishInitialTurn = () => complete(response, "Initial response completed.");
      response.flushHeaders();
      return;
    }
    complete(response, lastUserText(body) === queuedText ? "Queued response delivered." : "PONG");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  type ObservedRound = Pick<ChatStreamEvent, "text" | "streamId">;
  type StreamObserverWindow = Window & {
    aveApi: { onChatStream(handler: (event: ChatStreamEvent) => void): () => void };
    queueSteeringRounds?: ObservedRound[];
    stopObservingQueueSteering?: () => void;
  };
  let observedRounds: ObservedRound[] | undefined;
  try {
    if (mode === "steer") {
      await mainWindow.evaluate(() => {
        const observer = window as unknown as StreamObserverWindow;
        const api = observer.aveApi;
        const observed: ObservedRound[] = [];
        observer.queueSteeringRounds = observed;
        observer.stopObservingQueueSteering = api.onChatStream(event => {
          if (event.type === "assistant_round") observed.push({ text: event.text, streamId: event.streamId });
        });
      });
    }
    const settings = buildLlmSettings("openai-compatible", "queue-model");
    const llm = settings.llm as { vendors: Record<string, { baseUrl?: string }> };
    llm.vendors["openai-compatible"].baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const modelReadiness = await mainWindow.evaluate(async (llm) => {
      const api = (window as unknown as {
        aveApi: {
          getSettings: () => Promise<{ activeChatModel: unknown }>;
          updateSettings: (settings: unknown) => Promise<unknown>;
        };
      }).aveApi;
      const before = (await api.getSettings()).activeChatModel;
      await api.updateSettings({ llm });
      return { before, after: (await api.getSettings()).activeChatModel };
    }, llm);
    readiness = modelReadiness;
    expect(modelReadiness.after).toMatchObject({ kind: "api", vendor: "openai-compatible", model: "queue-model" });
    await expect(mainWindow.locator(MAIN + '[data-testid="iab-status-model"]')).toContainText("queue-model");

    const textarea = mainWindow.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
    await textarea.fill(initialText);
    await textarea.press("Enter");
    await expect.poll(() => typeof finishInitialTurn).toBe("function");
    await expect(mainWindow.locator(MAIN + '[data-testid="composer-cancel-button"]')).toBeVisible();
    if (mode === "queue") {
      // Mid-turn the composer keeps its one send control: no row of key hints or alternate send button. The shortcut
      // guide is where Enter and Alt+Enter are named, by the concrete action each takes under the default steer mode.
      await expect(mainWindow.locator(`${MAIN}[data-testid^="composer-busy-enter"]`)).toHaveCount(0);
      await mainWindow.locator(`${MAIN}[data-testid="composer-shortcuts-button"]`).click();
      const guide = mainWindow.getByTestId("composer-shortcuts-popover");
      const label = (id: string) => guide.locator(`[data-shortcut-ids~="${id}"] [data-testid="composer-shortcut-label"]`);
      await expect(label("composer.send")).toHaveText(t("composerBusyEnter.steerAction"));
      await expect(label("composer.sendOtherMode")).toHaveText(t("composerBusyEnter.queueAction"));
      // Close with the trigger, not Escape: Escape mid-turn is also the stop key.
      await mainWindow.locator(`${MAIN}[data-testid="composer-shortcuts-button"]`).click();
      await expect(guide).toHaveCount(0);
      await textarea.focus();
    }
    await textarea.fill(queuedText);
    await textarea.press(mode === "steer" ? "Enter" : "Alt+Enter");
    const queueRows = mainWindow.locator(MAIN + '[data-testid="message-queue-row-text"]');
    if (mode === "rapidQueue") {
      const secondDraft = "Second after-turn draft";
      await expect(queueRows).toHaveText([queuedText]);
      expect(await textarea.evaluate(node => document.activeElement === node)).toBe(true);
      await mainWindow.keyboard.insertText(secondDraft);
      await mainWindow.keyboard.press("Alt+Enter");
      await expect(queueRows).toHaveText([queuedText, secondDraft]);
      expect(await textarea.evaluate(node => document.activeElement === node)).toBe(true);
      // Mid-turn Send now: Send stays the mark, the stop badge sits inside the icon box (clear of the label), and the
      // glyph is notched under it by a real mask, so no ring colour has to match the row's ground.
      const mark = await mainWindow.locator(`${MAIN}[data-testid="message-queue-row-send-now-button"]`).first().evaluate((button) => {
        const box = button.querySelector<HTMLElement>('[data-testid="message-queue-row-send-now-mark"]');
        const badge = button.querySelector<HTMLElement>('[data-testid="message-queue-row-send-now-stop-badge"]');
        const glyph = box?.querySelector<SVGElement>('svg.lucide-send');
        const label = box?.nextElementSibling;
        if (!box || !badge || !glyph || !label) throw new Error("Send now mark, badge, glyph or label not rendered");
        const b = box.getBoundingClientRect();
        const s = badge.getBoundingClientRect();
        const l = label.getBoundingClientRect();
        return {
          inside: s.left >= b.left - 0.01 && s.top >= b.top - 0.01 && s.right <= b.right + 0.01 && s.bottom <= b.bottom + 0.01,
          labelGap: l.width > 0 ? l.left - s.right : null,
          mask: getComputedStyle(glyph).maskImage,
          ring: getComputedStyle(badge).boxShadow,
        };
      });
      expect(mark.inside).toBe(true);
      if (mark.labelGap !== null) expect(mark.labelGap).toBeGreaterThanOrEqual(1.5);
      expect(mark.mask).toContain('conic-gradient');
      expect(mark.ring).toBe('none');
      expect(requests).toHaveLength(1);
      return;
    }
    await expect(queueRows).toHaveText(queuedText);
    // Enqueuing must not send a second provider request before the first turn ends.
    expect(requests.filter((body) => lastUserText(body) === initialText)).toHaveLength(1);
    expect(requests.filter((body) => lastUserText(body) === queuedText)).toHaveLength(0);
    finishInitialTurn!();

    // The transcript can commit a steer before the queue receives its delivery acknowledgement.
    const transcript = mainWindow.getByTestId("chat-main-column").getByTestId("chat-transcript-log");
    await expect(transcript.getByText("Initial response completed.", { exact: true })).toBeVisible();
    const label = mode === "steer" ? "chatView.steered" : "chatView.sentAfterResponse";
    await expect(transcript.getByTestId("user-message-delivery-badge")).toHaveText(t(label));
    await expect(transcript.getByText("queue-auto", { exact: true })).toHaveCount(0);
    await expect(transcript.getByText(queuedText, { exact: true })).toBeVisible();
    await expect(transcript.getByText("Queued response delivered.", { exact: true })).toBeVisible();
    await expect(mainWindow.locator(MAIN + '[data-testid="message-queue-panel"]')).toHaveCount(0);
    expect(requests.filter((body) => lastUserText(body) === initialText)).toHaveLength(1);
    expect(requests.filter((body) => lastUserText(body) === queuedText)).toHaveLength(1);
    expect(requests).toHaveLength(2);
    if (mode === "steer") {
      const orderedRows = transcript.getByText("Initial response completed.", { exact: true })
        .or(transcript.getByText(queuedText, { exact: true }))
        .or(transcript.getByText("Queued response delivered.", { exact: true }));
      await expect(orderedRows).toHaveText(["Initial response completed.", queuedText, "Queued response delivered."]);
      const rounds = await mainWindow.evaluate(() => (window as unknown as StreamObserverWindow).queueSteeringRounds ?? []);
      observedRounds = rounds;
      expect(rounds.map(round => round.text)).toEqual(["Initial response completed.", "Queued response delivered."]);
      expect(typeof rounds[0]?.streamId).toBe("number");
      expect(rounds[1]?.streamId).toBe(rounds[0]?.streamId);
    }
    await testInfo.attach("queue-delivery", {
      body: JSON.stringify({ readiness, requests, rounds: observedRounds }, null, 2),
      contentType: "application/json",
    });
    await mainWindow.screenshot({ path: testInfo.outputPath("queue-delivered.png") });

    if (mode !== "newChat") return;

    const readHistory = (groupId = "main") => mainWindow.evaluate(async (id) => {
      const { aveApi } = window as unknown as { aveApi: AveApi };
      const group = id === "main" ? aveApi : aveApi.chatGroup?.(id);
      const result = await group?.chatGetHistory?.();
      if (!result || !("sessionId" in result)) throw new Error("Unable to read the chat group's history");
      return result;
    }, groupId);

    await test.step("New Chat resets the idle pane and leaves the busy pane running", async () => {
      await setWindowSize(app, 1440, 860, mainWindow);
      const primary = mainWindow.getByTestId("pane-cell:main");
      await primary.getByTestId("pane-split").click();
      await mainWindow.getByTestId("pane-split-row").click();
      const busy = mainWindow.locator('[data-testid^="pane-cell:"]:not([data-testid="pane-cell:main"])');
      const busyComposer = busy.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
      const busyCellId = await busy.getAttribute("data-testid");
      if (!busyCellId) throw new Error("The busy pane has no group id");
      const busyGroupId = busyCellId.slice("pane-cell:".length);
      const previous = await readHistory();
      const held = await readHistory(busyGroupId);
      expect(previous.messages.length).toBeGreaterThan(0);
      const heldRequestCount = requests.filter((body) => lastUserText(body) === initialText).length;
      await busyComposer.fill(initialText);
      await busyComposer.press("Enter");
      await expect.poll(() => requests.filter((body) => lastUserText(body) === initialText).length).toBe(heldRequestCount + 1);
      await expect(busy.getByTestId("composer-cancel-button")).toBeVisible();
      await busy.getByTestId("pane-maximize").click();
      const freshText = "First request in the fresh conversation";
      await mainWindow.getByTestId("sidebar-new-chat").click();
      await expect(primary).toBeVisible();
      const freshComposer = primary.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
      await expect(freshComposer).toBeFocused();
      await mainWindow.keyboard.type(freshText, { delay: 0 });
      await expect(freshComposer).toHaveValue(freshText);
      await expect(busyComposer).toHaveValue("");
      await expect(busy.getByTestId("message-queue-panel")).toHaveCount(0);
      await expect(primary.getByText("Initial response completed.", { exact: true })).toHaveCount(0);
      await expect.poll(async () => (await readHistory()).messages).toEqual([]);
      const fresh = await readHistory();
      expect(fresh.sessionId).not.toBe(previous.sessionId);
      expect(fresh.sessionId).not.toBe(held.sessionId);

      await freshComposer.press("Enter");
      await expect(primary.getByText("PONG", { exact: true })).toBeVisible();
      expect(await readHistory()).toMatchObject({ sessionId: fresh.sessionId });
      expect((await readHistory()).messages.filter(({ role }) => role === "user")).toMatchObject([{ content: freshText }]);
      const freshRequest = requests.find((body) => lastUserText(body) === freshText);
      expect(freshRequest?.messages.filter(({ role }) => role === "user")).toHaveLength(1);
      expect(await readHistory(busyGroupId)).toMatchObject({ sessionId: held.sessionId });
      await primary.getByTestId("pane-maximize").click();
      await expect(busy.getByTestId("composer-cancel-button")).toBeVisible();
      finishInitialTurn?.();
      await expect(busy.getByTestId("composer-cancel-button")).toHaveCount(0);
    });

    await test.step("New Chat keeps running conversations visible before reaching the limit", async () => {
      const tiles = mainWindow.locator('[data-testid^="pane-cell:"]');
      const newChat = mainWindow.getByTestId("sidebar-new-chat");
      const runningTiles: Locator[] = [];
      let pane = tiles.first();
      for (let slot = 0; slot < 4; slot += 1) {
        if (slot === 1) pane = tiles.nth(1);
        if (slot >= 2) {
          await newChat.click();
          await expect(tiles).toHaveCount(slot + 1);
          for (const runningTile of runningTiles) {
            await expect(runningTile.getByTestId("composer-cancel-button")).toBeVisible();
            await expect.poll(async () => {
              const rect = await runningTile.boundingBox();
              return (rect?.width ?? 0) > 0 && (rect?.height ?? 0) > 0;
            }).toBe(true);
          }
          pane = tiles.filter({ has: mainWindow.locator('[data-testid="pane"][data-focused="true"]') });
          await expect(pane.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea))).toBeFocused();
        }
        const input = pane.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea));
        await input.fill(`${capacityPromptPrefix}${slot + 1}`);
        await input.press("Enter");
        await expect(pane.getByTestId("composer-cancel-button")).toBeVisible();
        const cellId = await pane.getAttribute("data-testid");
        if (!cellId) throw new Error("The running pane has no group id");
        runningTiles.push(mainWindow.getByTestId(cellId));
      }
      await expect.poll(() => capacityTurns.size).toBe(4);
      const focused = pane;
      await newChat.click();
      const notice = focused.getByTestId("status-toast");
      await expect(notice).toBeVisible();
      await expect(notice).toContainText(t("app.newChatAllSlotsBusy", { count: 4 }));
      await expect(notice.getByTestId("status-toast-message")).toHaveCSS("word-break", "keep-all");
      await expect(focused.getByTestId("pane")).toHaveAttribute("data-focused", "true");
      await expect(focused.getByTestId("composer-cancel-button")).toBeVisible();
      await notice.getByTestId("status-toast-dismiss").click();
      await expect(notice).toHaveCount(0);
      await expect(focused.locator(MAIN + testIdSelector(TEST_IDS.composerTextarea))).toBeFocused();
      await setWindowSize(app, 1284, 824, mainWindow);
      const focusedId = (await focused.getAttribute("data-testid"))?.slice("pane-cell:".length);
      if (!focusedId) throw new Error("Missing focused tile");
      const approvalId = "extension-start-while-all-chats-busy";
      await sendRendererEvent(app, mainWindow, "ave:approval:request", {
        id: approvalId,
        sessionId: (await readHistory(focusedId)).sessionId,
        category: "tool",
        kind: "extension-start",
        toolName: "extension_start",
        args: {
          isolation: "none",
          starts: Array.from({ length: 6 }, (_, index) => ({
            id: `start-${index}`, label: `Extension start ${index}`, kind: "plugin-child", cause: "no-backend",
          })),
        },
        reason: "Extension start approval",
        createdAt: Date.now(),
        requireExplicit: true,
        allowedChoices: ["allow-once", "deny-once"],
      });
      await expect(focused.getByTestId("extension-start-row")).toHaveCount(6);
      await newChat.click();
      await expect(notice).toBeVisible();
      const dismiss = notice.getByTestId("status-toast-dismiss");
      await mainWindow.screenshot({ path: testInfo.outputPath("refusal-with-extension-approval.png") });
      await expect.poll(() => dismiss.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return hit !== null && button.contains(hit);
      })).toBe(true);
      await dismiss.click();
      await expect(notice).toHaveCount(0);
      await newChat.click();
      await expect(notice).toBeVisible();
      capacityTurns.get(`${capacityPromptPrefix}1`)?.();
      await expect(notice).toHaveCount(0);
      capacityTurns.delete(`${capacityPromptPrefix}1`);
      for (const completeTurn of capacityTurns.values()) completeTurn();
      await expect(mainWindow.getByTestId("composer-cancel-button")).toHaveCount(0);
    });
  } finally {
    if (mode === "steer" && !mainWindow.isClosed()) {
      observedRounds = await mainWindow.evaluate(() => {
        const observer = window as unknown as StreamObserverWindow;
        observer.stopObservingQueueSteering?.();
        return observer.queueSteeringRounds;
      }).catch(() => observedRounds);
    }
    await testInfo.attach("queue-diagnostic", {
      body: JSON.stringify({ readiness, requests, rounds: observedRounds }, null, 2),
      contentType: "application/json",
    });
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
}

// The All Projects New Chat picker, double-clicked while another chat streams: the second click lands on the closing picker
// (it takes no pointer events) or on the empty rail under it, neither of which can take focus. Focus must stay in the new
// chat's composer, so the keys typed next reach it and nothing else.
const PICKER_CASES = {
  doubleClick: "New Chat picker double-click while a chat streams leaves focus in the new composer",
  strayClick: "a stray click where the closed New Chat picker was leaves focus in the new composer",
};
for (const kase of ["doubleClick", "strayClick"] as const) {
test(PICKER_CASES[kase], async ({ mainWindow: page }, testInfo) => {
  const initialText = "Start the first response";
  const typed = "zq-probe";
  const chunk = (delta: Record<string, string>, finishReason: string | null) =>
    `data: ${JSON.stringify({ id: "picker", object: "chat.completion.chunk", created: 0, model: "queue-model", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  let streamMore: (() => void) | undefined;
  let finish: (() => void) | undefined;
  const prompts: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "queue-model", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { messages: Array<{ role: string; content: unknown }> };
    const content = body.messages.findLast((message) => message.role === "user")?.content;
    const prompt = Array.isArray(content)
      ? (content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text
      : content as string;
    prompts.push(String(prompt));
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write(chunk({ content: "Streaming part one. " }, null));
    streamMore = () => response.write(chunk({ content: "more " }, null));
    finish = () => {
      response.write(chunk({}, "stop"));
      response.end("data: [DONE]\n\n");
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let ticker: NodeJS.Timeout | undefined;
  const timings: Record<string, number> = {};
  try {
    const settings = buildLlmSettings("openai-compatible", "queue-model");
    const llm = settings.llm as { vendors: Record<string, { baseUrl?: string }> };
    llm.vendors["openai-compatible"].baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    await page.evaluate(async (llm) => {
      await (window as unknown as { aveApi: { updateSettings: (settings: unknown) => Promise<unknown> } }).aveApi.updateSettings({ llm });
    }, llm);
    await expect(page.locator(`${MAIN}[data-testid="iab-status-model"]`)).toContainText("queue-model");

    // The All Projects view, whose rail New Chat asks which project.
    await page.getByTestId("sidebar-project-button").click();
    await page.getByTestId("project-menu-all").click();
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as {
      aveApi: { getSettings: () => Promise<{ system?: { projectSelection?: unknown } }> };
    }).aveApi.getSettings()).system?.projectSelection)).toEqual({ kind: "all" });

    // Chat A streams for the whole test.
    const composerA = page.locator(`${MAIN}${testIdSelector(TEST_IDS.composerTextarea)}`);
    await composerA.fill(initialText);
    await composerA.press("Enter");
    await expect.poll(() => typeof finish).toBe("function");
    await expect(page.locator(`${MAIN}[data-testid="composer-cancel-button"]`)).toBeVisible();
    ticker = setInterval(() => streamMore?.(), 150);
    const cells = page.locator('[data-testid^="pane-cell:"]');
    const cellIds = () => cells.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid")));
    const cellsBefore = await cellIds();
    const [aCellId] = cellsBefore;
    if (cellsBefore.length !== 1 || !aCellId) throw new Error(`Expected chat A alone, got ${JSON.stringify(cellsBefore)}`);
    const aCell = page.getByTestId(aCellId);
    const aGroupId = aCellId.slice("pane-cell:".length);
    const historyOfA = () => page.evaluate(async (id) => {
      const { aveApi } = window as unknown as { aveApi: AveApi };
      const group = id === "main" ? aveApi : aveApi.chatGroup?.(id);
      const result = await group?.chatGetHistory?.();
      if (!result || !("sessionId" in result)) throw new Error("Unable to read chat A's history");
      return { sessionId: result.sessionId, userMessages: result.messages.filter(({ role }) => role === "user").length };
    }, aGroupId);
    const aBefore = await historyOfA();

    await page.getByTestId("sidebar-new-chat").click();
    const picker = page.getByTestId("project-picker");
    await expect(picker).toBeVisible();
    const box = await picker.locator('[data-testid^="project-picker-project-"]').first().boundingBox();
    if (!box) throw new Error("The picker shows no project option");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    const newCell = page.locator(`[data-testid^="pane-cell:"]:not([data-testid="${aCellId}"])`);
    const newComposer = newCell.locator(`${MAIN}${testIdSelector(TEST_IDS.composerTextarea)}`);
    const focusIsInNewComposer = () => newComposer.evaluate((node) => document.activeElement === node).catch(() => false);
    // Time the hold against the page's own clock: when the new composer took focus (the hold starts there) and when each
    // press arrived. The runner's clock would charge its own latency to the window.
    type PickerClock = { focusAt?: number; presses: number[] };
    await page.evaluate(([aCell, composerSelector]) => {
      const clock: PickerClock = { presses: [] };
      (window as unknown as { pickerClock: PickerClock }).pickerClock = clock;
      document.addEventListener("focusin", (event) => {
        const target = event.target as Element;
        if (clock.focusAt === undefined && target.matches(composerSelector) && !target.closest(`[data-testid="${aCell}"]`)) {
          clock.focusAt = performance.now();
        }
      }, true);
      document.addEventListener("pointerdown", () => { clock.presses.push(performance.now()); }, true);
    }, [aCellId, testIdSelector(TEST_IDS.composerTextarea)] as const);
    const readClock = () => page.evaluate(() => (window as unknown as { pickerClock: PickerClock }).pickerClock);

    const started = Date.now();
    await page.mouse.click(x, y);
    if (kase === "doubleClick") {
      // Wait until the first click's chat holds focus, so the second click goes through the hold rather than past it.
      // The page clock below still proves the second press lands inside the hold window.
      await expect.poll(focusIsInNewComposer, { intervals: [10], message: "the new composer is focused before the second click" }).toBe(true);
      // A double-click's second press: one press, counted as the second of the pair.
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
    } else {
      // The picker has finished closing and the new composer holds focus; the click lands on the empty rail beneath.
      await expect(picker).toBeHidden();
      await expect.poll(focusIsInNewComposer).toBe(true);
      const sinceFocus = await page.evaluate(() => {
        const clock = (window as unknown as { pickerClock: PickerClock }).pickerClock;
        return clock.focusAt === undefined ? Number.NaN : performance.now() - clock.focusAt;
      });
      await page.waitForTimeout(Math.max(0, 300 - sinceFocus));
      const hit = await page.evaluate(([px, py]) => {
        const element = document.elementFromPoint(px, py) as HTMLElement | null;
        return { inRail: Boolean(element?.closest('[data-testid="sidebar-sections"]')), focusable: (element?.tabIndex ?? -1) >= 0 };
      }, [x, y] as const);
      expect(hit).toEqual({ inRail: true, focusable: false });
      await page.mouse.click(x, y);
    }
    const clock = await readClock();
    const { focusAt, presses: [firstPress, secondPress, ...extra] } = clock;
    if (focusAt === undefined || firstPress === undefined || secondPress === undefined || extra.length > 0) {
      throw new Error(`Expected a focused composer and two presses, got ${JSON.stringify(clock)}`);
    }
    timings.focused = focusAt - firstPress;
    timings.secondPressAfterFocus = secondPress - focusAt;
    // The second press must land inside the hold for the case to test it.
    expect(timings.secondPressAfterFocus, JSON.stringify(timings)).toBeGreaterThan(0);
    expect(timings.secondPressAfterFocus, JSON.stringify(timings)).toBeLessThan(NEW_CHAT_FOCUS_SETTLE_MS);

    await page.waitForTimeout(Math.max(0, 500 - (Date.now() - started)));
    timings.check500 = Date.now() - started;
    expect(await focusIsInNewComposer()).toBe(true);
    await page.waitForTimeout(Math.max(0, 3000 - (Date.now() - started)));
    timings.check3000 = Date.now() - started;
    expect(await focusIsInNewComposer()).toBe(true);
    await expect(picker).toBeHidden();
    // The second click opened nothing more: exactly one new chat beside A.
    expect(await cellIds()).toHaveLength(2);

    await page.keyboard.type(typed, { delay: 0 });
    await expect(newComposer).toHaveValue(typed);
    await expect(aCell.locator(`${MAIN}${testIdSelector(TEST_IDS.composerTextarea)}`)).toHaveValue("");
    await expect(aCell.getByTestId("composer-cancel-button")).toBeVisible();
    expect(await historyOfA()).toEqual(aBefore);
    expect(prompts).toEqual([initialText]);
  } finally {
    if (ticker) clearInterval(ticker);
    console.log(`[picker-focus-timings] ${kase} ${JSON.stringify(timings)}`);
    await testInfo.attach("picker-focus-timings", { body: JSON.stringify(timings, null, 2), contentType: "application/json" });
    finish?.();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
}
