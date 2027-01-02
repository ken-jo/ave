/**
 * "Needs you" at runtime (docs/DESIGN.md, Signal), in github-light and github-dark, with a real approval request parked on
 * the current conversation:
 * a. every visible `[data-signal]` element names its need in text or an aria label, so the colour is never the only cue;
 * b. no signal sits on the focus outline: a control focused by keyboard inside the haloed approval card draws the 2px
 *    focus outline in the focus colour, not the signal, and no signal element draws an outline or a hard (unblurred) ring
 *    in the signal colour;
 * c. the approval card's halo is a blurred glow in the signal fill, and the pending-answer dot is the signal fill with its
 *    dot-ring wash;
 * d. the question card itself, focused by keyboard, draws the standard focus ring, not the signal;
 * e. a terminal pane that asked for the user glows inside its half gutter, faded out where the clipping column cuts.
 * The measured values (halo, dot, dot ring, badge colours and contrasts) go to the test's output as `signal-measure.json`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TEST_IDS } from "../../../src/shared/test-ids.js";
import {
  applyScheme, buildE2eBaseSettings, buildE2eSecrets, buildIsolatedElectronEnv, buildLlmSettings, launchElectron, launchSeededElectron,
  MAIN_ENTRY, setWindowSize, teardownSeededElectron, type SeededElectronContext,
} from "./seeded-electron.js";
import { sendRendererEvent, withPageWindow } from "./renderer-events.js";
import { e2eSettingsFile } from "./settings-file.js";

// A conversation with history, so it has a sidebar row to carry the pending-answer badge.
const SESSION_ID = "e3000000-cc22-4dd3-8ee4-ffffffffffff";

let context: SeededElectronContext | undefined;
test.afterEach(async () => {
  if (context) await teardownSeededElectron(context, { terminate: true });
  context = undefined;
});

/** Reads every visible signal element and the measured values, in the page. */
function probe(page: Page) {
  return page.evaluate(() => {
    const parse = (value: string): [number, number, number, number] | null => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
    };
    /** A computed colour the probe must be able to read; anything else is a broken probe, not a pass. */
    const read = (value: string): [number, number, number, number] => {
      const colour = parse(value);
      if (!colour) throw new Error(`unreadable colour: ${value}`);
      return colour;
    };
    const luminance = ([r, g, b]: number[]) => {
      const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
    };
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    const mix = (top: number[], under: number[], alpha: number) => [0, 1, 2].map((i) => Math.round((top[i] ?? 0) * alpha + (under[i] ?? 0) * (1 - alpha)));
    /** The colour behind an element: its translucent backgrounds composited, top down, over the first opaque one. A glass
     * window has none (the OS material shows through, which the DOM cannot read), so the scheme's `background` stands in. */
    const windowGround = (() => {
      const probe = document.createElement("span");
      probe.className = "bg-background";
      document.body.append(probe);
      const colour = read(getComputedStyle(probe).backgroundColor);
      probe.remove();
      return colour.slice(0, 3);
    })();
    const ground = (el: Element | null): number[] => {
      const stack: [number, number, number, number][] = [];
      let base = windowGround;
      for (let at = el; at; at = at.parentElement) {
        const c = parse(getComputedStyle(at).backgroundColor);
        if (!c || c[3] === 0) continue;
        if (c[3] >= 0.99) { base = c.slice(0, 3); break; }
        stack.push(c);
      }
      return stack.reverse().reduce((under, top) => mix(top, under, top[3]), base);
    };
    /** Box-shadow layers (commas inside colour functions do not split). */
    const layers = (shadow: string) => {
      const out: string[] = [];
      let depth = 0, start = 0;
      for (let i = 0; i < shadow.length; i++) {
        if (shadow[i] === "(") depth++;
        else if (shadow[i] === ")") depth--;
        else if (shadow[i] === "," && depth === 0) { out.push(shadow.slice(start, i).trim()); start = i + 1; }
      }
      out.push(shadow.slice(start).trim());
      return out.filter((layer) => layer && layer !== "none" && !/^rgba\(0, 0, 0, 0\)(?: 0px){4}$/.test(layer));
    };
    const rootStyle = getComputedStyle(document.documentElement);
    const probeEl = document.createElement("span");
    probeEl.className = "bg-signal-fill text-signal-foreground";
    document.body.append(probeEl);
    const fill = read(getComputedStyle(probeEl).backgroundColor);
    const badgeInk = read(getComputedStyle(probeEl).color);
    probeEl.className = "bg-signal-wash text-foreground";
    const wash = read(getComputedStyle(probeEl).backgroundColor);
    const washInk = read(getComputedStyle(probeEl).color);
    probeEl.remove();
    const near = (a: number[] | null, b: number[]) => !!a && [0, 1, 2].every((i) => Math.abs((a[i] ?? 0) - (b[i] ?? 0)) <= 2);
    // The signal graphic on glass is its own fill; a colour "is the signal" if it is either.
    const glassHost = document.querySelector(".ave-glass-tint");
    const glassProbe = document.createElement("span");
    glassProbe.className = "bg-signal-fill";
    (glassHost ?? document.body).append(glassProbe);
    const glassFill = read(getComputedStyle(glassProbe).backgroundColor);
    glassProbe.remove();
    const sameRgb = (a: number[] | null, b: number[]) => near(a, b) || (b === fill && near(a, glassFill));
    const ringProbe = document.createElement("span");
    ringProbe.className = "bg-ring";
    document.body.append(ringProbe);
    const focusColour = read(getComputedStyle(ringProbe).backgroundColor);
    ringProbe.remove();

    const signals = Array.from(document.querySelectorAll<HTMLElement>("[data-signal]")).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
    });
    const entries = signals.map((el) => {
      const labelledBy = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "").join(" ").trim();
      const name = (el.getAttribute("aria-label") ?? "").trim() || labelledBy || (el.textContent ?? "").trim();
      const style = getComputedStyle(el);
      const hardSignalRings = layers(style.boxShadow).filter((layer) => {
        const parts = layer.replace(/rgba?\([^)]*\)/, "").trim().split(/\s+/);
        const offsets = parts.filter((p) => p !== "inset").map((p) => Number.parseFloat(p));
        const blur = offsets[2] ?? 0;
        const colour = parse(layer);
        // A hard ring: no blur, a spread, in the signal fill at more than a wash.
        return blur === 0 && (offsets[3] ?? 0) > 0 && sameRgb(colour, fill) && (colour?.[3] ?? 0) > 0.5;
      });
      return {
        need: el.dataset.signal ?? "",
        testId: el.dataset.testid ?? el.tagName.toLowerCase(),
        name,
        outline: style.outlineStyle === "none" ? "none" : `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
        outlineIsSignal: style.outlineStyle !== "none" && sameRgb(parse(style.outlineColor), fill),
        hardSignalRings,
        boxShadow: style.boxShadow,
        background: style.backgroundColor,
      };
    });
    const active = document.activeElement as HTMLElement | null;
    const activeStyle = active ? getComputedStyle(active) : null;
    // A focus indicator is the 2px outline, or a primitive's focus ring: an unblurred spread layer in the box shadow.
    const focusRings = activeStyle ? layers(activeStyle.boxShadow).filter((layer) => {
      const parts = layer.replace(/rgba?\([^)]*\)/, "").trim().split(/\s+/).filter((p) => p !== "inset").map((p) => Number.parseFloat(p));
      return (parts[2] ?? 0) === 0 && (parts[3] ?? 0) >= 1 && (parse(layer)?.[3] ?? 0) > 0.5;
    }) : [];
    const focus = active && activeStyle ? {
      testId: active.dataset.testid ?? active.tagName.toLowerCase(),
      insideSignal: active.closest("[data-signal]")?.getAttribute("data-signal") ?? null,
      outline: `${activeStyle.outlineStyle} ${activeStyle.outlineWidth} ${activeStyle.outlineColor}`,
      rings: focusRings,
      indicated: activeStyle.outlineStyle !== "none" || focusRings.length > 0,
      indicatorIsSignal: (activeStyle.outlineStyle !== "none" && sameRgb(parse(activeStyle.outlineColor), fill))
        || focusRings.some((layer) => sameRgb(parse(layer), fill)),
      // The standard focus ring: an unblurred ring in the full `ring` colour, at full strength.
      standardRing: focusRings.some((layer) => near(parse(layer), focusColour) && (parse(layer)?.[3] ?? 0) >= 0.99),
    } : null;
    const dot = signals.find((el) => el.dataset.signal === "answer" && el.getAttribute("role") === "img");
    // The fill where the dot is drawn: on the glass sidebar the signal graphic is the glass fill.
    const scoped = document.createElement("span");
    scoped.className = "bg-signal-fill";
    (dot?.parentElement ?? document.body).append(scoped);
    const dotFill = read(getComputedStyle(scoped).backgroundColor);
    scoped.remove();
    const glass = !!dot?.closest(".ave-glass-tint");
    const chain: string[] = [];
    for (let at = dot?.parentElement ?? null; at && chain.length < 12; at = at.parentElement) {
      const bg = getComputedStyle(at).backgroundColor;
      if (bg !== "rgba(0, 0, 0, 0)") chain.push(`${at.dataset.testid ?? at.tagName.toLowerCase()}.${String(at.className).split(/\s+/).slice(0, 3).join(".")} ${bg}`);
    }
    const dock = signals.find((el) => el.dataset.signal === "approval" && el.getAttribute("role") === "region");
    const dotGround = ground(dot?.parentElement ?? null);
    const dockGround = ground(dock?.parentElement ?? null);
    const haloLayer = dock ? layers(getComputedStyle(dock).boxShadow).find((layer) => /18px 2px/.test(layer)) ?? "" : "";
    const halo = parse(haloLayer);
    // What the halo shows where it meets the card: a glow `0 0 <blur> <spread>` is the card grown by the spread and blurred
    // with a standard deviation of half the blur, so at the card's edge it covers Φ(spread / (blur / 2)) of its alpha.
    const normalCdf = (x: number) => {
      const z = Math.abs(x) / Math.SQRT2;
      const t = 1 / (1 + 0.3275911 * z);
      const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
      return 0.5 * (1 + (x < 0 ? -erf : erf));
    };
    const haloGeometry = /(-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px ([\d.]+)px$/.exec(haloLayer);
    const haloEdgeAlpha = halo && haloGeometry ? halo[3] * normalCdf(Number(haloGeometry[4]) / (Number(haloGeometry[3]) / 2)) : null;
    const ringLayer = dot ? layers(getComputedStyle(dot).boxShadow).find((layer) => /0px 0px 0px 3px/.test(layer)) ?? "" : "";
    const ring = parse(ringLayer);
    const focusRing = rootStyle.getPropertyValue("--focus-ring").trim();
    return {
      entries,
      focus,
      measure: {
        scheme: document.documentElement.getAttribute("data-scheme"),
        signalFill: `rgb(${fill.slice(0, 3).join(", ")})`,
        focusRingToken: focusRing,
        halo: {
          layer: haloLayer,
          edgeAlpha: haloEdgeAlpha === null ? null : Math.round(haloEdgeAlpha * 1000) / 1000,
          onGround: halo && haloEdgeAlpha !== null ? contrast(mix(halo, dockGround, haloEdgeAlpha), dockGround) : null,
          ground: `rgb(${dockGround.join(", ")})`,
          layers: dock ? layers(getComputedStyle(dock).boxShadow).length : 0,
        },
        dot: dot ? {
          background: getComputedStyle(dot).backgroundColor,
          expected: `rgb(${dotFill.slice(0, 3).join(", ")})`,
          glass,
          glassAttr: document.documentElement.getAttribute("data-glass"),
          chain,
          ringLayer,
          onGround: contrast(dotFill, dotGround),
          onRing: ring ? contrast(dotFill, mix(ring, dotGround, ring[3])) : null,
          ringOnGround: ring ? contrast(mix(ring, dotGround, ring[3]), dotGround) : null,
          ground: `rgb(${dotGround.join(", ")})`,
        } : null,
        badge: { fill: `rgb(${fill.slice(0, 3).join(", ")})`, ink: `rgb(${badgeInk.slice(0, 3).join(", ")})`, contrast: contrast(badgeInk, fill) },
        pill: { wash: `rgb(${wash.slice(0, 3).join(", ")})`, ink: `rgb(${washInk.slice(0, 3).join(", ")})`, contrast: contrast(washInk, wash) },
      },
    };
  });
}

test("every needs-you signal names its need, and none sits on the focus outline", async () => {
  const testInfo = test.info();
  const now = Date.now();
  context = await launchSeededElectron({
    settings: buildLlmSettings(),
    sessionId: SESSION_ID,
    historyRows: [
      { index: 0, role: "user", content: "Write the release notes", createdAt: now - 4000 },
      { index: 1, role: "assistant", content: "I will draft them in notes.md.", createdAt: now - 3000 },
    ],
  });
  const { app, page: mainWindow } = context;
  await setWindowSize(app, 1280, 800);
  await mainWindow.getByTestId("composer-textarea").first().waitFor({ timeout: 60_000 });
  await withPageWindow(app, mainWindow, (win, sid) => {
    win.webContents.send("ave:approval:request", {
      id: "approval-signal-e2e", sessionId: sid, category: "tool", kind: "tool",
      toolName: "write_file", toolCategory: "write", source: "builtin", trustOrigin: "user-keyboard",
      args: { path: "/workspace/notes.md" }, reason: "User confirmation required (category: write, trust: high)",
      createdAt: Date.now(), requireExplicit: false,
    });
  }, SESSION_ID);
  const dock = mainWindow.getByTestId(TEST_IDS.approvalDock);
  await expect(dock).toHaveAttribute("data-approval-request-id", "approval-signal-e2e");
  await expect(dock).toHaveAttribute("data-signal", "approval");
  // The card takes focus as it opens (closing-layer and approval focus behaviour are unchanged).
  await expect(mainWindow.getByTestId("tool-approval-panel")).toBeFocused();

  const measured: unknown[] = [];
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(mainWindow, mode, scheme);
    await expect(dock).toBeVisible();
    // Keyboard focus to the card's first control, so a focus outline is drawn inside the halo.
    await mainWindow.getByTestId("tool-approval-panel").focus();
    await mainWindow.keyboard.press("Tab");
    const { entries, focus, measure } = await probe(mainWindow);
    measured.push({ entries, focus, measure });
    writeFileSync(testInfo.outputPath("signal-measure.json"), JSON.stringify(measured, null, 2));

    // The dock and the sidebar row's pending-answer dot are both on screen.
    expect(entries.map((entry) => entry.need), scheme).toEqual(expect.arrayContaining(["approval", "answer"]));
    for (const entry of entries) {
      // a. Never colour alone: a need, and words for it.
      expect(entry.need, `${scheme} ${entry.testId} need`).not.toBe("");
      expect(entry.name.length, `${scheme} ${entry.testId} names its need`).toBeGreaterThan(0);
      // b. No signal is, or draws, the focus outline.
      expect(entry.outlineIsSignal, `${scheme} ${entry.testId} outline`).toBe(false);
      expect(entry.hardSignalRings, `${scheme} ${entry.testId} hard ring`).toEqual([]);
    }
    // The focused control sits in the haloed card and shows its focus indicator in the focus colour, never the signal.
    expect(focus?.insideSignal, `${scheme} focus inside the card`).toBe("approval");
    expect(focus?.indicated, `${scheme} focus indicator on ${focus?.testId}`).toBe(true);
    expect(focus?.indicatorIsSignal, `${scheme} focus indicator colour`).toBe(false);

    // c. The halo is a blurred glow in the signal fill, and the dot the fill with its wash.
    expect(measure.halo.layer, `${scheme} halo`).toMatch(/0px 0px 18px 2px$/);
    expect(measure.halo.onGround, `${scheme} halo step at the card's edge`).toBeGreaterThanOrEqual(1.06);
    expect(measure.dot?.background, `${scheme} dot`).toBe(measure.dot?.expected);
    expect(measure.dot?.onGround, `${scheme} dot on its ground`).toBeGreaterThanOrEqual(3);
    expect(measure.dot?.onRing, `${scheme} dot on its ring`).toBeGreaterThanOrEqual(3);
    expect(measure.badge.contrast, `${scheme} badge text`).toBeGreaterThanOrEqual(4.5);
    expect(measure.pill.contrast, `${scheme} pill text`).toBeGreaterThanOrEqual(4.5);
  }
  await testInfo.attach("signal-measure", { path: testInfo.outputPath("signal-measure.json"), contentType: "application/json" });
});

