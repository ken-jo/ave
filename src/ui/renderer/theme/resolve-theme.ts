// Attribution and licenses: resources/licenses/appearance/NOTICE.
import { DEFAULT_APPEARANCE, DEFAULT_GLASS_TINT, glassTintAlpha, type AppearanceSettings } from "../../../shared/appearance-settings.js";
import { FONT_SIZE_SCALE_DEFAULT } from "../../../shared/appearance-font.js";
import { THEME_TOKEN_NAMES, THEME_SURFACE_NAMES } from "../../../shared/theme-tokens.js";
import type { ThemeTokens, ThemeSurfaces } from "../../../shared/theme-tokens.js";
import { hexToLinear, hexToOklch, linearToOklch, mixOklch, oklchToHex } from "./oklch.js";
import { requireScheme } from "./schemes/index.js";
import { SELECTION_WASH_ALPHA, STATIC_DESIGN_TOKENS } from "./design-tokens.js";
import type { ColorScheme, GlassRowGrounds, GlassStatusTokens, ResolvedTheme } from "./types.js";

/** Relative luminance contrast of concrete sRGB colors. */
export function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const linear = (offset: number) => {
      const v = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  };
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** HSL triples preserve the existing alpha-aware CSS utility contract. */
function hexToTriple(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  const light = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * light - 1));
  let hue = delta === 0 ? 0 : max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  hue = (hue * 60 + 360) % 360;
  return `${hue.toFixed(4)} ${(saturation * 100).toFixed(4)}% ${(light * 100).toFixed(4)}%`;
}

