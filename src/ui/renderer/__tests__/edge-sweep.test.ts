/**
 * Exaggerated-edge sweep (docs/DESIGN.md, Depth). In every shipped scheme `primary` and `ring` are the foreground, so a
 * resting `border-primary` or a `ring-*` outside focus draws a full-foreground line around a card, chip or row. A
 * selection is a raised plate, a match or a status a tint, a focus the 2px outline. Each file below has been swept; this
 * keeps a full-foreground edge from coming back to it.
 *
 * Allowed: anything under a focus variant (`focus:`, `focus-visible:`, `focus-within:`, `has-focus-visible:`,
 * `has-[:focus-visible]:`), anything under the drop-target mark (`data-drop-target:`, a board column or stage tab while a
 * card is held over it: that ring is the drop target's function), and a filled chip whose border is its own fill
 * (`border-primary` beside `bg-primary`).
 */
import { describe, expect, it } from "vitest";
import { readRepoFile } from "../../../__tests__/test-helpers.js";

const SWEPT: Record<string, string[]> = {
  settings: [
    "src/ui/renderer/tabs/AppearanceTab.tsx",
    "src/ui/renderer/tabs/StartupTab.tsx",
    "src/ui/renderer/tabs/PermissionsTab.tsx",
    "src/ui/renderer/tabs/ShortcutsTab.tsx",
    "src/ui/renderer/tabs/SubscriptionProvidersSection.tsx",
    "src/ui/renderer/tabs/TelegramConnectionContent.tsx",
  ],
  marketplace: [
    "src/ui/renderer/tabs/git-marketplace/GitMarketplaceTab.tsx",
    "src/ui/renderer/tabs/git-marketplace/DirectInstallView.tsx",
  ],
  chat: [
    "src/ui/renderer/components/ToolGroupCard.tsx",
    "src/ui/renderer/components/permissions/PermissionModeBadge.tsx",
    "src/ui/renderer/components/MemorySearchPanel.tsx",
    "src/ui/renderer/components/WorkspaceStatsSection.tsx",
    "src/ui/renderer/components/RemoteA2AActionButton.tsx",
    "src/ui/renderer/components/BrowserWorkspaceCard.tsx",
  ],
  approvals: [
    "src/ui/renderer/components/work-approvals/WorkApprovalStack.tsx",
    "src/ui/renderer/components/permissions/ApprovalDock.tsx",
  ],
  board: [
    "src/ui/renderer/components/WorkBoardPanel.tsx",
    "src/ui/renderer/components/work-board/BoardStageTab.tsx",
    "src/ui/renderer/components/work-board/BoardDragSurface.tsx",
    "src/ui/renderer/components/work-board/LiveRunPanel.tsx",
    "src/ui/renderer/components/schedule/BoardScheduleCards.tsx",
    "src/ui/renderer/components/schedule/SchedulePanel.tsx",
  ],
};

/** The near-foreground edge colours: `primary` and `ring` are the foreground in every scheme, `ui-line` is a 3:1 control line. */
const EDGE_NAMES = "primary|foreground|ring|ui-line";
const SIDES = "(?:-[trblxyse])?";
const FOREGROUND_EDGE = new RegExp([
  `border${SIDES}-(?:${EDGE_NAMES})(?:\\/\\S*)?`,
  "ring(?:-\\d)?",
  `ring-(?:${EDGE_NAMES})(?:\\/\\S*)?`,
  `outline-(?:${EDGE_NAMES})(?:\\/\\S*)?`,
  // An arbitrary value naming one of them: `border-[hsl(var(--primary))]`, `outline-[color:var(--ring)]`.
  `(?:border${SIDES}|ring|outline)-\\[[^\\]]*--(?:${EDGE_NAMES})\\b[^\\]]*\\]`,
].map((form) => `(?:${form})`).join("|"));

/** Every class token on a line that draws a foreground edge outside focus. */
function foregroundEdges(source: string): string[] {
  const found: string[] = [];
  source.split("\n").forEach((line, index) => {
    if (/^\s*(?:\/\/|\*)/.test(line)) return;
    // A filled chip's border is its own fill: `border-primary` beside `bg-primary`, under the same variants, in the same
    // class string only.
    for (const literal of line.match(/"[^"]*"|'[^']*'|`[^`]*`/g) ?? [line]) {
      const tokens = literal.slice(1, -1).split(/[\s{}$]+/).filter(Boolean);
      for (const raw of tokens) {
        const parts = raw.split(":");
        const token = (parts.pop() ?? "").replace(/^!|!$/g, "");
        if (parts.some((variant) => /focus|^data-drop-target$/.test(variant))) continue;
        if (!new RegExp(`^(?:${FOREGROUND_EDGE.source})$`).test(token)) continue;
        const prefix = parts.map((p) => `${p}:`).join("");
        if (/^border-primary$/.test(token) && tokens.some((other) => other.replace(/^!|!$/g, "") === `${prefix}bg-primary`)) continue;
        found.push(`${index + 1}: ${raw}`);
      }
    }
  });
  return found;
}