test("the question card, focused by keyboard, draws the standard focus ring and not the signal", async () => {
  const now = Date.now();
  context = await launchSeededElectron({
    settings: buildLlmSettings(),
    sessionId: SESSION_ID,
    historyRows: [{ index: 0, role: "user", content: "Pick a plan", createdAt: now - 2000 }],
  });
  const { app, page: mainWindow } = context;
  await setWindowSize(app, 1280, 800);
  await mainWindow.getByTestId("composer-textarea").first().waitFor({ timeout: 60_000 });
  await sendRendererEvent(app, mainWindow, "ave:ask-user-question:request", {
    id: "question-signal-e2e", sessionId: SESSION_ID, createdAt: Date.now(),
    questions: [{ question: "Which plan?", choices: ["Keep going", "Stop"] }],
  });
  const card = mainWindow.getByTestId("ask-user-question-card");
  await expect(card).toHaveAttribute("data-signal", "answer");
  for (const [mode, scheme] of [["light", "github-light"], ["dark", "github-dark"]] as const) {
    await applyScheme(mainWindow, mode, scheme);
    // A keyboard step first, so the card's own focus that follows is keyboard focus (:focus-visible), then onto the card.
    await card.getByRole("button").first().focus();
    await mainWindow.keyboard.press("Tab");
    await card.focus();
    await expect(card).toBeFocused();
    expect(await card.evaluate((el) => el.matches(":focus-visible")), `${scheme} keyboard focus`).toBe(true);
    const { focus } = await probe(mainWindow);
    expect(focus?.testId, scheme).toBe("ask-user-question-card");
    expect(focus?.insideSignal, scheme).toBe("answer");
    expect(focus?.standardRing, `${scheme} standard focus ring (${JSON.stringify(focus?.rings)})`).toBe(true);
    expect(focus?.indicatorIsSignal, `${scheme} focus ring colour`).toBe(false);
  }
});