/** `top` painted at `amount` over an opaque `under`. */
function blend(top: string, under: string, amount: number): string {
  return `#${[1, 3, 5].map((offset) => Math.round(
    Number.parseInt(top.slice(offset, offset + 2), 16) * amount + Number.parseInt(under.slice(offset, offset + 2), 16) * (1 - amount),
  ).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The least strength, in whole percent, at which `ground` painted over every glass ground keeps text at 4.5:1 and
 * graphics at 3:1. Throws when no strength does.
 */
export function glassRowStrength(ground: string, glassGrounds: readonly string[], roles: { text: readonly string[]; graphics: readonly string[] }, label: string): number {
  for (let percent = 1; percent <= 100; percent++) {
    const rows = glassGrounds.map((glass) => blend(ground, glass, percent / 100));
    if (rows.every((row) => roles.text.every((color) => contrastRatio(color, row) >= 4.5) && roles.graphics.every((color) => contrastRatio(color, row) >= 3))) {
      return percent / 100;
    }
  }
  throw new Error(`${label}: no strength keeps the text and graphic roles`);
}

/** Keep the hue while finding the nearest lightness that clears every surface. */
function readableColor(color: string, surfaces: readonly string[], minimum: number, light: boolean, label: string): string {
  const source = hexToOklch(color);
  const ink = (l: number) => oklchToHex({ ...source, l });
  const worst = (l: number) => {
    const candidate = ink(l);
    return Math.min(...surfaces.map((surface) => contrastRatio(candidate, surface)));
  };
  let fails = source.l;
  let passes = light ? 1 : 0;
  if (worst(fails) >= minimum + 0.01) return ink(fails);
  if (worst(passes) < minimum + 0.01) throw new Error(`Color cannot reach required contrast: ${label}`);
  for (let i = 0; i < 24; i++) {
    const middle = (fails + passes) / 2;
    if (worst(middle) >= minimum + 0.01) passes = middle;
    else fails = middle;
  }
  const result = ink(passes);
  if (surfaces.some((surface) => contrastRatio(result, surface) < minimum)) throw new Error(`Color contrast failed: ${label}`);
  return result;
}

/**
 * Chart marks must also be told apart from each other, not only from the surface: no two of chart-1..5 closer than
 * this OKLab distance. 0.08 is about four just-noticeable steps and sits just under the closest pair any untouched
 * palette had (0.082), so solving for contrast may not pull two marks closer than the palettes themselves ever were.
 */
export const CHART_MIN_DISTANCE = 0.08;

/** OKLab distance between two concrete colours. */
export function oklabDistance(a: string, b: string): number {
  const lab = (hex: string) => {
    const { l, c, h } = hexToOklch(hex);
    return [l, c * Math.cos(h * Math.PI / 180), c * Math.sin(h * Math.PI / 180)] as const;
  };
  const [p, q] = [lab(a), lab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/**
 * The one "needs you" colour. It is not a scheme role: a scheme cannot theme it, and only its lightness is solved per
 * scheme, so its hue never drifts toward danger, approval, running or success.
 */
export const SIGNAL_SOURCE = "#a3159e";

/**
 * Dichromat simulation (Machado, Oliveira & Fernandes 2009, full severity, linear sRGB): the two red-green deficiencies
 * that fold magenta toward blue and red.
 */
const CVD_MATRICES = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
} as const;

/** OKLab distance between two colours as a protanope or deuteranope sees them. */
export function cvdDistance(a: string, b: string, kind: keyof typeof CVD_MATRICES): number {
  const lab = (hex: string) => {
    const linear = hexToLinear(hex);
    const { l, c, h } = linearToOklch(CVD_MATRICES[kind].map((row) =>
      Math.min(1, Math.max(0, row[0] * linear[0] + row[1] * linear[1] + row[2] * linear[2]))) as [number, number, number]);
    return [l, c * Math.cos(h * Math.PI / 180), c * Math.sin(h * Math.PI / 180)] as const;
  };
  const [p, q] = [lab(a), lab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/**
 * How far the "needs you" signal stays from danger, approval, running and success: about six just-noticeable steps in
 * normal vision, and the palette validator's floor for adjacent marks under protan and deutan simulation.
 */
export const SIGNAL_MIN_DISTANCE = 0.12;
export const SIGNAL_MIN_CVD_DISTANCE = 0.06;

/**
 * The signal is solved like a status colour (`minimum` contrast on every surface, hue fixed), then moved further from
 * the surface, still at its own hue, until it is apart from every status colour in normal and in red-green deficient
 * vision. Opaque windows solve it at 4.5:1, because it also labels text there; glass solves it at 3:1, because on glass
 * it is only ever a graphic (docs/DESIGN.md, Signal).
 */
function signalColor(surfaces: readonly string[], statuses: readonly string[], minimum: number, towardLight: boolean, label: string): string {
  let color = readableColor(SIGNAL_SOURCE, surfaces, minimum, towardLight, label);
  const source = hexToOklch(color);
  const apart = (candidate: string) => statuses.every((status) => oklabDistance(candidate, status) >= SIGNAL_MIN_DISTANCE
    && cvdDistance(candidate, status, "protan") >= SIGNAL_MIN_CVD_DISTANCE
    && cvdDistance(candidate, status, "deutan") >= SIGNAL_MIN_CVD_DISTANCE);
  for (let l = source.l; !apart(color); ) {
    l += towardLight ? 0.005 : -0.005;
    if (l < 0 || l > 1) throw new Error(`Signal cannot be told apart from the status colours: ${label}`);
    color = oklchToHex({ ...source, l });
  }
  return color;
}

/**
 * The blue/cyan-family hue for marks that once took the palette's magenta (chart-3, the view action, session files):
 * the scheme's blue turned toward cyan. A scheme's own `cyan` is not used, because some palettes set it to their green.
 */
const CYAN_TURN = 55;
function cyanFromBlue(blue: string): string {
  const color = hexToOklch(blue);
  return oklchToHex({ ...color, h: (color.h - CYAN_TURN + 360) % 360 });
}

/**
 * Each chart hue is made readable (3:1 on every surface) and, if that lands it too close to an earlier mark, moved
 * further from the surface (more contrast, same hue) until it is distinct; a scheme where that cannot work throws.
 */
function chartColors(hues: readonly string[], surfaces: readonly string[], towardLight: boolean, label: string): string[] {
  const placed: string[] = [];
  for (const [index, hue] of hues.entries()) {
    let color = readableColor(hue, surfaces, 3, towardLight, `${label}/chart-${index + 1}`);
    const source = hexToOklch(color);
    for (let l = source.l; placed.some((other) => oklabDistance(color, other) < CHART_MIN_DISTANCE); ) {
      l += towardLight ? 0.005 : -0.005;
      if (l < 0 || l > 1) throw new Error(`Chart marks cannot be told apart: ${label}/chart-${index + 1}`);
      color = oklchToHex({ ...source, l });
    }
    placed.push(color);
  }
  return placed;
}

/** The least distance a mark keeps from the marks it sits beside when its hue family cannot reach `CHART_MIN_DISTANCE`. */
export const MARK_MIN_DISTANCE = 0.06;

/**
 * A mark that shares a row or a badge set with other marks is moved further from the surface (more contrast, same hue)
 * until it is `CHART_MIN_DISTANCE` from each of them. Where its hue family cannot get that far before black or white, it
 * takes the lightness that came closest, which must still clear `MARK_MIN_DISTANCE`; below that the scheme cannot draw
 * the row and resolving it fails. Every neighbour must already be solved: one that is not is an ordering defect here.
 */
export function apartFrom(color: string, neighbours: Readonly<Record<string, string | undefined>>, towardLight: boolean, label: string): string {
  const others = Object.entries(neighbours).map(([name, other]) => {
    if (other === undefined) throw new Error(`${label}: ${name} is not solved yet`);
    return other;
  });
  const source = hexToOklch(color);
  const nearest = (candidate: string) => Math.min(...others.map((other) => oklabDistance(candidate, other)));
  let best = color, bestDistance = nearest(color);
  for (let l = source.l; bestDistance < CHART_MIN_DISTANCE; ) {
    l += towardLight ? 0.005 : -0.005;
    if (l < 0 || l > 1) break;
    const candidate = oklchToHex({ ...source, l });
    const distance = nearest(candidate);
    if (distance > bestDistance) [best, bestDistance] = [candidate, distance];
  }
  if (bestDistance < MARK_MIN_DISTANCE) {
    const closest = Object.entries(neighbours).find(([, other]) => oklabDistance(best, other as string) === bestDistance)?.[0];
    throw new Error(`${label}: cannot keep ${MARK_MIN_DISTANCE} from ${closest} (best ${bestDistance.toFixed(3)})`);
  }
  return best;
}

/**
 * Meaning marks and tints (docs/DESIGN.md, Meaning colours). A status colour that must be readable as text is darkened, or
 * taken from the palette as dark as it came, until a yellow is brown. So a meaning is not written in its colour: it is a
 * mark (an icon, a dot, a line) and a tint, and the words on the tint are ink. Only the hue comes from the palette; the
 * lightness and the chroma are solved here, the same way for every meaning and every scheme.
 */
const MARK_LIGHTNESS = { light: 0.72, dark: 0.78 } as const;
/** A mark is at least this vivid, so a dull palette colour still reads as its hue, and no more, so a red is not neon. */
const MARK_CHROMA = [0.13, 0.19] as const;
/** Caution is amber: a palette yellow that leans orange or green is turned to the nearest edge of this OKLCH hue band. */
const AMBER_HUES = [80, 92] as const;
/** What the marks keep from each other and from the signal, in normal and in red-green deficient vision, where lightness allows. */
const STATUS_MARK_DISTANCE = 0.08;
/** How far a mark may move from its own lightness to reach that distance. */
const MARK_REACH = 0.16;
/** Caution first: it keeps the lightest, most amber mark, and the others move off it. */
const MEANINGS = ["warning", "destructive", "success", "info"] as const;
/** The tint: the lightness of a ground, with the chroma that lets it read as its hue instead of as grey or beige. */
const WASH = { light: { l: 0.945, c: 0.075 }, dark: { lift: 0.09, ceiling: 0.42, c: 0.06 } } as const;

/** The least of the normal, protanope and deuteranope distances between two colours. */
export function statusDistance(a: string, b: string): number {
  return Math.min(oklabDistance(a, b), cvdDistance(a, b, "protan"), cvdDistance(a, b, "deutan"));
}

function statusMarks(sources: Readonly<Record<(typeof MEANINGS)[number], string>>, surfaces: readonly string[], card: string, foreground: string, muted: string,
  signal: string, dark: boolean, label: string, material: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const placed = [signal];
  const ground = hexToOklch(card);
  // Muted text is solved against the grounds a scheme already has, so a dark tint is never lighter than the lightest of them.
  const lightest = Math.max(...surfaces.map((surface) => hexToOklch(surface).l));
  for (const name of MEANINGS) {
    const palette = hexToOklch(sources[name]);
    const h = name === "warning" ? Math.min(AMBER_HUES[1], Math.max(AMBER_HUES[0], palette.h)) : palette.h;
    const c = Math.min(MARK_CHROMA[1], Math.max(MARK_CHROMA[0], palette.c));
    // Ink and muted text are written on the tint, so it steps back toward the ground, and then gives up chroma, until both read.
    let wash: string | undefined;
    for (let back = 0; back <= 0.06 && wash === undefined; back += 0.01) {
      const l = dark ? Math.min(WASH.dark.ceiling, ground.l + WASH.dark.lift, lightest) - back : WASH.light.l + back / 2;
      for (let chroma: number = dark ? WASH.dark.c : WASH.light.c; chroma >= 0.03 && wash === undefined; chroma -= 0.005) {
        const candidate = oklchToHex({ l, c: chroma, h });
        if (contrastRatio(foreground, candidate) >= 7 && contrastRatio(muted, candidate) >= 4.5) wash = candidate;
      }
    }
    if (wash === undefined) throw new Error(`Unreadable tint: ${label}/${name}-wash`);
    // A graphic: 3:1 on every ground it is drawn on, its own tint included.
    // On the window material a mark is also drawn on the glass ground; tints are opaque and are not.
    const grounds = [...surfaces, wash, ...material];
    const at = (l: number) => oklchToHex({ l, c, h });
    const clears = (hex: string) => grounds.every((surface) => contrastRatio(hex, surface) >= 3);
    let l: number = dark ? MARK_LIGHTNESS.dark : MARK_LIGHTNESS.light;
    while (!clears(at(l))) {
      l += dark ? 0.0025 : -0.0025;
      if (l <= 0 || l >= 1) throw new Error(`Color cannot reach required contrast: ${label}/${name}-fill`);
    }
    // Marks solved to one contrast floor end at one luminance, where a red and a green are one colour to a red-green
    // deficient eye. Each mark after the first moves further from the ground until it is told apart from those placed.
    const nearest = (hex: string) => Math.min(...placed.map((other) => statusDistance(hex, other)));
    let mark = at(l), distance = nearest(mark);
    // Toward the ground first: where the contrast allows it, the mark keeps its chroma there, and away from the ground
    // a light mark in a dark scheme washes out to near white.
    for (let moved = 0.005; distance < STATUS_MARK_DISTANCE && moved <= MARK_REACH; moved += 0.005) {
      for (const candidate of [at(l + (dark ? -moved : moved)), at(l + (dark ? moved : -moved))]) {
        if (!clears(candidate)) continue;
        const found = nearest(candidate);
        if (found > distance) [mark, distance] = [candidate, found];
      }
    }
    placed.push(mark);
    out[`${name}-fill`] = mark;
    out[`${name}-wash`] = wash;
  }
  return out;
}

/** Every terminal role a scheme must supply; the derivation reads each one, so none may be missing or invented. */
const TERMINAL_ROLES = [
  "background", "foreground", "cursor", "selectionBackground",
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const satisfies readonly (keyof ColorScheme["terminal"])[];

/** Report every missing, unknown or malformed role at once instead of failing on the first, or filling in a default. */
function assertRoleSet(label: string, expected: readonly string[], actual: Record<string, unknown>, valid?: (value: unknown) => boolean): void {
  const have = Object.keys(actual);
  const missing = expected.filter((name) => !have.includes(name));
  const unknown = have.filter((name) => !expected.includes(name));
  const malformed = valid ? have.filter((name) => expected.includes(name) && !valid(actual[name])) : [];
  if (missing.length + unknown.length + malformed.length === 0) return;
  throw new Error([
    `Invalid ${label}:`,
    missing.length ? `missing ${missing.join(", ")}` : "",
    unknown.length ? `unknown ${unknown.join(", ")}` : "",
    malformed.length ? `not #rrggbb ${malformed.join(", ")}` : "",
  ].filter(Boolean).join(" "));
}

