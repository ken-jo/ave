// @vitest-environment jsdom
/**
 * The one loader. Every spinner in the renderer goes through it so the reduced-motion rule is written once: a raw
 * `animate-spin` keeps spinning under `prefers-reduced-motion`, because the global reduced-motion block collapses the
 * `--motion-*` tokens and Tailwind's `spin` keyframe does not read them.
 */
import "../../../../test/renderer/setup.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, render, renderHook } from "@testing-library/react";
import { RefreshCw } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import { LOADING_MIN_VISIBLE_MS, LOADING_REVEAL_DELAY_MS, Loader, useLoadingReveal } from "../loader.js";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const STRING_LITERAL = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const PREFERENCE_BRANCH = /\b(?:reduceMotion|reducedMotion|prefersReducedMotion)\s*\?\s*(["'`])\1\s*:\s*$/;

/** Endless pulse/ping/bounce tokens with no reduced-motion stop, as `file:line token`. */
function pulseOffenders(sources: readonly { rel: string; text: string }[]): string[] {
  const offenders: string[] = [];
  for (const { rel, text } of sources) {
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(STRING_LITERAL)) {
        // A template literal may hold nested class strings (`${on ? "a animate-pulse" : "b"}`); split those apart too.
        const tokens = (m[1] ?? m[2] ?? m[3] ?? "").split(/[\s"'`${}]+/).filter(Boolean);
        const stopped = tokens.includes("motion-reduce:animate-none") || PREFERENCE_BRANCH.test(line.slice(0, m.index));
        for (const token of tokens) {
          const loop = /^((?:[a-z0-9-]+:)*)animate-(?:pulse|ping|bounce)$/.exec(token);
          if (loop && !(loop[1] ?? "").includes("motion-safe:") && !stopped) offenders.push(`${rel}:${i + 1} ${token}`);
        }
      }
    });
  }
  return offenders;
}

interface CssRule { selectors: string[]; body: string; within: string[] }

/** Innermost style rules with their enclosing at-rule preludes; comments are dropped. */
function cssRules(css: string): CssRule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  const stack: { prelude: string; start: number; nested: boolean }[] = [];
  let mark = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      const parent = stack.at(-1);
      if (parent) parent.nested = true;
      stack.push({ prelude: text.slice(mark, i).trim(), start: i + 1, nested: false });
      mark = i + 1;
    } else if (ch === "}") {
      const block = stack.pop();
      if (block && !block.nested) {
        rules.push({ selectors: block.prelude.split(",").map((s) => s.trim()), body: text.slice(block.start, i), within: stack.map((b) => b.prelude) });
      }
      mark = i + 1;
    } else if (ch === ";") {
      mark = i + 1;
    }
  }
  return rules;
}

/** Selectors whose animation runs forever with no reduced-motion rule for the same selector that ends it. */
function endlessWithoutReducedMotion(css: string): { checked: number; offenders: string[] } {
  const rules = cssRules(css).filter((rule) => !rule.within.some((at) => at.startsWith("@keyframes")));
  const reduced = (rule: CssRule) => rule.within.some((at) => /^@media\b.*prefers-reduced-motion:\s*reduce/.test(at));
  const stops = new Set(rules.filter(reduced)
    .filter((rule) => /\banimation(?:-name)?\s*:/.test(rule.body) && !/\binfinite\b/.test(rule.body))
    .flatMap((rule) => rule.selectors));
  const endless = rules.filter((rule) => !reduced(rule) && /\banimation(?:-iteration-count)?\s*:[^;]*\binfinite\b/.test(rule.body));
  return { checked: endless.length, offenders: endless.flatMap((rule) => rule.selectors).filter((selector) => !stops.has(selector)) };
}