/** One CSS pixel column from the clipping column's top edge down to the pane's first row: the gutter rows, then the pane's
 * first row, each composited over the window ground. The gutter is see-through on a glass window (the capture keeps its
 * alpha, and the OS material behind it is not in the capture), so the scheme's `background` stands in for what shows
 * through, as in the probe above. */
async function gutterColumn(page: Page, x: number, clipTop: number, height: number): Promise<number[][]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x, y: clipTop, width: 1, height, scale: 1 } });
    return await page.evaluate(async ({ data, height }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      if (image.width !== 1 || image.height !== height) throw new Error(`Expected a 1x${height} capture, got ${image.width}x${image.height}`);
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = height;
      const context2d = canvas.getContext("2d");
      if (!context2d) throw new Error("Expected a 2d context");
      context2d.drawImage(image, 0, 0);
      const pixels = context2d.getImageData(0, 0, 1, height).data;
      const probe = document.createElement("span");
      probe.className = "bg-background";
      document.body.append(probe);
      const ground = (/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(getComputedStyle(probe).backgroundColor) ?? []).slice(1, 4).map(Number);
      probe.remove();
      if (ground.length !== 3) throw new Error("unreadable window ground");
      return Array.from({ length: height }, (_, row) => {
        const alpha = (pixels[row * 4 + 3] ?? 0) / 255;
        return [0, 1, 2].map((channel) => Math.round((pixels[row * 4 + channel] ?? 0) * alpha + (ground[channel] ?? 0) * (1 - alpha)));
      });
    }, { data: shot.data, height });
  } finally {
    await cdp.detach();
  }
}