const isHex = (value: unknown) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** The same colour `dL` lighter (or darker) in OKLCH, hue and chroma kept; `mix()` can only move toward the foreground. */
function step(hex: string, dL: number): string {
  if (dL === 0) return hex;
  const color = hexToOklch(hex);
  return oklchToHex({ ...color, l: Math.min(1, Math.max(0, color.l + dL)) });
}

/**
 * The deepest depth each shell aims for, in OKLCH lightness from the scheme background (docs/DESIGN.md, Depth). Light
 * planes are the brightest step and every recess sits below them; dark planes step up from the canvas and recesses
 * step below it. A convex control's gradient starts `raiseTop` above the plane and ends `raiseSpan` below its top.
 */
const DEPTH_TARGET = {
  light: { canvas: -0.055, card: 0, sink: -0.075, sinkSoft: -0.035, raiseTop: 0, raiseSpan: 0.02 },
  dark: { canvas: 0, card: 0.04, sink: -0.035, sinkSoft: -0.015, raiseTop: 0.05, raiseSpan: 0.025 },
} as const;
/** Neighbouring grounds stay this far apart (contrast ratio): a visible step, not a WCAG figure. */
const DEPTH_SEPARATION = 1.06;

/** Every text role a row can draw on the selection plate, the "needs you" signal included (it labels text too). */
const PLATE_TEXT_ROLES = ["foreground", "muted-foreground", "destructive", "warning", "success", "info", "emphasis", "signal",
  "action-view", "action-branch", "action-compact",
  "file-add-fg", "file-delete-fg", "file-modify-fg", "file-session-fg", "file-reference-fg"] as const;