/** The marketplace's tab rows mark the open tab with the selected plate, not a 2px foreground underline. */
const UNDERLINE_TABS = ["src/ui/renderer/tabs/git-marketplace/GitMarketplaceTab.tsx", "src/ui/renderer/tabs/git-marketplace/DirectInstallView.tsx"];

describe("no full-foreground edge outside focus", () => {
  it("settings: a chosen chip is the raise plate, not a filled primary (foreground) chip", () => {
    for (const file of [...(SWEPT.settings ?? []), ...(SWEPT.marketplace ?? []), "src/ui/renderer/tabs/WebTab.tsx", "src/ui/renderer/tabs/TerminalBehaviorFields.tsx"]) {
      expect(readRepoFile(file), file).not.toMatch(/border-primary bg-primary/);
    }
  });

  it("banners: every window banner is a tint ground in its status colour, with no border, and popover-foreground text", () => {
    const css = readRepoFile("src/styles.css");
    for (const [level, token] of [["info", "info"], ["warning", "warning"], ["critical", "destructive"]] as const) {
      expect(css, level).toContain(`.ave-banner-${level} { background-color: color-mix(in srgb, hsl(var(--${token})) var(--opacity-subtle), hsl(var(--popover))); }`);
    }
    const marketplace = readRepoFile("src/ui/renderer/components/MarketplaceAnnouncementBanner.tsx");
    for (const level of ["info", "warning", "critical"]) expect(marketplace, level).toContain(`container: "ave-banner-${level}"`);
    const notices = readRepoFile("src/ui/renderer/components/RetiredProviderNotice.tsx");
    expect(notices).toContain("ave-banner-warning");
    expect(notices).toContain("ave-banner-info");
    for (const [file, source] of [["MarketplaceAnnouncementBanner", marketplace], ["RetiredProviderNotice", notices]] as const) {
      const containers = source.split("\n").filter((line) => /shadow-\[var\(--elevation-floating\)\]/.test(line));
      expect(containers.length, file).toBeGreaterThan(0);
      for (const line of containers) {
        expect(line, file).toContain("text-popover-foreground");
        expect(line, file).not.toMatch(/(?:^|[\s"'`])border(?:-[a-z]+)?(?:\/\S*)?(?=[\s"'`$])/);
        expect(line, file).not.toMatch(/\bbg-popover\b/);
      }
      // The status colour falls under 4.5:1 on its own tint: no title, body or dismiss text is drawn in it.
      expect(source, file).not.toMatch(/text-(?:info|warning|destructive)\/\(--opacity-emphatic\)/);
    }
    expect(marketplace).not.toMatch(/container: "[^"]*border/);
    expect(readRepoFile("src/ui/renderer/components/MemoryQuestionBox.tsx")).toMatch(/border-transparent [^"]*shadow-\[var\(--elevation-floating\)\]/);
  });

  it("danger and warning actions keep a drawn edge: a width as well as a colour", () => {
    for (const [file, variants] of [
      ["src/ui/renderer/components/permissions/ApprovalDecisionBar.tsx", ["danger"]],
      ["src/ui/renderer/tabs/McpTab.tsx", ["danger", "caution"]],
      ["src/ui/renderer/tabs/PluginConfigTab.tsx", ["danger"]],
    ] as const) {
      const source = readRepoFile(file);
      for (const variant of variants) expect(source, `${file} ${variant}`).toContain(`variant="${variant}"`);
      // A colour-only edge on a plate or outline button draws nothing: the plate has no border width.
      expect(source, file).not.toMatch(/(?<!\bborder )border-(?:destructive|warning)\/\(--opacity-medium\)/);
    }
    expect(readRepoFile("src/ui/renderer/components/work-approvals/PlanDecisionControls.tsx")).not.toMatch(/"border-destructive"/);
  });

  it("a plate button names no background, border colour, focus ring or transition the plate would hide or override", () => {
    // The plate paints its gradient over `bg-*`, has no border width, focuses with the outline and owns its own transition.
    const dead = [
      // The send/stop, attach and shortcuts buttons (the plain text buttons beside them keep their own ring and fade).
      ["src/ui/renderer/components/InputActionBar.tsx", /border-input-bar-border|active:scale-90|h-\[26px\] w-\[26px\][^"]*(?:transition-|focus-visible:ring-)/],
      ["src/ui/renderer/components/SlashPicker.tsx", /shrink-0 bg-input-bar p-0/],
      ["src/ui/renderer/ChatView.tsx", /bg-card\/\(--opacity-solid\)[^"]*backdrop-blur/],
      ["src/ui/renderer/components/SideChatView.tsx", /bg-card\/\(--opacity-solid\)[^"]*backdrop-blur/],
      ["src/components/ui/calendar.tsx", /border-border bg-muted\/30/],
    ] as const;
    for (const [file, pattern] of dead) expect(readRepoFile(file), file).not.toMatch(pattern);
  });

  it("popups: the mention menu, the slash menu and the terminal find bar float on the floating shadow, with no drawn border", () => {
    for (const [file, testId] of [
      ["src/ui/renderer/components/ResourceMentionMenu.tsx", "resource-mention-menu"],
      ["src/ui/renderer/components/InlineSlashMenu.tsx", "inline-slash-menu"],
      ["src/ui/renderer/components/TerminalFindBar.tsx", "terminal-find-bar"],
    ] as const) {
      const source = readRepoFile(file);
      expect(source, file).toContain(`data-testid="${testId}"`);
      const surface = source.split("\n").find((line) => /\bbg-popover\b/.test(line)) ?? "";
      expect(surface, `${file} popup surface`).toContain("shadow-[var(--elevation-floating)]");
      expect(surface, `${file} popup surface`).not.toMatch(/(?:^|[\s"'`])border(?:-border)?(?=[\s"'`])/);
      expect(surface, `${file} popup surface`).not.toMatch(/\bshadow-e\d\b/);
    }
  });

  it("composer: the frame keeps its focus outline's reach inside the clipping column on every side", () => {
    // The column clips, so the frame never sits flush with it: sides and bottom by margin, top by padding.
    const frame = readRepoFile("src/ui/renderer/components/ChatComposerDock.tsx").split("\n")
      .find((line) => /<div className=\{`relative mx-3 mb-2 /.test(line)) ?? "";
    expect(frame, "composer frame wrapper").toMatch(/"pt-9" : "pt-1"/);
  });

  it("structural dividers: a header rule or a status row's edge draws on the stepped divider, not the bare border", () => {
    // The 10% base border can vanish on a plane (1.001:1 on solarized-dark), so a line that carries structure uses
    // `border-divider`, which the resolver steps to 1.1:1 against the plane, the main panel and the window.
    const header = readRepoFile("src/ui/renderer/components/TurnChangeDetail.tsx").split("\n")
      .find((line) => line.includes("<header ")) ?? "";
    expect(header, "turn change header").toMatch(/\bborder-b border-divider\b/);
    expect(readRepoFile("src/ui/renderer/components/PtyTerminalView.tsx"), "terminal status rows").not.toMatch(/\bborder-b border-border\b/);
    expect(readRepoFile("src/styles.css")).toMatch(/--color-divider: hsl\(var\(--divider\)\);/);
  });

  it("terminal: status rows and command rows carry their meaning in a label, not a 4px side bar", () => {
    for (const file of ["src/ui/renderer/components/TerminalObservationContent.tsx", "src/ui/renderer/components/PtyTerminalView.tsx"]) {
      expect(readRepoFile(file), file).not.toMatch(/border-l-4/);
    }
    // The sticky "jump" bar over the output floats on its shadow; it draws no bottom line as well.
    expect(readRepoFile("src/ui/renderer/components/PtyTerminalView.tsx")).not.toMatch(/border-b border-border bg-popover[^"]*shadow-e1/);
  });

  it("chat: chips and status marks draw no near-foreground line at rest; a danger mark keeps its colour", () => {
    // The unknown permission mode and the queue's unchecked box drew `muted-foreground`, a near-foreground line.
    const badge = readRepoFile("src/ui/renderer/components/permissions/PermissionModeBadge.tsx");
    expect(badge).toMatch(/strict: "border-destructive text-destructive"/);
    expect(badge).not.toMatch(/border-muted-foreground/);
    expect(readRepoFile("src/ui/renderer/components/MessageQueuePanel.tsx")).not.toMatch(/border-muted-foreground/);
    // A selected card or scope is the raised plate.
    for (const file of ["src/ui/renderer/components/MemorySearchPanel.tsx", "src/ui/renderer/components/BrowserWorkspaceCard.tsx"]) {
      expect(readRepoFile(file), file).toContain("SELECTED_ROW_RAISE");
    }
  });

  it("board: a running chip is the working tone, the schedule's open view the plate, and its chips draw no foreground fill or frame", () => {
    const board = readRepoFile("src/ui/renderer/components/WorkBoardPanel.tsx");
    expect(board).not.toMatch(/bg-primary\/\(--opacity-subtle\) text-primary/);
    const schedule = readRepoFile("src/ui/renderer/components/schedule/SchedulePanel.tsx");
    expect(schedule).not.toMatch(/border-b-2|border-foreground bg-foreground|border-2 border-primary|border-muted-foreground/);
    expect(schedule).toContain("SELECTED_ROW_RAISE");
    expect(readRepoFile("src/ui/renderer/components/schedule/BoardScheduleCards.tsx")).not.toMatch(/border-2|shadow-e\d/);
    // The card in flight floats on e1 with no border; the steer field is a well, not a ringed box.
    expect(readRepoFile("src/ui/renderer/components/work-board/BoardDragSurface.tsx")).toMatch(/<DragOverlay[^>]*>\{dragTitle !== null && <div className="rounded-lg bg-card p-3 text-body-sm shadow-e1"/);
    expect(readRepoFile("src/ui/renderer/components/work-board/LiveRunPanel.tsx")).not.toMatch(/border-primary|ring-2 ring-ring/);
  });

  for (const file of UNDERLINE_TABS) {
    it(`marketplace: ${file} marks the open tab with the plate, not an underline`, () => {
      const source = readRepoFile(file);
      expect(source).not.toMatch(/border-b-2/);
      expect(source).toContain("SELECTED_ROW_RAISE");
    });
  }

  it("approvals: the reviewer's box and the review details are tints with no drawn edge; the choice badges too", () => {
    const decision = readRepoFile("src/ui/renderer/components/permissions/PermissionDecisionCard.tsx");
    const reviewBox = /export function reviewBoxClass[\s\S]*?\n}/.exec(decision)?.[0] ?? "";
    expect(reviewBox).toContain("bg-destructive/(--opacity-subtle)");
    expect(reviewBox).not.toMatch(/\bborder/);
    const tool = readRepoFile("src/ui/renderer/components/ToolApprovalContent.tsx");
    expect(tool).not.toContain("border-border-strong");
    expect(tool).not.toMatch(/rounded-md border \$\{reviewClassName\}/);
    const ask = readRepoFile("src/ui/renderer/components/AskUserQuestionCard.tsx");
    const badge = /function ChoiceBadge[\s\S]*?\n}/.exec(ask)?.[0] ?? "";
    expect(badge).toContain("bg-current/(--opacity-soft)");
    expect(badge).not.toMatch(/\bborder\b/);
  });

  it("finds the patterns it is meant to find, and lets focus and filled chips through", () => {
    expect(foregroundEdges(`<div className="border border-primary ring-1 ring-primary" />`)).toEqual(["1: border-primary", "1: ring-1", "1: ring-primary"]);
    expect(foregroundEdges(`<b className="focus-visible:ring-2 focus-visible:ring-ring has-[:focus-visible]:ring-2 focus-visible:outline-ring" />`)).toEqual([]);
    // A drop target's ring under its mark passes; the same ring at rest, or under another data mark, does not.
    expect(foregroundEdges(`<b className="data-drop-target:ring-2 data-drop-target:ring-ring" />`)).toEqual([]);
    expect(foregroundEdges(`<b className="ring-2 ring-ring data-active:ring-ring" />`)).toEqual(["1: ring-2", "1: ring-ring", "1: data-active:ring-ring"]);
    expect(foregroundEdges(`<b className="rounded-full border border-primary bg-primary text-primary-foreground" />`)).toEqual([]);
    expect(foregroundEdges(`<b className="ring-primary/(--opacity-medium)" />`)).toEqual(["1: ring-primary/(--opacity-medium)"]);
    // An outline in a foreground colour at rest, a logical side, an important flag, an arbitrary value and the control line.
    expect(foregroundEdges(`<b className="outline-2 outline-ring border-s-primary !border-foreground border-[hsl(var(--primary))] border-ui-line" />`))
      .toEqual(["1: outline-ring", "1: border-s-primary", "1: !border-foreground", "1: border-[hsl(var(--primary))]", "1: border-ui-line"]);
    // The fill must share the class string and the variants: a hover-only fill or a fill in another string is no excuse.
    expect(foregroundEdges(`<b className="border-primary hover:bg-primary" />`)).toEqual(["1: border-primary"]);
    expect(foregroundEdges(`cn("border-primary", "bg-primary")`)).toEqual(["1: border-primary"]);
  });

  for (const [area, files] of Object.entries(SWEPT)) {
    for (const file of files) {
      it(`${area}: ${file}`, () => {
        expect(foregroundEdges(readRepoFile(file))).toEqual([]);
      });
    }
  }
});