function relativeLuminance([r, g, b]: number[]): number {
  const lin = (c: number) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
}

test("a terminal pane that asked for the user glows inside its half gutter", async () => {
  const testInfo = test.info();
  const root = mkdtempSync(join(tmpdir(), "ave-signal-pane-"));
  const userData = join(root, "user-data");
  const home = join(root, "home");
  const aveHome = join(home, ".ave");
  const tabId = "terminal:5e1a0000-1";
  try {
    mkdirSync(userData, { recursive: true });
    mkdirSync(join(aveHome, "workspace"), { recursive: true });
    // The terminal is the main pane's surface, in the default project (AVE_HOME/workspace, as the app resolves it).
    const terminal = { kind: "terminal", tabId, ordinal: 1, cwd: null, url: null, projectRoot: realpathSync(join(aveHome, "workspace")) };
    writeFileSync(e2eSettingsFile(aveHome), JSON.stringify({
      ...buildE2eBaseSettings(true, "en"),
      system: { mainLayout: {
        version: 2, tree: { kind: "leaf", chatGroupId: "main" }, focusedId: "main",
        surfaces: { main: terminal }, openSurfaces: [terminal], panelOpenIds: [], thumbnailOpenIds: [], sideTabs: {},
      } },
    }));
    writeFileSync(join(userData, "ave-secrets.json"), JSON.stringify(buildE2eSecrets()), { mode: 0o600 });
    const app = await launchElectron({
      args: [MAIN_ENTRY, `--user-data-dir=${userData}`, "--no-sandbox"],
      env: buildIsolatedElectronEnv({ HOME: home, USERPROFILE: home, AVE_HOME: aveHome, AVE_DEV: "1", AVE_E2E: "1", NODE_ENV: "test" }),
    });
    const page = await app.firstWindow();
    context = { app, page, userDataDir: userData, tempHome: home, aveHome };
    await expect(page.getByTestId("main-toolbar").first()).toBeVisible({ timeout: 60_000 });
    await setWindowSize(app, 1280, 800);
    await expect(page.locator(`[data-testid="surface-pane"][data-tab-id="${tabId}"]`)).toBeVisible();
    const pane = page.locator('[data-testid="pane"]').filter({ has: page.locator(`[data-testid="surface-pane"][data-tab-id="${tabId}"]`) });
    const schemes = [["light", "github-light"], ["dark", "github-dark"]] as const;
    const settle = () => expect.poll(() => page.evaluate(() => document.getAnimations()
      .every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity))).toBe(true);
    // The gutter above the pane runs from the clipping column's top edge to the pane.
    const box = await pane.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      let clip = el.parentElement;
      while (clip && getComputedStyle(clip).overflow !== "hidden") clip = clip.parentElement;
      if (!clip) throw new Error("Expected a clipping column around the pane");
      return { x: Math.round(rect.left + rect.width / 2), top: Math.round(rect.top), clipTop: Math.round(clip.getBoundingClientRect().top) };
    });
    const gap = box.top - box.clipTop;
    expect(gap, "the pane's half gutter").toBeGreaterThan(0);
    // The quiet gutter in each scheme first, then the same rows once the terminal has asked.
    const before = new Map<string, number[][]>();
    for (const [mode, scheme] of schemes) {
      await applyScheme(page, mode, scheme);
      await expect(pane).not.toHaveAttribute("data-attention", "true");
      await settle();
      before.set(scheme, await gutterColumn(page, box.x, box.clipTop, gap + 1));
    }
    // The terminal rings: an OSC 9 notification in its output, as a shell's `printf '\e]9;…\a'` sends it, while the user is
    // in another app. A background run emulates a focused page, and a focused window counts the notice as already seen, so
    // the emulation is lifted while the pane rings and is measured: the window's real state, unfocused, decides.
    const cdp = await page.context().newCDPSession(page);
    // An unfocused window also tells the OS; the test must not put a notification on the screen.
    await page.evaluate(() => Object.defineProperty(window, "Notification", { value: undefined, configurable: true }));
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
    await withPageWindow(app, page, (win, id) => {
      win.webContents.send("ave:terminal:data", { tabId: id, lane: "manual", terminalSessionId: "signal-e2e", chunk: "\u001b]9;Build finished\u0007" });
    }, tabId);
    await expect(pane).toHaveAttribute("data-attention", "true");
    await expect(page.getByTestId("pane-attention")).toBeVisible();
    const measured: unknown[] = [];
    for (const [mode, scheme] of schemes) {
      await applyScheme(page, mode, scheme);
      await settle();
      const quiet = before.get(scheme) ?? [];
      const after = await gutterColumn(page, box.x, box.clipTop, gap + 1);
      const step = (row: number) => {
        const [hi, lo] = [relativeLuminance(after[row] ?? []), relativeLuminance(quiet[row] ?? [])].sort((a, b) => b - a) as [number, number];
        return Math.round(((hi + 0.05) / (lo + 0.05)) * 1000) / 1000;
      };
      const shadow = await pane.evaluate((el) => getComputedStyle(el).boxShadow);
      // The last gutter row lies against the pane; row 0 is where the column clips.
      const entry = { scheme, gap, shadow, before: quiet, after, edgeStep: step(gap - 1), farStep: step(0) };
      measured.push(entry);
      writeFileSync(testInfo.outputPath("pane-glow-measure.json"), JSON.stringify(measured, null, 2));
      expect(shadow, `${scheme} pane glow`).toMatch(new RegExp(`0px 0px ${gap}px 0px`));
      expect(entry.edgeStep, `${scheme} glow step beside the pane (${JSON.stringify(entry)})`).toBeGreaterThanOrEqual(1.06);
      // Faded toward the clip, so the clip does not cut the glow into a band.
      expect(entry.farStep, `${scheme} glow at the clip (${JSON.stringify(entry)})`).toBeLessThan(entry.edgeStep);
    }
    // Focus coming back marks an attended terminal read, so the emulation returns only once the glow is measured.
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp.detach();
    await testInfo.attach("pane-glow-measure", { path: testInfo.outputPath("pane-glow-measure.json"), contentType: "application/json" });
  } finally {
    if (context) await teardownSeededElectron(context, { terminate: true });
    context = undefined;
    rmSync(root, { recursive: true, force: true });
  }
});