describe("Loader", () => {
  it("spins only while motion is allowed", () => {
    const { container } = render(<Loader />);
    const svg = container.querySelector("svg[data-loader]");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("class")).toContain("animate-spin");
    expect(svg?.getAttribute("class")).toContain("motion-reduce:animate-none");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it.each([
    [12, "h-3 w-3"],
    [14, "h-3.5 w-3.5"],
    [16, "h-4 w-4"],
  ] as const)("draws the %ipx icon step", (size, cls) => {
    const { container } = render(<Loader size={size} />);
    expect(container.querySelector("svg")?.getAttribute("class")).toContain(cls);
  });

  it("spins a given glyph under the same rule", () => {
    const { container } = render(<Loader icon={RefreshCw} />);
    const svg = container.querySelector("svg[data-loader]");
    expect(svg?.getAttribute("class")).toContain("lucide-refresh-cw");
    expect(svg?.getAttribute("class")).toContain("motion-reduce:animate-none");
  });

  it("is the only place in src that spins", () => {
    const root = join(__dirname, "../../..");
    const offenders = sourceFiles(root)
      .filter((path) => !path.endsWith(join("components", "ui", "loader.tsx")))
      .filter((path) => /(^|[\s"'`:])animate-spin\b/.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path));
    expect(offenders).toEqual([]);
  });

  it("leaves no other continuous animation running under reduced motion", () => {
    // A pulsing placeholder or dot is the same endless motion as a spin. Each class string that carries one either gates
    // the token itself with `motion-safe:`, carries `motion-reduce:animate-none` in the same class string, or is the
    // motion branch of a conditional on the reduced-motion preference (`reduceMotion ? "" : "animate-pulse"`).
    const root = join(__dirname, "../../..");
    expect(pulseOffenders(sourceFiles(root).map((path) => ({ rel: relative(root, path), text: readFileSync(path, "utf8") })))).toEqual([]);
    expect(pulseOffenders([{ rel: "Probe.tsx", text: [
      `const a = "h-2 animate-pulse"; const b = "motion-reduce:animate-none";`,
      `const c = cn("animate-ping", reduceMotion && "x");`,
      `const d = "motion-safe:animate-pulse"; const e = "animate-bounce motion-reduce:animate-none";`,
      `const f = reduceMotion ? "" : "animate-pulse";`,
    ].join("\n") }])).toEqual(["Probe.tsx:1 animate-pulse", "Probe.tsx:2 animate-ping"]);
  });

  it("stops every endless stylesheet animation under reduced motion", () => {
    const css = readFileSync(join(__dirname, "../../../styles.css"), "utf8");
    const endless = endlessWithoutReducedMotion(css);
    expect(endless.checked).toBeGreaterThanOrEqual(2);
    expect(endless.offenders).toEqual([]);
    expect(endlessWithoutReducedMotion(".spin { animation: x 1s linear infinite; }\n@media (prefers-reduced-motion: reduce) { .other { animation: none; } }").offenders)
      .toEqual([".spin"]);
  });

  it("shows a usually-fast loading state only after the delay, then for at least the minimum", () => {
    vi.useFakeTimers();
    try {
      const { result, rerender } = renderHook(({ loading }) => useLoadingReveal(loading), { initialProps: { loading: true } });
      expect(result.current).toBe("waiting");
      // A load that ends inside the delay never shows anything.
      act(() => { vi.advanceTimersByTime(LOADING_REVEAL_DELAY_MS - 1); });
      rerender({ loading: false });
      expect(result.current).toBe("settled");
      act(() => { vi.advanceTimersByTime(LOADING_REVEAL_DELAY_MS * 2); });
      expect(result.current).toBe("settled");
      // A slower one shows, and stays for the minimum even though it ends right away.
      rerender({ loading: true });
      act(() => { vi.advanceTimersByTime(LOADING_REVEAL_DELAY_MS); });
      expect(result.current).toBe("shown");
      act(() => { vi.advanceTimersByTime(10); });
      rerender({ loading: false });
      expect(result.current).toBe("shown");
      act(() => { vi.advanceTimersByTime(LOADING_MIN_VISIBLE_MS - 20); });
      expect(result.current).toBe("shown");
      act(() => { vi.advanceTimersByTime(20); });
      expect(result.current).toBe("settled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take arrived content away when the reveal delay passes in the same turn as the data", () => {
    // Regression: the reveal timer could fire after the data had arrived but before the hook's effects cleared it, and
    // the minimum hold then replaced the content with the loading state for 300ms. Here the data and the 100ms mark
    // land in one batch; the loading state was never on screen, so nothing may be held.
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      const { rerender } = renderHook(({ loading }) => {
        const phase = useLoadingReveal(loading);
        seen.push(phase);
        return phase;
      }, { initialProps: { loading: true } });
      act(() => { vi.advanceTimersByTime(LOADING_REVEAL_DELAY_MS - 1); });
      act(() => {
        rerender({ loading: false });
        vi.advanceTimersByTime(1);
      });
      act(() => { vi.advanceTimersByTime(LOADING_MIN_VISIBLE_MS * 2); });
      expect(seen).not.toContain("shown");
      expect(seen.at(-1)).toBe("settled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks the folder loading states as a busy status region", () => {
    const root = join(__dirname, "../../..");
    for (const [rel, testId] of [["ui/renderer/components/folder-view/FolderColumn.tsx", "folder-column-loading"], ["ui/renderer/components/folder-view/FileViewer.tsx", "folder-viewer-loading"]] as const) {
      const text = readFileSync(join(root, rel), "utf8");
      expect(text, rel).toContain("useLoadingReveal(");
      const line = text.split("\n").find((l) => l.includes(`data-testid="${testId}"`));
      expect(line, rel).toMatch(/role="status" aria-busy="true"/);
    }
  });
});