/** Every graphic role a row can draw on the plate: lines, rings and chart marks. */
const PLATE_GRAPHIC_ROLES = ["ui-line", "ring", "focus-ring", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5"] as const;
const DEPTH_SCALE_STEP = 0.005;

/**
 * The first ground from `start` in `direction` (lighter 1, darker -1) a visible step from `fixed`; `start` counts only
 * when it already lies on that side. Undefined when the lightness range ends first.
 */
function apart(fixed: string, start: string, direction: 1 | -1) {
  const sign = (hex: string) => Math.sign(hexToOklch(hex).l - hexToOklch(fixed).l);
  let ground = sign(start) === direction ? start : fixed;
  while (contrastRatio(fixed, ground) < DEPTH_SEPARATION) {
    const next = step(ground, direction * DEPTH_SCALE_STEP);
    if (next === ground) return undefined;
    ground = next;
  }
  return ground;
}

/**
 * The opaque depth grounds: the plane, canvas and recesses at `plane` of the target, the convex gradient's top lifted
 * `raise` of the target above the plane; the gradient keeps its full span.
 * Every one joins the contrast solver's surface set, so text stays readable on each.
 */
function depthGrounds(background: string, dark: boolean, plane: number, raise: number) {
  const target = dark ? DEPTH_TARGET.dark : DEPTH_TARGET.light;
  // The plane, the main session panel and the canvas are three neighbouring steps, brightest first: the panel sits on the
  // canvas and the planes beside and on the panel. The panel is flat, never recessed, and starts halfway. Where the scaled
  // targets leave a pair closer than a visible step, the free side moves: a dark shell steps the panel and then the canvas
  // down, a light one steps the panel and then the plane up. Neither direction can re-solve danger or approval (a darker
  // dark ground or a lighter light ground only adds contrast), so the solved depth below is untouched by it.
  const scaledCard = step(background, target.card * plane), scaledCanvas = step(background, target.canvas * plane);
  const half = oklchToHex(mixOklch(hexToOklch(scaledCard), hexToOklch(scaledCanvas), 0.5));
  let card: string | undefined, main: string | undefined, canvas: string | undefined;
  if (dark) {
    card = scaledCard;
    main = apart(card, half, -1);
    canvas = main && apart(main, scaledCanvas, -1);
  } else {
    canvas = scaledCanvas;
    main = apart(canvas, half, 1);
    card = main && apart(main, scaledCard, 1);
  }
  // At this depth the three steps do not fit between the scheme's background and the end of the lightness range.
  if (!card || !main || !canvas) return undefined;
  // A recess starts at its scaled target and goes no shallower than a visible step below the main panel.
  const recess = (dL: number) => {
    let l = dL;
    while (contrastRatio(step(background, l), main) < DEPTH_SEPARATION) {
      l -= DEPTH_SCALE_STEP;
      if (l < -1) throw new Error("A recess cannot step below the main panel");
    }
    return step(background, l);
  };
  return {
    card, canvas, "surface-main": main,
    sink: recess(target.sink * plane), "sink-soft": recess(target.sinkSoft * plane),
    "raise-top": step(card, target.raiseTop * raise), "raise-bottom": step(card, target.raiseTop * raise - target.raiseSpan),
  };
}

/**
 * Each scheme takes the deepest fraction of the target depth that keeps danger and approval exactly as the scheme's
 * ground ladder solves them without the depth grounds (opaque and on glass): first for the plane, the canvas and the
 * recesses, with the plane apart from the canvas, then for the convex gradient on that plane. A deeper light ground or
 * a brighter dark ground would re-solve those colours, which never change; a scheme that cannot have a visible step on
 * those terms throws rather than loosen a floor. A raise of 0 leaves the gradient's top on the plane.
 */
function solveDepth(background: string, dark: boolean, ladder: readonly string[], glassGround: string,
  pinned: readonly (readonly [string, string, string])[], label: string) {
  const keeps = (grounds: Record<string, string> | undefined) => {
    // Too shallow for three visible steps: no deeper ground was involved, so it re-solves nothing; the result is checked
    // for fitting below.
    if (!grounds) return true;
    const surfaces = [...ladder, ...Object.values(grounds)];
    return pinned.every(([source, opaque, glass]) => {
      const solved = readableColor(source, surfaces, 4.5, dark, label);
      return solved === opaque && readableColor(solved, [...surfaces, glassGround], 4.5, dark, label) === glass;
    });
  };
  // Deeper only ever re-solves more, so the deepest passing scale on the grid is found by bisection.
  const deepest = (passes: (scale: number) => boolean) => {
    const scale = (index: number) => Math.round((1 - index * DEPTH_SCALE_STEP) * 1000) / 1000;
    if (passes(1)) return 1;
    let fails = 0, passing = Math.round(1 / DEPTH_SCALE_STEP);
    if (!passes(scale(passing))) return undefined;
    while (passing - fails > 1) {
      const middle = Math.floor((fails + passing) / 2);
      if (passes(scale(middle))) passing = middle;
      else fails = middle;
    }
    return scale(passing);
  };
  const plane = deepest((scale) => keeps(depthGrounds(background, dark, scale, 0)));
  if (plane === undefined || !depthGrounds(background, dark, plane, 0)) {
    throw new Error(`Depth grounds cannot keep danger and approval with the plane, the main panel and the canvas a visible step apart: ${label}`);
  }
  const raise = deepest((scale) => keeps(depthGrounds(background, dark, plane, scale)));
  const grounds = raise === undefined ? undefined : depthGrounds(background, dark, plane, raise);
  if (!grounds) throw new Error(`The convex gradient cannot keep danger and approval: ${label}`);
  // A button held on the canvas (the title band) has its own ground: the shared sink is solved against the main panel,
  // and on the canvas it can land on the canvas itself. It sinks a visible step below the canvas; where that step would
  // re-solve danger or approval, or a dark canvas has no visible step left above black, it steps up a visible step
  // instead, which never re-solves them in that case. Either way the press is a visible change, never the flat canvas.
  const canvasSink = ([-1, 1] as const).map((direction) => apart(grounds.canvas, grounds.canvas, direction))
    .find((ground) => ground !== undefined && keeps({ ...grounds, "canvas-sink": ground }));
  if (!canvasSink) throw new Error(`A pressed button on the canvas cannot keep danger and approval: ${label}`);
  return { plane, raise, grounds: { ...grounds, "canvas-sink": canvasSink } };
}

/** The grey macOS vibrancy lets through in a dark window over a white page, worked back from a picture of the rail. */
const BRIGHT_MATERIAL = 233;

export function resolveTheme(scheme: ColorScheme): ResolvedTheme {
  assertRoleSet(`terminal palette for ${scheme.id}`, TERMINAL_ROLES, scheme.terminal as unknown as Record<string, unknown>, isHex);
  const dark = scheme.shell === "dark";
  const palette = scheme.terminal;
  const cyan = cyanFromBlue(palette.blue);
  const bg = hexToOklch(palette.background), fg = hexToOklch(palette.foreground);
  const mix = (t: number) => oklchToHex(mixOklch(bg, fg, t));
  // The ground ladder every scheme had before the depth grounds; danger and approval are solved against it.
  const ladder = {
    background: palette.background,
    popover: mix(0.055),
    muted: mix(0.065),
    secondary: mix(0.075),
    accent: mix(0.10),
    "message-user-bg": mix(0.10),
    "input-bar-bg": mix(0.025),
    "code-bg": mix(0.025),
    "surface-sunken": mix(0.015),
    surface: mix(0.025),
    "surface-raised": mix(0.045),
    "surface-overlay": mix(0.055),
  };
  // The worst neutral material at the default cover bounds every supported tint
  // above it. Include opaque theme surfaces for selected rows and status-dot rings.
  // The glass tint paints `surface`, not the plane: the plane's step is a depth cue for opaque windows, and the tint
  // stays on the ladder the glass status colours were solved for.
  const material = dark ? 140 : 168;
  const roundGround = dark ? Math.ceil : Math.floor;
  const glassOver = (grey: number) => `#${[1, 3, 5].map((offset) => roundGround(
    Number.parseInt(ladder.surface.slice(offset, offset + 2), 16) * DEFAULT_GLASS_TINT / 100
    + grey * (1 - DEFAULT_GLASS_TINT / 100),
  ).toString(16).padStart(2, "0")).join("")}`;
  const glassGround = glassOver(material);
  const pinned = [palette.red, palette.yellow].map((source) => {
    const opaque = readableColor(source, Object.values(ladder), 4.5, dark, `${scheme.id}/ladder`);
    return [source, opaque, readableColor(opaque, [...Object.values(ladder), glassGround], 4.5, dark, `${scheme.id}/ladder`)] as const;
  });
  const depth = solveDepth(palette.background, dark, Object.values(ladder), glassGround, pinned, `${scheme.id}/depth`).grounds;
  const surfaceHex = { ...ladder, ...depth };
  const ink = (lightness: number) => oklchToHex({ l: lightness, c: Math.min(fg.c, 0.012), h: fg.h });
  const foreground = ink(dark ? 0.985 : 0.16);
  const surfaces = Object.values(surfaceHex);
  const muted = readableColor(ink(dark ? 0.708 : 0.523), surfaces, 4.5, dark, `${scheme.id}/muted`);
  const status = Object.fromEntries(Object.entries({ destructive: palette.red, warning: palette.yellow, success: palette.green, info: palette.blue, emphasis: palette.yellow })
    .map(([key, color]) => [key, readableColor(color, surfaces, 4.5, dark, `${scheme.id}/${key}`)]));
  const uiLine = readableColor(mix(dark ? 0.54 : 0.52), surfaces, 3, dark, `${scheme.id}/ui-line`);
  // Text is drawn straight on a surface or on an added or removed line's wash over it.
  const diffGrounds = ["success", "destructive"].flatMap((state) => surfaces.map((surface) => blend(status[state]!, surface, 0.15)));
  const selectionBackground = palette[scheme.selection ?? "selectionBackground"];
  const selectionForeground = readableColor(foreground,
    [...surfaces, ...diffGrounds].map((ground) => blend(selectionBackground, ground, SELECTION_WASH_ALPHA)), 4.5, dark, `${scheme.id}/selection`);
  const readableOn = (color: string) => contrastRatio("#ffffff", color) >= contrastRatio("#111111", color) ? "#ffffff" : "#111111";
  // Status text shares these colours with icons, so require body-text contrast too.
  const glassHex = Object.fromEntries(Object.entries(status)
    .map(([key, color]) => [key, readableColor(color, [...surfaces, glassGround], 4.5, dark, `${scheme.id}/glass-${key}`)]));
  // The glass signal is split like the opaque one. `signal` labels text, so like every glass status it is solved for
  // 4.5:1 on the glass material: glass never lowers text contrast. `signal-fill` draws the dot, the halo, the dot ring
  // and the badge fill; a graphic needs 3:1, so it keeps its saturation and stays apart from the glass statuses in
  // normal and red-green deficient vision. Text on the fill takes `signal-foreground`.
  const glassStatuses = Object.values(glassHex);
  glassHex.signal = readableColor(SIGNAL_SOURCE, [...surfaces, glassGround], 4.5, dark, `${scheme.id}/glass-signal`);
  const glassSignalFill = signalColor([...surfaces, glassGround], glassStatuses, 3, dark, `${scheme.id}/glass-signal-fill`);
  if (contrastRatio(readableOn(glassSignalFill), glassSignalFill) < 4.5) throw new Error(`Unreadable glass signal badge: ${scheme.id}`);
  // The meaning marks on the material: the same derivation with the worst glass ground among the grounds and the glass
  // signal as the neighbour, so a mark on the sidebar is the hue it is elsewhere and not the darkened text colour.
  const glassMarks = statusMarks({ warning: palette.yellow, destructive: palette.red, success: palette.green, info: palette.blue },
    surfaces, surfaceHex.card, foreground, muted, glassSignalFill, dark, `${scheme.id}/glass`, [glassGround]);
  const glassStatus = Object.fromEntries([
    ...MEANINGS.map((name) => [`${name}-fill`, hexToTriple(glassMarks[`${name}-fill`] as string)]),
    ...Object.entries(glassHex).flatMap(([key, color]) => [
      [key, hexToTriple(color)],
      ...(key === "emphasis" || key === "signal" ? [] : [[`${key}-foreground`, hexToTriple(readableOn(color))]]),
    ]),
    ["signal-fill", hexToTriple(glassSignalFill)],
    ["signal-foreground", hexToTriple(readableOn(glassSignalFill))],
  ]) as GlassStatusTokens;
  const border = mix(0.10), strong = mix(0.32);
  const colors: Record<string, string> = {
    ...surfaceHex,
    foreground, "card-foreground": foreground, "popover-foreground": foreground,
    primary: foreground, "primary-foreground": palette.background,
    "secondary-foreground": foreground, "muted-foreground": muted, "accent-foreground": foreground,
    destructive: status.destructive!, "destructive-foreground": readableOn(status.destructive!),
    warning: status.warning!, "warning-foreground": readableOn(status.warning!),
    success: status.success!, "success-foreground": readableOn(status.success!),
    info: status.info!, "info-foreground": readableOn(status.info!),
    emphasis: status.emphasis!,
    border, input: border, ring: foreground, "ui-line": uiLine,
    "message-user-fg": foreground, overlay: "#000000",
    "focus-ring": foreground, "link-fg": foreground,
    "selection-bg": selectionBackground, "selection-fg": selectionForeground,
    // The keycap's lip is its only edge, and it must stay a step apart from the keycap ground; it keeps the 18% step.
    "kbd-bg": mix(0.065), "kbd-border": mix(0.18), "code-fg": foreground,
    // A code block's edge is the base border, stepped only where its own ground sits too close to it.
    "code-border": readableColor(border, [surfaceHex["code-bg"]], 1.1, dark, `${scheme.id}/code-border`),
    // A divider that carries structure (a header rule, a status bar's edge) is the base border stepped the same way where
    // the plane, the main panel or the window background sits too close to it: the 10% base alone falls under 1.1:1 (1.08:1
    // on nord's plane).
    divider: readableColor(border, [surfaceHex.card, surfaceHex["surface-main"], palette.background], 1.1, dark, `${scheme.id}/divider`),
    // Chart marks are non-text graphics (3:1 on every surface); action colours label text and badges (4.5:1). Both keep
    // their palette hue and move only in lightness, like the status colours.
    // Magenta means only "needs you" (the signal), so no other mark takes the palette's magenta: the third chart mark
    // and the view action take the cyan turned from the scheme's blue.
    ...Object.fromEntries(chartColors([palette.blue, palette.green, cyan, palette.yellow, palette.red], surfaces, dark, scheme.id)
      .map((color, index) => [`chart-${index + 1}`, color])),
    ...Object.fromEntries(([["action-branch", palette.yellow], ["action-compact", palette.blue]] as const)
      .map(([key, hue]) => [key, readableColor(hue, surfaces, 4.5, dark, `${scheme.id}/${key}`)])),
    "border-subtle": mix(0.10), "border-strong": strong,
    // The command button's gradient top: a step off the primary fill, toward the ground it sits on.
    "primary-top": step(foreground, dark ? -0.04 : 0.08),
    // The one shadow ink every depth recipe draws with, and the bevel highlight a convex control catches.
    "shadow-ink": dark ? "#000000" : oklchToHex({ l: 0.2, c: Math.min(fg.c, 0.03), h: fg.h }),
    "depth-lip": dark ? foreground : surfaceHex.card,
  };
  // The view action sits beside the compact action, whose hue it was turned from; it keeps the chart marks' distance.
  colors["action-view"] = apartFrom(readableColor(cyan, surfaces, 4.5, dark, `${scheme.id}/action-view`),
    { "action-compact": colors["action-compact"] }, dark, `${scheme.id}/action-view`);
  // Signal: text-capable on every surface, a filled badge whose ink is readable on it, and a quiet tinted pill.
  const signal = signalColor(surfaces, Object.values(status), 4.5, dark, `${scheme.id}/signal`);
  colors.signal = signal;
  colors["signal-fill"] = signal;
  colors["signal-foreground"] = readableOn(signal);
  if (contrastRatio(colors["signal-foreground"], signal) < 4.5) throw new Error(`Unreadable signal badge: ${scheme.id}`);
  Object.assign(colors, statusMarks({ warning: palette.yellow, destructive: palette.red, success: palette.green, info: palette.blue },
    surfaces, surfaceHex.card, foreground, muted, signal, dark, scheme.id));
  // File-change marks (created/deleted/modified files, session files, file references and the selected row) wash their
  // palette hue over the surface for the badge, and keep the hue as text readable on that wash and on every surface.
  const washOver = (color: string, amount: number) => blend(color, surfaceHex.surface, amount);
  colors["signal-wash"] = washOver(signal, 0.10);
  if (contrastRatio(foreground, colors["signal-wash"]) < 4.5) throw new Error(`Unreadable signal pill: ${scheme.id}`);
  // The selected row is computed first: its change counts are drawn straight on it, so every mark must clear it too.
  const fileSelection = washOver(palette.blue, 0.16);
  colors["file-selection-bg"] = fileSelection;
  if (contrastRatio(foreground, fileSelection) < 4.5) throw new Error(`Unreadable selected file row: ${scheme.id}`);
  // Session files take the cyan turned from the reference blue, so they are solved last and kept the chart marks'
  // distance from the reference and created-file marks they sit beside.
  for (const [kind, hue] of [["add", palette.green], ["delete", palette.red], ["modify", palette.yellow],
    ["reference", palette.blue], ["session", cyan]] as const) {
    const wash = washOver(hue, 0.15);
    colors[`file-${kind}-bg`] = wash;
    const readable = readableColor(hue, [wash, fileSelection, ...surfaces], 4.5, dark, `${scheme.id}/file-${kind}`);
    colors[`file-${kind}-fg`] = kind === "session"
      ? apartFrom(readable, { "file-reference-fg": colors["file-reference-fg"], "file-add-fg": colors["file-add-fg"] }, dark,
        `${scheme.id}/file-session-fg`)
      : readable;
  }
  if (diffGrounds.some((ground) => contrastRatio(foreground, ground) < 4.5)) throw new Error(`Unreadable diff text: ${scheme.id}`);
  // The selection plate (SelectionPlate): the hover ground, `accent`, where it stands a step from both the plane it sits on
  // and the glass rail's opaque fallback (`surface`); otherwise the nearest step from `accent` that does, toward the foreground first. The
  // raise gradient cannot be the plate: in a light scheme its top is the plane itself. Like the depth grounds, the plate backs
  // off for the colours already solved: it is not added to the surface set (that would re-solve danger and approval). It is
  // solved last and checked against every role drawn on a ground: each text role, the signal included, at 4.5, and each
  // graphic at 3. A scheme where no step keeps them all throws.
  const solved = (name: string) => {
    const color = colors[name];
    if (color === undefined) throw new Error(`${scheme.id}/selection-plate: ${name} is not solved before the plate`);
    return color;
  };
  const plateText = PLATE_TEXT_ROLES.map(solved);
  const plateGraphics = PLATE_GRAPHIC_ROLES.map(solved);
  const plateFits = (hex: string) => [surfaceHex.card, surfaceHex.surface].every((ground) => contrastRatio(hex, ground) >= DEPTH_SEPARATION)
    && plateText.every((text) => contrastRatio(text, hex) >= 4.5) && plateGraphics.every((mark) => contrastRatio(mark, hex) >= 3);
  let selectionPlate = surfaceHex.accent;
  for (let dL = 0.005; !plateFits(selectionPlate) && dL <= 0.1; dL += 0.005) {
    selectionPlate = [dark ? dL : -dL, dark ? -dL : dL].map((delta) => step(surfaceHex.accent, delta)).find(plateFits) ?? selectionPlate;
  }
  if (!plateFits(selectionPlate)) throw new Error(`${scheme.id}/selection-plate: no step from the card and the surface keeps the text and graphic roles`);
  colors["selection-plate"] = selectionPlate;
  // On dark glass over a bright window (macOS vibrancy over a white page) the rail turns mid grey and the opaque plate
  // reads as a near-black block. There a selected row paints the plate see-through, only as strong as its
  // text and marks need, the unsolved background-running dot (`action-view`) included; a hovered row takes half.
  let glassRows: GlassRowGrounds | null = null;
  if (dark) {
    const strength = glassRowStrength(selectionPlate, [glassGround, glassOver(BRIGHT_MATERIAL)],
      { text: [foreground, ...Object.values(glassHex)], graphics: [glassSignalFill, solved("action-view")] }, `${scheme.id}/glass-row`);
    const row = (alpha: number) => `${hexToTriple(selectionPlate)} / ${alpha}`;
    glassRows = { selected: row(strength), hover: row(strength / 2) };
  }
  assertRoleSet(`derived tokens for ${scheme.id}`, [...THEME_TOKEN_NAMES, ...THEME_SURFACE_NAMES], colors, isHex);
  return {
    id: scheme.id, shell: scheme.shell, terminal: palette,
    tokens: Object.fromEntries(THEME_TOKEN_NAMES.map((name) => [name, hexToTriple(colors[name]!)])) as ThemeTokens,
    surfaces: Object.fromEntries(THEME_SURFACE_NAMES.map((name) => [name, hexToTriple(colors[name]!)])) as ThemeSurfaces,
    glassStatus,
    glassRows,
  };
}

export function resolveAppearanceScheme(appearance: AppearanceSettings, prefersDark: boolean): ColorScheme {
  const shell = appearance.mode === "system" ? (prefersDark ? "dark" : "light") : appearance.mode;
  const scheme = requireScheme(shell === "dark" ? appearance.darkScheme : appearance.lightScheme);
  if (scheme.shell !== shell) throw new Error(`Color scheme does not match mode: ${scheme.id}`);
  return scheme;
}

/** Writes one scheme's semantic color tokens onto the document root; every window that hosts app UI paints through this. */
export function applySchemeColors(scheme: ColorScheme, doc: Document = document): ResolvedTheme {
  const theme = resolveTheme(scheme);
  const root = doc.documentElement;
  root.setAttribute("data-scheme", theme.id);
  root.setAttribute("data-shell", theme.shell);
  root.style.colorScheme = theme.shell;
  for (const [name, value] of Object.entries(STATIC_DESIGN_TOKENS)) root.style.setProperty(name, value);
  for (const [name, value] of Object.entries({ ...theme.tokens, ...theme.surfaces })) root.style.setProperty(`--${name}`, value);
  for (const [name, value] of Object.entries(theme.glassStatus)) root.style.setProperty(`--glass-${name}`, value);
  // An empty value takes the property away, for a light scheme after a dark one.
  root.style.setProperty("--glass-row-selected", theme.glassRows?.selected ?? "");
  root.style.setProperty("--glass-row-hover", theme.glassRows?.hover ?? "");
  return theme;
}

/** The single pre-paint and live-update path for colors and UI fonts. */
export function applyAppearance(appearance: AppearanceSettings, doc: Document = document, prefersDark = doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false): ResolvedTheme {
  const theme = applySchemeColors(resolveAppearanceScheme(appearance, prefersDark), doc);
  applyUiFont(appearance.font, doc);
  const codeFamily = appearance.terminalFont?.family || DEFAULT_APPEARANCE.terminalFont.family;
  const families = codeFamily.match(/"[^"]*"|'[^']*'|[^,"']+/g) ?? [];
  const hasGeneric = families.some((family) => /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|ui-rounded|math|emoji|fangsong)$/i.test(family.trim()));
  doc.documentElement.style.setProperty("--font-mono", hasGeneric ? codeFamily : `${codeFamily}, monospace`);
  // The one glass token, shared by both shells. Only `html[data-glass]` rules read it, so a window without the material
  // carries it unused.
  doc.documentElement.style.setProperty("--glass-tint-alpha", String(glassTintAlpha(appearance.glassTint ?? DEFAULT_GLASS_TINT)));
  return theme;
}

/** Writes the user's UI font family and size scale onto the document root, which the stylesheet's rem scale and font stack read. */
export function applyUiFont(font: AppearanceSettings["font"], doc: Document = document): void {
  const root = doc.documentElement;
  const family = font?.family;
  if (family && family !== "system") root.style.setProperty("--ave-font-family", family);
  else root.style.removeProperty("--ave-font-family");
  root.style.setProperty("--ave-font-size-scale", String(font?.sizeScale ?? FONT_SIZE_SCALE_DEFAULT));
}
