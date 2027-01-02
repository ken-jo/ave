# Design

## Source of truth
- Status: Active
- Last refreshed: 2026-08-27 (Asia/Seoul)
- Primary product surfaces: Ave desktop renderer, responsive chat workspace, plugin pages, settings, marketplace, right-side action/activity surfaces.
- Evidence reviewed:
  - A public index of design-system write-ups
  - VS Code workbench benchmark (2026-08-27): `code.visualstudio.com/api/references/theme-color`,
    `/docs/getstarted/userinterface`, `/api/ux-guidelines/{overview,sidebars,editor-actions,context-menus}`
  - Design-system write-ups from reference agent hosts and terminal tools
  - Local token system: `src/styles.css`, `src/shared/theme-bundles.ts`, `src/ui/renderer/theme/`
  - Local component surfaces: `src/ui/renderer/components/ChatSidePanel.tsx` (the work panel, which holds tool activity), `Sidebar.tsx`, `InputActionBar.tsx`, plugin host pages
  - Local docs: `docs/development/theme-system.md`

## Brand
- Personality: calm, technical, high-agency, and work-focused.
- Product feel: an operator workbench, not a marketing page. The app should feel dense, clear, and stable under long-running agent work.
- Trust signals: visible state, accurate side-effect reporting, preserved position/context, restrained interaction feedback, and clear boundaries between navigation, work canvas, plugins, and settings.
- Avoid: decorative cards, nested boxes, one-note color palettes, gradient blobs, hero composition, oversized headings inside tool surfaces, and heavy shadows as the primary hierarchy tool.

## Product goals
- Give users a reliable desktop agent environment where chat, tools, plugins, settings, and local status can coexist without visual noise.
- Make side effects and system state legible: files read/written, plugin calls, MCP calls, model/mode, approvals, indexing, and permissions.
- Keep repeated workflows efficient: navigation must preserve context, controls must remain compact, and plugin pages must share one host-level layout grammar.
- Support localized UI as a first-class path, including Japanese and Chinese, without falling back to English for newly added product text.
- Make theme work predictable by routing colors, surfaces, focus, and motion through product tokens rather than component-local reinvention.

## Personas and jobs
- Primary personas: developers, AI-workflow operators, plugin builders, and reviewers using Ave for iterative desktop work.
- User jobs:
  - Continue a task while understanding what the agent is doing.
  - Inspect plugin/system state without losing chat or scroll context.
  - Resize the workspace while keeping conversations, focus, and drafts intact.
  - Configure model, provider, reasoning, approvals, language, and theme with minimal hunting.
  - Review recent side effects quickly during or after a run.

## Information architecture
- Primary navigation: left sidebar owns app-wide routes and plugin entry points.
- Primary canvas: route content owns the main work area. Page bodies should not be wrapped in extra decorative boxes when the page itself is already a surface.
- Top/page navigation: first-depth plugin or settings pages may expose a simple back control when leaving the current page should return to the previous route.
- Responsive layout: shell and canvas geometry determine sidebar placement, visible tiles, and panel docking. Resizing preserves conversation ownership and the saved tile layout.
- Secondary surfaces: action panels, popovers, command pickers, and inspectors float above the canvas only when they are temporary or auxiliary.

## Design principles
1. Product UI is the reference.
   - Use real app state and real product surfaces. Do not add abstract decoration to make a screen look designed.
2. Hierarchy comes from tokens and layout.
   - Prefer whitespace, hairlines, semantic surfaces, and restrained elevation. Avoid box-in-box layouts unless the inner box is a distinct repeated item, modal, or framed tool.
3. Accent color means work.
   - Reserve primary accent for active work, selected state, send/confirm actions, and important live state. Status colors remain literal: success, warning, destructive, info.
4. Motion explains change.
   - Every state or structure change moves, briefly, and nothing moves for its own sake. It never distracts from text, code, or tool output.
5. Token-first implementation.
   - New colors, shadows, focus rings, and motion values must enter through shared tokens when they represent reusable UI language.
6. Localization is a product requirement.
   - New user-facing strings must be added to both src/i18n/messages/en.ts and ko.ts.
7. Attention is spent on decisions, not on activity.
   - The next decision a person must make is visible without visiting each pane: a waiting
     card is marked wherever it is hidden (see `PendingAnswerDot`).
   - Normal execution stays quiet. A notice is sent only when it is absolutely necessary,
     following VS Code's notification guideline ("only sending notifications when absolutely
     necessary", https://code.visualstudio.com/api/ux-guidelines/notifications); the
     notification hierarchy under Interaction states picks the narrowest surface that fits.

## Visual language
- Color:
  - Components consume semantic tokens (`bg-card`, `text-foreground`, `border-border`, `text-primary`, etc.).
  - Theme bundles map semantic tokens to palettes. Components do not consume primitive palette values directly.
  - Themes are colour schemes (`src/ui/renderer/theme/schemes/catalog.ts`, six per shell, chosen in Settings › Appearance). A scheme supplies only a terminal palette; `src/ui/renderer/theme/resolve-theme.ts` derives every semantic token from it — surfaces, status, diff and file-change colours — and enforces their contrast, so no scheme sets a component colour directly.
  - Every derived role has a declared contrast class in `schemes.test.ts` (`ROLE_CLASS`), checked on every scheme: text 4.5:1 on every text ground (body, muted, status, action and file-change colours), graphics 3:1 (focus ring, control lines, chart marks), inks 4.5:1 on their own fill, decorative lines only told apart from their ground. A new token without a class fails the test. Hover never drops a label below its floor (hover fills move toward the foreground, so it may be lower than rest, never under the floor). A colour that misses its floor is moved in lightness by the resolver with its hue kept; floors are not lowered. Chart marks must also stay apart from each other (OKLab distance ≥ 0.08 between any two, `CHART_MIN_DISTANCE`); the resolver moves a mark further from the surface when solving for contrast brings it too close to another.
  - The scheme contract is strict: a palette that misses, invents or malforms a role, or a derivation that misses or invents a token, throws once with every offending name. Nothing is filled in with a default.
  - The light first-paint block in `src/styles.css` is exactly the resolver's output for the default light scheme (tested); regenerate it when a derivation changes.
  - Every `var(--x)`, `(--x)` shorthand (including the `/(--opacity-*)` modifier) and `getPropertyValue("--x")` the renderer reads is written somewhere: a CSS or style-object declaration or `setProperty`. Optional knobs read only with a fallback (`var(--expand-max-h, 1200px)`) and names built at runtime (`var(--${token})`) are listed in the test with a reason; retired names (with their replacement) cannot come back (`css-variables.test.ts`). Paired colours are named `-fg`/`-bg` (`--file-add-fg`/`--file-add-bg`, `--diff-add-fg`/`--diff-add-bg`); a diff hunk adds and removes lines, a file mark adds, deletes and modifies files.
  - Colour literals are not allowed in renderer source or in stylesheets under `src/`: hex, named colours, and `rgb()`/`hsl()`/`oklch()`/`oklab()`/`lab()`/`lch()`/`hwb()`/`color()` with literal channels. A relative colour built from a token and `color-mix()` of tokens are fine. `scripts/check-color-tokens.mjs` fails `bun run build` on them, with a short, reasoned allow-list (mask stops, the shell hairline ink), and fails closed when it cannot read the trees it checks.
- Typography:
  - Use system UI text for renderer surfaces and monospace only for code, paths, commands, counters, and technical metadata.
  - Type scale: one name per step. Every step is rem-based, so it follows the user's appearance
    font-size setting. Sizes below are what renders at the default setting (root 14px, 1rem = 14px);
    the named-by-px primitives (`--type-size-12`) are nominal at a 16px root and render at 0.875 of
    their name by default:
    - `text-tiny` (10px, 15px line): badges, counters, keycaps, and status pills.
    - `text-dense` (11px, 16.5px line): dense chrome, tool-card metadata, row secondary text.
    - `text-micro` (10.5px, 14px line): the default body inside dense panels, lists, metadata, and
      chrome. Add `tracking-(--type-tracking-wide)` where single-line chrome wants the wider spacing.
    - `text-caption` (10.5px, 15.75px line): captions and compact labels that wrap. It is a separate
      step from `micro` because its line is taller.
    - `text-body-sm` (12.25px, 17.5px line): comfortable body, control labels, dialog copy.
    - `text-body` (14px, 21px line): lead paragraphs and compact headings; rare by design.
    - `text-lg` and above: page titles and section headers only — never inside repeated items.
  - Tailwind's stock `text-xs`, `text-sm` and `text-base` are second names for `micro`, `body-sm`
    and `body`, so they are not used.
  - Arbitrary sizes (`text-[11px]`, `text-[0.7rem]`) are not allowed anywhere Tailwind scans
    (`src/**`): a fixed length ignores the user's font-size setting and splits the ladder. Add a
    step to the scale instead; a new step also needs a `TYPE_SCALE` entry in `src/lib/utils.ts`,
    or `cn()` reads it as a text colour and drops the real one. `scripts/check-type-tokens.mjs`
    fails `bun run build` on any of them and on the retired stock names, including with a
    line-height modifier (`text-sm/6`) and inside a stylesheet's `@apply`.
  - No viewport-scaled type and no negative letter spacing in app UI.
  - Compact panels use compact headings; hero-scale type belongs only to real hero surfaces, which the app generally should not need.
- Spacing/layout rhythm:
  - Prefer dense 4/8/12/16px rhythm.
  - Toolbars and panels should have stable dimensions so counters, icons, hover states, and localized text do not resize the layout.
  - Page sections are full-width bands or unframed layouts with constrained inner content, not floating cards inside cards.
- Shape/radius/elevation:
  - Product cards stay at 8px radius or less unless an existing primitive requires otherwise.
  - Floating auxiliary surfaces may use 12px radius when they need clear separation.
  - Nested corners are concentric: inner radius = outer radius − border − padding. When the gap reaches the
    outer radius (the result is zero or less), the inner element keeps a small radius of its own, 1.5px, and it
    is never rounder than the md step. A container declares `--r-outer` and `--r-pad` (border + padding) and its
    child takes `rounded-nested` (`src/styles.css`); menus, selects, tabs and the segmented control do. The
    rail and the sidebar card hand their rows the md step instead (`--r-outer` md, `--r-pad` 0): the card's
    own corner less the gap would leave them nearly square beside the conversation rows. Header-band controls
    in a shell card take `rounded-chrome-control`. The shell cards follow the same rule against the window:
    `--shell-card-radius` is the OS window corner (`--window-radius`: macOS 26 16px, Windows 11 8px, frameless
    Linux 0) less the 8px inset, with a 4px floor. The composer box is derived the other way, outward from the
    button in its corner (`--composer-radius`, about 16px), so it is the one surface above 12px.
  - Elevation uses `--elevation-floating` or the `shadow-e1`…`shadow-e4` ladder (scheme overlay colour), never
    Tailwind's stock `shadow`/`shadow-sm`…`shadow-2xl`. A resting card, plate or pane is the depth plane and a flat edge
    the depth hairline: material depth (plane, raise, sink) is a separate axis with its own roles, see [Depth](#depth).
  - Radii come from the scale (`rounded-sm`/`md`/`lg`, `rounded-xl` for floating surfaces) or a
    `--shape-radius-*` token; no literal `rounded-[10px]` and nothing above `rounded-xl`. An
    arbitrary radius is built from tokens alone: a token mixed with a length
    (`rounded-[min(var(--radius-md),10px)]`) gets its own `--radius-*` name in `src/styles.css`
    (`rounded-control-sm`) and a `RADIUS` entry in `src/lib/utils.ts`.
    `scripts/check-shape-tokens.mjs` fails `bun run build` on any of these, on a stock shadow with
    an opacity modifier (`shadow-md/20`), on the bare `shadow` class, and inside `@apply`.
    Elevation steps are registered as shadows in `src/lib/utils.ts`, so `shadow-none` replaces them.
- Stacking (z-order ladder):
  - Canvas content stays at `z-0`–`z-30` (sticky headers/rails at `z-10`–`z-30`).
  - Conversation notices use `z-30`, below request cards and docked auxiliary panels at `z-40`. Other floating overlays (dialog, popover, command picker, tooltip) share `z-50` and rely on portal/mount order within it.
  - A dialog dims the window with one overlay colour and does not blur it. A backdrop blur leaves text readable on the
    translucent glass surfaces and wipes it out on opaque ones, so the window would show several strengths at once.
  - Hidden agent browser tabs have one window-level floating preview each at `z-30` inside the canvas stacking context, below approvals/questions (`z-40`) and floating decision lanes (`z-50`). The inset, padded bottom-right stack reserves visible composer and decision controls. Pictures use a fixed 16:9 thumbnail box, about 240×135px, cropping the frame from the top-left; the live badge belongs to the picture. Below 480px they become favicon/title chips. The stack never scrolls: newest tabs keep full pictures, older tabs become chips, and a +N chip opens the first hidden tab when individual chips cannot fit. The measured pane body keeps cards below its header and above composer, approval and question controls, including during dragging. Enter or click reveals the tab, including retained surfaces without an assigned pane. Delete or × hides a card for the acting turn; actual activation or a subsequent turn's first use re-arms it. Position and dismissal last only in memory. The [observation contract](architecture/architecture.md#agent-activity-observation) owns capture and visibility; the composer has no browser preview row.
  - Dev-only tier: `--z-dev-overlay` (60, `z-(--z-dev-overlay)`) sits above the overlay band so development tooling such as the component labels stays on top of dialogs. Product UI never uses it.
  - Arbitrary escapes (`z-[9000]`-style) are drift, not a tier.
- Motion: one source, `MOTION_MS` and `MOTION_EASE` in `src/ui/renderer/theme/design-tokens.ts`, writes the CSS
  tokens, the numbers script animations use (`timing()` in `src/components/ui/motion/motion-tokens.ts`) and the
  plugin `--ave-motion-*` names (only ever added to; the old ones keep publishing).
  - Durations:

    | Token | Value | Use |
    |---|---|---|
    | `--motion-instant` | 0ms | focus ring, selection state, anything that must be immediate |
    | `--motion-fast` | 120ms | hover, press-down, small fades, exits of small things, count swap |
    | `--motion-base` | 200ms | component, popover and menu enter, depth crossfade, short reorder |
    | `--motion-slow` | 320ms | panel and dock enter, long moves, number tween, track fill |
    | `--motion-stagger` | 24ms | per-item delay in a group, at most 4 steps |
    | `--motion-loop` | 1200ms | the period of a "working now" loop |

    Classes write `duration-(--motion-fast|base|slow|instant)`.
  - Curves: `ease-standard` (`--motion-ease-standard`) moves on screen and carries every effect (colour, shadow,
    opacity); `ease-enter` (`--motion-ease-out`, strong decelerate) is for arrivals and press-down; `ease-exit`
    (`--motion-ease-in`, accelerate) is for departures; `ease-spring` (`--motion-ease-spring`, a `linear()` spring with
    1.5% overshoot) moves transforms only. Effects never overshoot.
  - Enter and exit: an exit is one step shorter than its enter (slow→base, base→fast, fast→fast), travels half the
    distance (8px in, 4px out; scale 0.96 in, 0.98 out), and accelerates where the enter decelerates.
  - Choreography:

    | Interaction | Motion | Duration | Curve |
    |---|---|---|---|
    | Press (`.ave-press`) | raise→sink shadow and plate ground, 0.5px down; release springs back | down `fast`, release `base` | down `enter`; release `spring` (transform), `standard` (depth) |
    | Hover | tint, or flat→raise on a ghost | `fast` | `standard` |
    | Docked work panel, sidebar | the column takes its width in one step; the panel slides 16px and fades in, 8px out | `slow` / `base` | `spring` + `standard` / `exit` |
    | Card arrives (message, tool group, board card, approval, a pane tile opened beside) | rises 8px and fades in; leaves 4px up; tiles restored at launch stay still | `base` / `fast` | `enter` / `exit` |
    | Popover, menu, select, tooltip (`.ave-float`) | fades and grows from 0.96 at the Radix origin, 4px from its side | `base` / `fast` (tooltip `fast`) | `enter` / `exit` |
    | Dialog (`.ave-dialog-*`) | overlay fades; content grows from 0.96, leaves to 0.98 | `base` / `fast` | `enter` / `exit` |
    | List reorder (`<Reorder>`: the sidebar's conversations and surfaces) | each moved item travels from its old rect; leavers exit as inert ghosts; a selection plate on a moving row rides the same move; a project switch or the pane bindings arriving is a new, still population | `base` ≤ 120px, else `slow` | `spring` |
    | Selection plate (`useSelectionPlate`, `SelectionPlate`) | One plate per list (the rail, the sidebar's home row, tree, footer and nav flyout) slides to the new row. Text colour changes at once. A resized list moves the plate with its row without a slide. | `base` (`slow` past 240px) | `spring` with a crossfade when it cannot slide |
    | Determinate progress (`.ave-track-fill`) | `scaleX` from the track's start | `base` | `standard` |
    | Toggle confirm (star, pin, copy) | the glyph scales to 1.06 and back, never on mount | `base` | `enter` |
    | Expand / collapse (`.ave-anim-expand`) | named exception: `max-height` with an opacity fade | `slow` | `standard` |
    | Composer grow (`.ave-composer-grow`) | named exception: the field's `height` follows its text, up to its cap; the first height is set at once | `fast` | `standard` |
    | Focus ring | never animated | `instant` | — |

  - Rules:
    - Interruptible: state drives targets and a new state retargets from where the motion is. Keyframes are only for
      mount, unmount and loops; never chain one animation's end into the next.
    - No motion on first paint: `:root[data-motion="ready"]` is set two frames after the first commit, and every mount
      enter waits for it. A surface's first population is what was already there: a restored transcript, a session
      switch or a reopened list does not animate (`EnterScope`, `<Reorder>`), and neither does a saved layout applied at
      launch, such as the sidebar's fold (`useEnterExit`'s `still`). Only arrivals after that enter, once.
    - Never block input: nothing entering or present ignores the pointer; an exiting node is `inert`; no state waits
      on an animation.
    - Focus is never animated away: when a focused element leaves, focus moves to its successor before the exit starts.
      `outline` is never in a transition.
    - A dialog stays mounted through its exit. One its parent mounts only while open (`{item && <MoveDialog … />}`)
      goes inside `<HoldWhileClosing>`, which keeps the last element on screen, closed, until its content has left, and
      starts each open as a fresh instance.
    - Signal marks (`[data-signal]`) have no motion of their own; they move only with the element that carries them.
    - Loops say "working now" and nothing else: the `Loader` spin, `.ave-working-pulse` (running marks and dots, the
      boot splash dots, unknown progress), the browser loading line and skeleton placeholders. Text never scrolls on
      its own; a long line ends in an ellipsis with the whole text as its tooltip.
    - No expression: no scale above 1.06, no rotation but the loader, no confetti, bursts or shared-element screen
      transitions.
    - Layout properties do not animate. A width or height change happens in one step and the content moves; the
      expand/collapse rule and the composer grow are the two named exceptions. Motion is `transform` and `opacity`, with box-shadow and the
      plate ground only on the one element being pressed or selected.
    - `prefers-reduced-motion` is authoritative: every token but the loop period collapses (durations to 1ms so
      exits still end, curves to linear, stagger to 0), every loop stops in its own rule with a static cue, and the
      layout is the same.
  - Gates: `scripts/check-motion-tokens.mjs` fails `bun run build` on a literal or off-scale duration, a delay that is
    not the stagger step, a stock or arbitrary curve, the broad `transition`/`transition-all`, a transition of a layout
    property outside the named exceptions, a spring on an effect, literal timings in stylesheets and served `<style>`
    blocks, and literal options beside `.animate()`. `loader.test.tsx` pins the reduced-motion collapse, the first-paint
    gate on every mount enter, the loop allowlist, and still signal marks. This motion system supersedes the earlier
    plan to keep motion at fades only (plan Q4, PR3 step 5).
  - One loader: every in-progress spin is the `Loader` primitive (`src/components/ui/loader.tsx`),
    at the 12/14/16 icon steps, never a raw `animate-spin`. Under `prefers-reduced-motion` it
    stands still and the adjacent label or disabled control carries the busy state.
  - A loading state that usually resolves at once (a local folder listing, a cached file) goes
    through `useLoadingReveal` (`src/components/ui/loader.tsx`): nothing but an empty `aria-busy`
    region for the first 100ms, then the loading state as a `role="status"` `aria-busy` region for
    at least 300ms, so neither a fast load nor one that ends just after the delay flashes it. These
    are appearance timings, not motion, so they hold under reduced motion too. The minimum only
    holds a loading state that was actually on screen; content that arrived before then is never
    hidden. Only a first load with nothing to show uses it: content already on screen stays while it
    reloads. Waits that are known to be slow show at once.
  - Pane-local notices fade on `--motion-fast` without changing layout, using opacity and
    transform above conversation docks. Each stays mounted through its exit.
- Keycaps: every shortcut shown as keys is the `Kbd` primitive (`src/components/ui/kbd.tsx`) —
  `sm` inline in hints, menus and buttons, `md` in shortcut lists and the tour; `tone="inherit"` inside a
  tinted button or pill, `tone="plain"` for a bare chord at the end of a row. No local `<kbd>` recipes.
- Imagery/iconography:
  - Use lucide icons for actions and categories when available.
  - Icon sizes (de-facto standard): 14px (`h-3.5 w-3.5`) is the default in dense chrome and buttons; 12px (`h-3 w-3`) inline beside captions/metadata; 16px (`h-4 w-4`) in comfortable rows and dialogs. Larger sizes are reserved for identity marks (plugin/app icons), not actions.
  - Avoid visible text where a familiar icon plus tooltip communicates the control more cleanly.
- Data display:
  - Numeric columns and counters use `tabular-nums` so digits align and layouts stay stable while values tick.
  - Truncation is intentional: single-line cells use `truncate`; multi-line summaries clamp at 1–2 lines (`line-clamp-1/2`). Paths and identifiers truncate with a tooltip carrying the full value; prefer keeping the tail (filename) visible.
  - Timestamps are compact and locale-aware; relative time may be used in activity feeds but absolute time must be recoverable (tooltip or detail).

## Depth

Depth is used sparingly and by role. One question decides each element, and every element gets
one of four planes. Depth is the **material** axis; the `shadow-e1`…`shadow-e4` ladder stays the
**overlay** axis (menus, dialogs, popovers, the drag overlay), so the two never compete.

| Depth | When | Question | Token |
|---|---|---|---|
| **Concave** | The user puts something in it, or it holds a value or a turn: inputs, the composer, segmented and other value tracks, run-value tracks, board columns, pending slots, and the momentary `:active` press. | Does this hold something that is not here yet, or that will move? | `sink`; `sink-soft` for board columns and pending slots |
| **Convex** | The user acts on it now: the pressable, the selected item of a nav set or track, and the one decision. | Is this the thing my finger goes to, or the one that is chosen? | `raise`; `primary` for the one command |
| **Plane** | Cards and panels: a sheet on the canvas. Shadow only, no border, no bevel. | Is this a sheet of content? | `plane` |
| **Flat** | Everything else: numbers, pills, badges, code, record chips, message text, legends, keycap hints, unselected nav rows, the page body. | The default when the other answers are no. | none, or `hairline` |

Rules that follow from it:

1. **Selection normally uses a convex plate.** The rail, sidebar navigation and segmented
   controls share this treatment. The sidebar's recent items tree uses a flat `rounded-md`
   selection with medium-weight text. "Pressed" means the momentary `:active` state.
2. **No recess without a reason to put something in it.** A group of buttons is not a track; a
   record of past tool calls is not a slot.
3. **No convex without a press.** A status pill that looks like a button is an affordance lie.
4. **Navigation lists stay flat until hover or selection.** Secondary links stay ghost, so convex
   stays rare enough to mean something.
5. **Two depths per element at most**, such as a raised thumb in a recessed track. No recess
   inside a recess.
6. **The signal is a colour layer, not a depth.** It rides on a plane or a convex item that needs
   you. It never replaces the focus outline and never looks like one.
7. **No full-foreground edge at rest.** `primary` and `ring` are the foreground in every shipped
   scheme, so a resting `border-primary` or a `ring-*` outside focus is a hard line around a card.
   A selection is the raise plate, a match or a status a tint, a meaning a label (not a side bar),
   and the focus the 2px outline. A drawn edge is the base hairline (`border`, the 10% step) and
   only where no shadow already draws one; a floating surface's edge is `--elevation-floating`'s
   inset hairline. Drag and drop targets and danger keep their colour.
   `src/ui/renderer/__tests__/edge-sweep.test.ts` holds each swept file to it.
8. **The user's bubble is a plate.** Its own fill on `--depth-plane`; `--message-user-border` is the
   plane's edge ink, never the foreground. A keycap is flat: its ground and a faint lip
   (`--kbd-lip`), no side border.
9. **A value track picks a value in place; a tab list swaps a panel.** Value pickers are the
   `Segmented` track (concave, with the raised thumb); navigation tabs stay tabs, and their open
   tab is the raise plate, never an underline. A few tabs in a track of their own (a narrow
   board's stage tabs) are the same `Segmented` track in its tab semantics (`semantics="tabs"`):
   still a tab list with tabs, the open one on the thumb.

**The main session panel is not recessed.** It is flat on `surface-main`, between the plane and the canvas.

**Every shell card draws one edge.** The rail, the list card, each pane and a floating side panel share
`--shell-card-edge`: the plane's 1px ring in `--depth-edge`. The rail, the list card and the side panel
are planes and draw it as the plane's first layer; a pane is flat and draws it alone. The focused pane,
when several are shown, draws the ring at `--shell-card-edge-focus-width` (2px) in the same ink a step
firmer (`--depth-edge-focus`), so it reads on a dark ground too. A pane
shown alone keeps the default edge, and so do the rail and the list card, whatever holds keyboard focus.
Both rings sit outside the box, so a focus change moves nothing; a pane's half gutter holds the 2px ring.
A side panel docked in its pane is part of the pane and draws no edge of its own. Forced colours drop box
shadows, so there the same widths are outlines in `CanvasText`, the focused pane's in `Highlight`.

### Grounds

Every ground is an opaque colour derived per scheme in `src/ui/renderer/theme/resolve-theme.ts`
(`DEPTH_TARGET`, `solveDepth`); none takes an alpha, because the contrast solver measures text against opaque
grounds. The one exception is a selected or hovered sidebar row on dark macOS glass (below). Each one joins the solver's surface set, so every text and graphic role clears it.

| Token | Light | Dark |
|---|---|---|
| `card` (the plane) | the scheme background, the brightest step (lifted above it where the steps need room) | a step above the main panel |
| `canvas` (the window ground) | a step below the main panel | the scheme background (lowered below it where the steps need room) |
| `surface-main` (the session panel) | a step between the plane and the canvas | the same |
| `sink`, `sink-soft` | below the main panel | below the canvas |
| `canvas-sink` (a press held on the canvas) | a step above the canvas | a step below the canvas, or above it where black leaves no step |
| `raise-top` → `raise-bottom` | the convex gradient, from the plane down | the same |
| `selection-plate` | the selection plate's fill: `accent` where that is a step from the plane and the surface, else the nearest such step | the same |
| `primary-top` → `primary` | the command button's gradient | the same |

Each scheme is as deep as it allows. The target is the full depth: in light the canvas 0.055 and
the sink 0.075 below the plane, in dark the plane 0.04 above the canvas and the convex top 0.05
above the plane (OKLCH lightness). Each scheme takes the deepest fraction of that target which
keeps three things, all tested in `schemes.test.ts`:

- danger and approval exactly as the scheme's ground ladder solves them without the depth grounds,
  opaque and on glass; they are pinned per scheme, and the depth is what backs off for them;
- every contrast floor: every ground joins the solver's surface set, so the other text and graphic
  roles re-solve their lightness to clear it, and a role that cannot throws;
- neighbouring grounds at least 1.06:1 apart (`card`/`surface-main`, `surface-main`/`canvas`,
  `card`/`canvas`, `sink`/`surface-main`, `sink-soft`/`surface-main`): the main panel sits on the canvas and the
  planes sit beside and on the panel. The panel starts halfway between the plane and the canvas; where that leaves a
  pair closer than a step, the free side moves: a dark shell steps the panel and then the canvas down, a light one
  steps the panel and then the plane up. Neither direction can re-solve danger or approval, which only a lighter dark
  ground or a darker light ground would. A recess that starts too close to the main panel steps deeper, so where a
  scheme has little room `sink-soft` can land on `sink`. The recesses are guaranteed a step from the main panel only,
  not from the canvas: a dark scheme whose canvas sits near black has no step left under it (github-dark's canvas is
  1.059:1 from black), and nothing draws a recess on the canvas. An input placed on the canvas takes a ground that is
  guaranteed against it (the main panel or the plane), never the sink. A button held on the canvas (the title band,
  marked `data-press-ground="canvas"`) takes `canvas-sink`, solved last: a step below the canvas where that keeps
  danger and approval and black leaves room, otherwise a step above it. Every light scheme and github-dark step up,
  the other dark schemes down; it is at least 1.06:1 from the canvas in every scheme.

The plane, canvas and recesses are solved first; the convex top then rises as far as the rest
allows (possibly not at all), and the gradient keeps its full span below its top. No floor is ever
loosened to make room for depth.

The selection plate does not take that gradient. In a light scheme the convex top is the plane
itself, so a plate drawn with it disappears into the card, and on the glass rail it reads as a white blob. The
plate uses the `selection-plate` fill. Recent items omit the raise shadow. That fill is `accent` (the hover ground) when it
is at least 1.06:1 from both the plane and `surface`, the glass rail's opaque fallback. Otherwise it is the nearest
step from `accent` that is, toward the foreground first. Like the depth grounds, it backs off for colours already
solved. It is checked against the foreground, muted, status and control-line roles, and is not added to the surface
set, which would re-solve danger and approval. A scheme with no such step throws.

On dark macOS glass the plate and the hover ground are see-through. Over a bright window the vibrancy turns the
rail mid grey, and the opaque plate reads as a near-black block. There a selected row paints the `selection-plate`
colour at the least strength that keeps text at 4.5:1 and graphics at 3:1, over a bright material (grey 233) and over
the dim one the glass statuses are solved on (`glassRowStrength`; a scheme with no such strength throws). A hovered
row takes half of it, which keeps those floors over the dim material only.

Windows keeps the opaque grounds and shares only the row corners: Mica is dark in a dark window, where the opaque
plate stands out more. The grounds also stay opaque in light schemes, and in an overlaying sidebar or under reduced
transparency, where the sidebar itself is opaque.

### Shadows: eleven kinds, one ink

Every depth shadow draws with one ink (`--shadow-ink`), the bevel highlight (`--depth-lip`) and,
for "needs you", the signal. The shells differ only in the `--depth-a-*` alphas and in which colour
the 1px edges take (`--depth-edge-ink`: the ink in light, the lip in dark). The recipes live in the
`depth-recipes` block of `src/styles.css`.

| Token | What it is |
|---|---|
| `--depth-plane` | contact plus ambient drop and a 1px edge: the ink in light, at least as strong as the card hairline it replaced; a light edge in dark |
| `--depth-raise` | lip, 1px edge, tight drop, soft drop |
| `--depth-sink` | inner top blur plus a 1px inner hairline; also the `:active` press |
| `--depth-sink-soft` | the shallower well for board columns and pending slots |
| `--depth-primary` | the command button: lip plus a deeper drop |
| `--depth-hairline` | the flat edge of a record, a chip or a done card, in the depth ink at `--depth-a-hairline` |
| `--shell-card-edge` | every shell card's edge: the plane's 1px ring in `--depth-edge`; `--shell-card-edge-focus` is the focused pane's 2px ring in `--depth-edge-focus` |
| `--signal-halo` | a soft glow in the signal graphic colour (`signal-fill`), glow only: drawn with the plane, which keeps the one drop; no ring edge |
| `--signal-halo-gap` | the same glow for the main panel, blurred over its half gutter so it has faded out where the column clips |
| `--signal-dot-ring` | a 3px wash of `signal-fill` around a signal dot |
| `--mark-queued` | a 1px outline for a queued run mark |
| `--mark-scheduled` | a 1.2px outline for a scheduled run mark |

The five depth tokens (`plane`, `raise`, `sink`, `sink-soft`, `primary`) share one layer layout:
three outer layers, then two inset layers, with unused slots transparent. `box-shadow` interpolates
layer by layer only when each pair matches, so a press (raise to sink) or a selection can animate
instead of cutting. `schemes.test.ts` asserts the shared layout.

### Focus composes with depth

Depth is applied only through the Tailwind shadow utilities (`shadow-(--depth-*)` or
`shadow-depth-*`) or a cva variant that uses them, never through a raw CSS `box-shadow` on a
focusable element. A raw `box-shadow: var(--depth-*)` would silently replace any ring.

The focus indicator of a depth primitive (the fields, the select trigger, buttons, toggles,
slider thumbs, segmented options) is the outline, not a ring:
`focus-visible:outline-2 outline-offset-2 outline-ring`, a 2px foreground line drawn at once.
The outline never sits in a `transition-property`, so it cannot fade in or ride a press, and it
leaves the box-shadow to the depth alone. A raw element keeps the global 2px focus outline.
The composer well, focused most of the time, shows a quiet 1px `ui-line` in its own transparent border slot instead, also
drawn at once (an outline only in forced colours).

### Depth roles

`scripts/check-depth-roles.mjs` (run by `bun run build`) allows each depth, ground and signal token
only in the files that own one of its roles below, in every spelling: the shadow utilities, the
colour utilities (`bg-`, `text-`, `border-`, `ring-`, `fill-`, `stroke-`, `from-`/`via-`/`to-` …) and
`var(--x)` in code, stylesheets, CSS modules and HTML. `plane` and `hairline` are free. The depth
ink (`--shadow-ink`, `--depth-lip`, `--depth-edge-ink`, `--depth-a-*`) is read only by the recipes
in `src/styles.css`. It refuses a depth or signal token inside a raw `box-shadow` in any form,
including `[box-shadow:…]` classes, quoted `boxShadow` keys and `setProperty("box-shadow", …)`, and
any depth or signal name built at run time. In `button.tsx`, `sink` may appear only under a variant
chain that contains `active:`. A mapped file must exist, and a scan that reads no file fails.
Adding a file to the gate needs its role row here in the same change.

<!-- depth-roles:start -->
| Role | Depth | Tokens | Where |
|---|---|---|---|
| `input` | concave | `sink` | text inputs, textareas, native selects, the select trigger, the live run's steer field |
| `composer` | concave | `sink` | the chat composer well |
| `value-track` | concave | `sink` | segmented (also in tab semantics), toggle, slider and progress tracks |
| `run-track` | concave | `sink` | run-value tracks: the project home's per-routine strip of its latest runs, up to 24 with at most 4 of today's queue (`project-home/run-track.tsx`); each state has its own silhouette (done bar, needs-you signal diamond, failed broken bar, skipped short bar, running half-filled outline whose fill alone carries the working pulse, queued outline), never colour alone. The project home's next-24-hours strip (`project-home/HomeNextDayCard.tsx`) is the same well from now to +24 hours, one mark per half hour that holds anything: a schedule item's fire the bar, a work item's due time the short bar, anything that needs the user the signal diamond; each mark is a labelled image and the list under it is the keyboard's way to each item |
| `board-column` | concave | `sink-soft` | work board columns, which are drop zones |
| `pending-slot` | concave | `sink-soft` | queued approvals waiting their turn |
| `pressed` | concave | `sink` | the momentary `:active` press of a button |
| `pressable` | convex | `raise`, `primary` | buttons, toggle thumbs and slider thumbs; `primary` for the one command |
| `selected` | convex | `raise` | The selected rail item, sidebar navigation row and schedule view use `SelectionPlate`. Segmented thumbs include the priority picker and a narrow board's stage tabs. |
| Recent items selection | flat | `selection-plate` fill | The project tree keeps its sliding plate. A second selected row uses the same fill directly. |
| `hover-lift` | convex | `raise` | a board card under the pointer: the raise recipe stacked on its plane (and its halo), one step more lift; a done card stays flat |
| `decision` | convex | `signal-halo` | the one item that needs you, on its plane: one shared string, `DECISION_PLATE` in `chat-surface.ts`. The page of a paired device has no Tailwind and draws the same halo itself on a card that waits (`src/api/tailnet-web-work-reviews.ts`) |
| `needs-you` | colour | `signal` | the signal dot, dot ring, badge, pill and text of an item that needs you. A routine the user can settle needs you, both as the project home's routine pill and as the 확인 필요 stack's kind chip: a fire stopped on an approval or an allow rule (`routine-tool-calls-blocked`, `routine-approval-needed`: a denied routine shows a needs-attention state), missing plugins, or an invalid plugin id. The same classification (`routineRunDisplay`) draws a settled fire stopped on an approval or an allow rule as needing you on the run track, the board's schedule cards, the schedule's calendar chips and run icons, and the chat's schedule chip, counted apart from the runs that broke; the record keeps it as failed. The project home's 자리 비운 사이 card counts those fires (and work runs waiting on a plan decision) as its needs-you pill, and its 앞으로 24시간 card draws an item that cannot go ahead without the user as the signal diamond and pill. Only a run that broke is destructive |
| `main-panel` | flat | `surface-main` | the main session panel, edged by the shell cards' edge |
| `window-ground` | flat | `canvas` | the window ground behind the planes: the body, the title band and the main column |
| `card` | plane | `plane` | cards and panels |
<!-- depth-roles:end -->

### Signal: "needs you"

- **Magenta, for "needs you" only.** The source is `#A3159E` (`SIGNAL_SOURCE`). It marks an item
  waiting on the user, and nothing else in any scheme takes the palette's magenta: the third chart
  mark, the view action and session files take a cyan turned from the scheme's blue.
- **Never colour alone.** Every signal carries a non-colour cue: the halo's shape, the dot ring, a
  filled badge with text, or a pill with text and a dot.
- **Never a ring.** The halo is a glow with no edge, so it cannot be mistaken for the focus outline.
- **Never themed.** The hue is fixed. Only the lightness is solved per scheme (the chroma follows
  the sRGB gamut at that lightness), for 4.5:1 on every ground and to stay apart from danger,
  approval, running and success in normal and red-green deficient vision (OKLab 0.12, and 0.06
  under protan and deutan simulation). A scheme cannot supply a `signal` role, and the signal is not
  projected to plugins: "needs you" is the host's.
- **Danger, approval and focus are not touched by depth or signal.** `destructive` and `warning`
  are pinned per scheme in a test, and the focus ring stays the 2px foreground outline.

| Token | Use |
|---|---|
| `signal` | the dot, the halo base and signal text |
| `signal-fill` / `signal-foreground` | a filled badge and its ink |
| `signal-wash` | a tinted pill, with `foreground` text |
| `--glass-signal` | signal text on the glass sidebar, solved for 4.5:1 on the glass material |
| `--glass-signal-fill` / `--glass-signal-foreground` | the signal graphic on glass (the dot, halo, dot ring and badge fill, 3:1) and the badge's ink |

**Glass never lowers text contrast; it swaps only the signal graphic.** Inside `.ave-glass-tint`,
`signal` (text) takes `--glass-signal`, solved for 4.5:1 on the glass material like every glass
status colour. `signal-fill` (the dot, halo, dot ring and badge fill) takes `--glass-signal-fill`,
solved for the 3:1 a graphic needs, so the magenta stays saturated over the bright material and
stays as far from the glass status colours as the opaque signal does from the opaque ones; the
halo and dot ring are declared again in the glass block because a custom property resolves where
it is declared. Text on the fill uses `signal-foreground` (4.5:1 against the fill). The glass
text colour has to clear the material at 4.5:1, so on dark glass it is near-white beside the
near-white glass statuses: there the words and the graphic, not the hue, carry "needs you".

### Meaning colours: danger, caution, success, information

One rule for the four, and the same shape the signal already has. A meaning is shown by a **mark** and a **tint**; its
**words are ink**.

| Part | Token | What it paints | Floor |
|---|---|---|---|
| mark | `destructive-fill`, `warning-fill`, `success-fill`, `info-fill` | the icon, the dot, the 1px line or edge bar | 3:1 on every ground and on its own tint |
| tint | `destructive-wash`, `warning-wash`, `success-wash`, `info-wash` | the ground of a chip, a note or a row that carries the meaning | ink 7:1 and muted text 4.5:1 on it |
| words | `foreground`, `muted-foreground` | every word, on the tint or beside the mark | as all text |

- **Why.** A colour that must be read as text is darkened until it is (or comes from the palette already dark), and a
  darkened yellow is brown; a tint made of that brown is beige. Colours solved to one contrast floor also end at one
  luminance, where red and green are one colour to a red-green colour-blind eye.
- **Derivation, not values** (`statusMarks` in `resolve-theme.ts`): only the hue comes from the scheme's palette.
  Lightness and chroma are solved: the mark starts light and vivid and darkens only to 3:1; caution is held to amber
  (OKLCH hue 80 to 92) whatever the palette's yellow leans to; each mark after the first moves further from the ground
  until it is 0.08 (OKLab, the least of normal, protanope and deuteranope) from the marks placed before it and from the
  signal, where its lightness allows. The tint takes a ground's lightness and enough chroma to read as its hue.
- **Never by colour alone.** A mark is an icon or a dot beside a word, or an edge around words; the word is always there.
- **Few colours.** Where no meaning is carried there is no colour: a developer control, a neutral count, the asking and
  the reviewing permission mode are ink. The mode that allows everything carries the caution mark.
- **The text-capable colours** (`destructive`, `warning`, `success`, `info`) remain for the filled destructive button and
  its ink, and for plugins. No word, line, glyph or loose tint of the app is drawn in them; the gate below holds that.
- **Glass:** on the window material a mark takes its own value, derived the same way with the worst glass ground among
  its grounds, so it is the hue it is elsewhere. Tints are opaque and are drawn on an opaque card.
- **Plugins** keep the projected status colours; the mark and tint are not part of the plugin contract.
- **Words without a tint or line of their own** take `ave-mark-destructive|warning|success|info`: ink, with the mark
  before them, which is the element's own leading icon where it has one and a dot where it has none. An inner divider
  of a box carries no meaning and is the neutral line.
- **Gate:** `scripts/check-control-tokens.mjs` fails `bun run build` on a word written in a meaning colour, on a meaning
  colour at a strength, on a line in the text-capable colour, and on a solid ground without its ink in the same class
  list.

## Workbench model

Benchmarked against the VS Code workbench (`code.visualstudio.com/api/references/theme-color`,
`/docs/getstarted/userinterface`, `/api/ux-guidelines/*`). VS Code is the closest shipping
product to what Ave is: a dense, long-running operator surface where several pieces of work
are open at once and the chrome has to stay out of the way. What follows is what we take from
it and — just as important — what we do not.

### Parts own their tokens, and the part boundary is the design boundary

VS Code splits the window into named parts — Title Bar, Activity Bar, Side Bar, Editor Group,
Panel, Status Bar — and gives each its own token family (`titleBar.*`, `sideBar.*`,
`editorGroup.*`, `editorGroupHeader.*`, `breadcrumb.*`). A control's appearance is decided by
which part it is in, not by what it does. Ours are: **window band**, **sidebar**, **chat
group**, **work panel**, **status strip**.

The rule that follows is the one worth internalising: *an action belongs to the part that owns
the thing it acts on.* Pin, export, and import act on a conversation, so they belong to the
chat group, not to the window band. A control placed in the wrong part is a token violation
before it is a layout one.

### The work container is a framed group

VS Code's editor group is a **bordered container**, not an open canvas: `editorGroup.border`
separates groups, `editorGroupHeader.tabsBorder` is the hairline under the header, and
`editorGroup.focusedEmptyBorder` puts *focus on the frame itself*. That last token is the
tell — in a multi-group workbench, "which one am I typing into" has to be answerable at a
glance, and the frame is what answers it.

For Ave this means the chat area is an outlined group with its own header, and the focused
group is distinguishable by its border. This is a deliberate, narrow exception to
"Avoid box-in-box layouts": the chat group qualifies as *a distinct repeated item* under
principle 2, and it earns the frame precisely because it repeats. The frame is the edge; inside
it the header and the body share one flat ground with no hairline between them (see Header band).

### Group header carries title on the leading edge, actions on the trailing edge

The header is the group's own strip: what this group holds, then what you can do to it. Actions
scoped to the whole container live here, and the same actions appear in the container's context
menu. The trailing edge ends with the group's own controls — its sidebar toggle, its split, its
close — so the frame is self-sufficient: everything you can do to a group is reachable from the
group. VS Code's sidebar guidance is explicit that a toolbar should stay small — *"be careful to
not add too many actions to reduce clutter and confusion"* — so the header takes the few actions
that act on the conversation and nothing else.

### The path names what is open, on a leading edge

Breadcrumbs in VS Code sit at the **top of the editor content, on the leading edge** — under the
chrome, above the text — because the path describes what is open, not where the window is. Their
tokens (`breadcrumb.foreground`, `breadcrumb.activeSelectionForeground`) are content tokens, not
title-bar tokens. What we take is the association and the edge; what we do not take is the
storey. Ours runs on the **leading edge of the window band**, using the pane's navigation-derived
baseline subject to window-control clearance, because the band spans every pane and the path has to
name one location while several panes are open. A path floated to the *trailing* edge would
read as window furniture and lose the association — that is the placement the rule forbids, and
it is not this one.

The band start and the rendered pane-header content start are separate measurements. The band uses
the navigation card's trailing edge plus `CONTENT_TITLE_INSET` (12px): the pane cell's 4px half-gutter
and the header's 8px inline padding. The pane card's 1px border puts its rendered content (the glyph,
then the title) 1px further in. With the list expanded at its default width in a 1243px window, the
band starts at 302px and the rendered header content starts at 303px on every platform.

With the sidebar collapsed or overlaid, the navigation-derived baseline before applying the
platform floor is 66px. The rendered header content starts at 67px. Window controls set the band start separately:

| Platform | Band start | Rendered header content start |
| --- | --- | --- |
| macOS | 80px | 67px |
| Linux | 136px | 67px |
| Windows | 66px | 67px |

The macOS traffic lights end at 76px; the 80px band floor leaves their 4px gap. Its accepted offset
from the rendered header content is therefore **80 − 67 = 13px**. Linux reserves 136px for its leading
window buttons. Windows places its controls at the trailing edge and uses the 66px reference line.
Hidden navigation retains the platform's band floor: 80px, 136px and 12px respectively.
The visible sidebar-to-pane gap remains 4px in both expanded and collapsed layouts.

What it names is the **focused pane's location**, since that is where the window is (see
`docs/design/tiled-chat-groups.md`). Moving focus between panes therefore moves the path, with
nothing navigated.

History navigation is the same subject seen from the other side: back and forward act on the
window's location, which is to say on the focused pane's content, so they stay in the chrome.

### Splitting is a first-class layout, not a window trick

Editor groups split vertically and horizontally, hold independent content, are rearranged by
drag, and are closed as a unit. Crucially each group is *complete on its own* — its own header,
its own actions, its own focus. A split that shares one header across panes is a split view, not
a group.

Ave chat groups follow this: multiple chat groups tile in the main area, and each carries its
own header and its own sidebar. A group is the unit of both layout and state.

Two constraints we impose on ourselves that VS Code does not:

- **Flat list along one axis, not a split tree.** A tree buys arbitrary nesting, and nothing
  else in the app can address a nested position — not a keyboard command, not a restore, not a
  test. A flat list is the model the rest of the app can actually name a group in.
- **A group may only exist if a conversation source backs it.** Every source is a distinct
  conversation loop in the main process. When none is free, the split control is *absent*, not
  disabled. An empty tile that looks live is worse than no tile, and a chat box that cannot
  answer is not a layout feature.

### One frame for every pane, whatever it holds

The frame is the layout's origin, and there is one of it. A pane may hold a conversation,
a built-in view, Settings, or a plugin surface; the chrome around it does not change with
the content. The frame also owns the floating lane at the top-right of its body, so a card
floats over whatever the pane it is drawn in holds.
`src/ui/renderer/components/PaneFrame.tsx` is the only place that chrome is
drawn, and `src/ui/renderer/components/__tests__/PaneFrame.test.tsx` holds it there. A second frame
for a second kind of content is the defect this rule exists to name: two frames drift, and
the user learns two sets of controls for one idea.

What the frame owns, in order from the outside in:

- **Outline.** A 1px hairline on all four sides, `border-border` at rest. Focus is expressed
  on this border and nowhere else (see "The work container is a framed group"). Each cell
  pads by the tight chrome gap on every side, so two adjacent halves make the gutter between
  tiles; the frame's floors are measured on its content, and a split subtracts the cell
  inset (`PANE_CELL_INSET`) before comparing.
  Without persistent banners, the first row shares `--shell-card-top` with the sidebar cards; `--shell-canvas-top`
  derives the content origin before the cell's half-gutter. Empty banner lanes reserve
  no height, including when they contain only text placeholders. Visible persistent
  banners still reserve space above the panes.
  When navigation sits beside the canvas, its visible gap is `--chrome-gap-tight` (4px),
  measured from the list card's edge or the collapsed rail's edge. Split panes keep their 8px inner gutter.
  The sidebar resize handle stays 8px wide inside the list card's trailing edge,
  clear of pane content and header controls. Hidden navigation keeps the window inset.
- **Header band.** One row, `--chrome-band-height` tall, the same height as every other
  chrome band. It sits on the main panel's own ground with no line under it: the header and
  the body are one flat panel, and a drawn seam would read as a light line in a dark shell,
  where every edge colour is lighter than the panel. Its 1px bottom border stays, transparent,
  so the band keeps its box. A terminal's own header bar follows the same rule: it shares the
  terminal's ground, so a line under it would only divide one field. The leading edge starts with the same glyph the sidebar row uses
  for this content, then the title; a longer description lives on the title's hover and is
  never a second line. Then the content's own actions — what the caller passes, followed by
  what the body publishes through `usePaneActions` — drawn in the same row with the same
  control recipe. Then the split control. The trailing edge ends with the tile's own
  cluster: whatever this KIND of pane owns as a tile (a conversation's work-panel toggle,
  through `trailing`), maximize, close. Close is absent on the last tile, and a routed pane
  labels it with the view's own name because closing it returns the pane to its
  conversation rather than removing it.
- **Body.** Inset `none` for content that lays out its own edges — a conversation draws its
  transcript and composer to the hairline — or `page` for a built-in view that keeps the
  `PageShell` padding it had. The inset is a prop of the frame, not a wrapper the content
  adds, so a view moved into a pane inherits the margin instead of restating it.
- **Aside slot.** The work panel is the frame's guest: it stands as tall as the tile, beside
  the header rather than under it, and the conversation portals into the slot the frame
  publishes (`usePanePanelSlot`). The docked-or-floating verdict is measured against the
  frame, never against the content the panel itself resizes.

Split floors belong to the frame: `PANE_MIN_WIDTH` is 448px and `PANE_MIN_HEIGHT`
is 280px. A split that would put either half under a floor is not offered. A
single tile still fits a narrower window; when the canvas folds, split, close,
maximize, and new-pane controls are unavailable while its conversations stay alive.

What differs between kinds is exactly three props — the leading glyph and title, the action
list, and the body inset — and nothing else. Everything a tile can have done to it (split,
close, maximize, receive a dropped conversation) is common to every kind because it acts on
the tile, not on what the tile shows. Settings is a pane like any other and takes the same
frame; its former page heading is the frame's header now. A plugin surface takes the frame
too, and the plugin draws only inside the body — the chrome is the host's, per "Plugin
surfaces".

### One frame for what must be settled before the next input

Some surfaces stop the conversation until the user answers: a tool approval, a question the
model put to the user, a deferred approval it is still waiting on. These share one frame and
one placement, because they share one meaning — *nothing further can happen in this
conversation until you decide*. The test for membership is that a turn is parked on the
answer. A surface that does not park a turn is not in this frame, however important it
looks.

The frame is the **card at the foot of the pane whose conversation asked**: flush with the
bottom edge, at the column's full width, in front of that pane's own content. When the pane
draws its conversation, that is the card over the composer; the composer goes `inert` while
the card is up, and the card takes the focus the composer would have had. When the pane is
routed to Settings, the work board or a plugin view, the same card is drawn in the same place
— the pane frame's `settle` slot — over the view, because the conversation behind the view is
still the one waiting. No backdrop, no dimming, no window-wide modal — the tile next door
keeps its caret and its running turn. The boundary the card may affect is the element marked
`data-approval-scope`, which is the PANE FRAME's column, and the invariant is that such a
scope contains at most ONE composer, the one this card is allowed to cover — a routed pane's
scope holds none, and the card covers nothing. `ApprovalDock`
(`src/ui/renderer/components/permissions/ApprovalDock.tsx`) and `QuestionOverlay`
(`src/ui/renderer/components/QuestionOverlay.tsx`) are the two cards; one drawing each, in
one slot, whether the pane shows its conversation or a view. The reviewer's suggestion is a
band inside the approval card rather than a toast of its own, and a deferred approval is put
to the user as a question through the same card, in the tile that deferred the call, rather
than as a chip of its own. `ApprovalDock.test.tsx` holds the scope contract.

A card belongs to the conversation that asked, and it is drawn ONLY by the surface that
holds that conversation: the pane holding it, or a side chat's own panel. It is never moved
to another pane, and the window draws none of them. When that surface is not on screen — a
pane the tree hides behind a maximized neighbour, a side chat whose panel is closed or whose
tab is not in front, a conversation no pane holds — the card stays parked in it, and the way
to it is marked with the **pending-answer dot**: the signal (`signal-fill` with its dot ring), one size, one
label ("답변 대기 중"). The sidebar row of the interrupted conversation (a side chat's row and
its parent's both) carries it whenever a turn is parked, whether or not the card is on screen:
the row says "interrupted here". The maximize control of the pane covering a hidden one, the
work-panel toggle and the side-chat tab carry it only while the card is behind them. One
selector (`pendingAnswers` in `chat-group-session-registry.ts`) decides every dot, so the
sidebar and a pane header cannot disagree about who is waiting.

The one request with no conversation to belong to — a host or plugin ask that names no
session — is not in this frame: no turn is parked on it and no composer waits. It is an
answer-shaped card in the focused pane's floating right lane (`ApprovalLaneCard`), attributed
to the plugin or the host, following focus the way an unowned overlay card does, and the
Plugins row in the sidebar carries the dot while it waits. An unowned question is adopted by
the focused tile at arrival, because its answer needs a conversation to land in. The full
routing is in `docs/design/tiled-chat-groups.md`, "Cards belong to the conversation that
asked".

What is deliberately NOT in this frame, and where it goes instead:

- **A result or a proposal the user may leave for later** — a routine that fired, a plugin
  prompt staged for confirmation, a plugin's onboarding highlight — parks no turn. It is a
  card in the floating right lane of the focused pane (`FloatingRightLane`, rendered by the
  pane frame, one width for every occupant): it follows focus and floats over whatever that pane
  shows, but an onboarding proposal waits while Settings or an open decision is visible and then
  comes back as it was. A card raised by a conversation stays
  with the pane holding that conversation; while that pane is not drawn the card waits with
  it and the conversation's sidebar row carries the pending-answer dot. Its actions are
  answer-shaped (accept, later, never) and the host stores the answer; it never inerts a
  composer.
- **Status the app is reporting about itself** — an extension install running, failed, held for
  review, refused for want of isolation or skipped, an app update, extension updates — lives in
  the window band's toolbar, never in a card and never behind the "…" menu:
  - `ToolbarStatusIndicator` is the one place for it. A click first opens an explanation: one
    plain sentence, the state's own action ("Try again", "Open review"), and "Details" for the
    long form. Raw program output (an error text, a command to run) appears only under Details.
    It never acts on the click that opens it.
  - Several states share the one indicator: the most serious is in front, all of them are in its
    list, and its accessible name says how many more there are.
  - It has room for its label, and "+2" when two more wait, with 768px or more of toolbar width.
    Below that it is an icon without a number, which would read as a second notice count.
  - Only the first row's action is solid. Letting a state go ("Dismiss this notice", "Skip") is a
    quiet worded button in its row; Escape and an outside click only close the popover, so nothing
    in it looks like a close button.
  - At the 360px minimum width the band still holds the indicator, "…", the notices button and
    whole window buttons after one zoom step: under 320 CSS px `CustomTitleBar` narrows its window
    buttons to 32px, and a cramped band drops its alignment with the rail.
  - When the last state ends while the indicator or its popover has keyboard focus, focus goes to
    the notices button.
- **The "…" menu** exists only in the narrow band and holds only commands (zoom, direct send, dev
  tools). It carries no number and is absent when there is no command to offer.
- **An announcement from the marketplace** is external content: a dismissible banner in the
  top banner stack whose only action is navigation to a settings section. It moves the user;
  it changes nothing on their behalf. While shown, it also enters the notices history
  with the same action.
- **A window notice** enters the notices history. The notices button also contains the existing work
  approval list, grouped by project, whose rows only navigate to their cards. Neither a
  notice nor a pending work item needs a separate title-bar surface.

The rule that sorts a new surface: if the turn cannot continue without the answer, it is the
card over the composer; if the user can act on it later, it is the lane or a pill; a persistent
condition is a banner, and a transient window report goes to the notices button. A surface placed in the
wrong tier is a frame violation the same way a control in the wrong part is a token violation.

### Agent status slot

Every surface that names a conversation or an agent shows its state the same way
(`AgentStatusGlyph`, beside `PendingAnswerDot`; after Dure's activity glyph and VS Code's
chat sessions list). One square of a fixed size holds the identity mark, so a change of
state never moves the row.

| State | In the square | Corner badge |
|---|---|---|
| idle / done | the mark | none |
| working | the loader in place of the mark | — |
| waiting (for an answer or an approval) | the mark | the signal (the pending-answer dot: `signal-fill` with its dot ring) |
| blocked (denied, cannot go on) | the mark | `--destructive` |
| error | the mark | `--destructive` |
| exited / stopped | the mark | `--muted-foreground` |

Working and a badge are separate inputs: a conversation can be running while one of its
side chats waits on a card, and the square then shows the loader with the signal badge.
The signal means "needs you" and nothing else (see Signal); a running agent is never the
signal, and `--warning` stays the approval colour of a risk, never a waiting state. Blocked and
error stay `--destructive`. Every badge carries an aria-label, and a signal badge also carries
`data-signal` naming its need. A badge never takes the pointer: it overhangs the square,
and a row's hover control (the sidebar's pin) sits under that corner. Where the square takes
the pointer (a tab, a sub-agent or run row, a group row, a tile header) it is the tooltip for
what it shows. In a sidebar row the whole slot is pointer-transparent too, so the pin under it
gets the click, and the row's hover preview carries the state instead ("running", "awaiting
your answer"). Where the surface's own accessible name already says the state (a sidebar row's
button, which also names a non-main family; a sub-agent's or a run's status text), the slot is
hidden from assistive tech so it is not read twice. The loader is the shared `Loader` (see
Motion) at the slot's 14/16px step; it stops spinning under reduced motion and the label carries the state. A conversation stays
working while any of its chats is — the main turn or its side chat — and one selector
(`workingSessionIds` in `chat-group-session-registry.ts`) decides it for the sidebar rows
and the tile headers, the way `pendingAnswers` decides the dot; the side-chat tab reads the
same flag the side chat publishes to that selector. Unread stays on the row's title (dot and weight); it
is read state, not agent state.

Where it is drawn: the sidebar conversation row (main and family rows), a chat tile's
header, the sidebar's group rows (the Plugins row's dot), a side-chat tab, a sub-agent row
in the work panel, and a run row in the work board's live panel. Text labels next to the
square (a sub-agent's "Waiting", a run's phase chip) stay, in the same tone as the badge.

Not drawn as the slot: action buttons that lead to a hidden card (maximize, work-panel
toggle) carry the bare pending-answer dot; a terminal that asked for the user carries the
signal dot on its tab (`TerminalAttentionDot`), the signal notice on its sidebar row and the
gutter glow (`--signal-halo-gap`) with a worded pill on its pane; the app's own status is a
toolbar status indicator; an agent controlling a browser tab (the tab's `Bot` mark and the control
badge) is activity, drawn in the neutral working tone, never warning; spinners inside the transcript (tool groups, reasoning) are content, not
session status. No conversation-level producer exists yet for blocked or a
failed/exited conversation (a turn's error lives in the tile's transcript); those states
are drawn only where a producer exists today (sub-agent and work-board runs).

### Rows carry inline actions on hover and the same actions in a context menu

VS Code's list rows reveal inline actions on hover, and the row's context menu offers the same
set plus the rest. Two rules from the UX guidelines carry over verbatim: *group similar actions
together*, and *place large groups of actions into a submenu*. The inline affordance is the
frequent one; the menu is the complete one. They must not disagree about what is possible.

Hover treatment for an inline action is its own token family in VS Code
(`toolbar.hoverBackground` / `toolbar.activeBackground`), separate from the row's own
`list.hoverBackground` — a row highlight and a button highlight are different signals and must
not be drawn with the same value.

### What we do NOT take

- **The Activity Bar.** It exists because VS Code hosts many unrelated view containers. Our
  sidebar has one job; a second vertical rail would be chrome without content.
- **Tabs on the group.** VS Code tabs solve "many files, one group". Our chat groups are the
  tabs; adding a tab strip inside a group would nest the same idea twice.
- **The Status Bar as a dense readout.** VS Code packs it with per-language state we do not
  have. Our bottom strip stays minimal.
- **`workbench.*` naming.** Token names stay semantic (`bg-card`, `border-border`); VS Code's
  part-prefixed names are for a theming API we do not expose.

## Components
- Existing components to reuse: shadcn primitives in `src/components/ui/*`, theme provider, semantic token utilities, lucide icons, existing tooltip/popover/dialog primitives.
- Canonical app surfaces:
  - Sidebar: route ownership, conversation/project lists, and plugin entry points. Owns
    history navigation (back/forward) in its leading cluster strip; owns per-row inline
    actions and per-row context menus.
  - Chat group: the framed work container (see Workbench model). Owns its header — title on
    the leading edge, conversation-scoped actions and its work-panel toggle on the trailing
    edge — and owns its own work panel. Groups tile; each is complete on its own.
  - Main canvas: the tiled panes. A pane holds a conversation and draws whatever location it
    is on over it — its own conversation, a feature panel, Settings, or a plugin view — inside
    the same frame either way. The window's location is the FOCUSED pane's, and the window
    band carries it as the path on its leading edge.
  - Pre-input decision frame: the card at the foot of the pane whose turn is parked —
    approvals and questions, over the composer or over the view the pane is routed to —
    drawn only by the surface holding that conversation (see Workbench model, "One frame
    for what must be settled before the next input").
  - Pending-answer dot (`PendingAnswerDot`): the one mark for "a card is waiting for your
    answer" — the signal fill with its dot ring (never a ring edge), one aria-label and
    `data-signal` — on the
    sidebar row of every interrupted conversation, and on the maximize control, the
    work-panel toggle, the side-chat tab and the Plugins row while the card is behind them.
    One selector feeds every instance.
  - Agent status slot (`AgentStatusGlyph`): the identity mark of a conversation or agent,
    the loader in its place while working, and a corner badge only for states that need a
    person (see Workbench model, "Agent status slot").
  - Command picker: search and 1st/2nd-depth command navigation.
  - Settings and plugin pages: dense product configuration surfaces using the same `PageShell` chrome.
  - SettingsSection: unframed settings/page bands for section grouping; do not wrap these bands in Card chrome.
  - In-flow connection card: a setup whose every value the host decides for itself is drawn
    as one collapsed card in the settings body, in the section it belongs to — a state label,
    the facts the probe reported, one primary button that connects, and a quiet reveal of the
    detailed form beside it. No stepper and no step counter: a flow with one answerable
    question is one card, not a sequence. That one button also carries the check: pressing it
    re-probes the environment, shows a spinner and its in-progress label for as long as the
    call is in flight, and either goes on to connect or leaves the sentence saying why it
    could not — there is no separate re-check control, because nothing should ask a reader to
    verify a state they cannot change from here. When the environment is not connectable the
    card is replaced by that sentence and the same button, never a dead end.
    Setup is settings content and never opens a dialog, popover or sheet — a
    window-modal step would freeze the rest of the page for a decision about one section. A
    finished setup collapses to a status card of one fact per line, with re-run and
    reveal-the-full-form actions; the detailed form stays reachable only through that reveal.
- Variants and states:
  - Hover: subtle semantic surface tint, never layout shift. A ROW highlight and an inline
    BUTTON highlight inside that row are different signals and must not share one value.
  - Group focus: a framed container expresses focus on its own border, not only on the
    control inside it — with several groups open, the frame is what answers "which one
    am I typing into".
  - Active/selected: primary or route-specific accent with accessible foreground.
  - Focus: shared ring token, always visible for keyboard users.
  - Empty/loading/error/success: literal operational state, not decorative copy.
- Controls (one ladder for buttons and fields):
  - Heights are three rem steps, so they follow the font-size setting. At the default size:

    | Size | Height | Label | Use |
    |---|---|---|---|
    | `default` | 28px (`h-8`) | `text-body-sm` | the labelled command of a page, a dialog or a card; every field (`Input`, `NativeSelect`, the select trigger) is this tall |
    | `sm` | 24.5px (`h-7`) | `text-micro` | a control inside a dense row, a toolbar or a tool card |
    | `lg` | 31.5px (`h-9`) | `text-body-sm` | the decision row of a card that parks a turn |
    | `icon`, `icon-sm` | 28px, 24.5px square | — | an icon button beside `default` or `sm` controls |

  - A button that shares its row with a field is `default`, as tall as the field. A select in a dense row has its own
    `sm`; there is no smaller text field.
  - Where it is told apart: in a settings page, a dialog footer and a page header a command is `default`; drawn once per
    item of a list, or inside a toolbar, a menu or a tool card, it is `sm`.

  - The window chrome is the one px family (`--chrome-icon-button` 24px, `--chrome-control-height` 28px): it sits on the
    line of the OS window controls and does not scale.
  - One corner: `rounded-md`. A control inside a menu, a segmented track or a shell-card header takes the concentric
    corner (`rounded-nested`, `rounded-chrome-control`). Nothing is round but a status dot, a badge and an avatar.
  - Variants have one use each: `default` the one command of its surface; `outline` every other labelled command;
    `ghost` icon buttons and actions inside a row or toolbar; `danger` a destructive choice beside others; `destructive`
    the confirming button of a destructive dialog; `caution` a risky reversible choice; `link` navigation inside text,
    a word with no box of its own. A chosen toggle is `outline` with `aria-pressed` beside `ghost` ones.
  - A call site passes `variant` and `size` and nothing that changes the box: no height, fixed width, padding, corner or
    type step in `className`. The exceptions: a width that fills or limits (`w-full`, `w-auto`, `flex-1`, `min-w-*`,
    `max-w-*`), the square corner of a joined pair (`rounded-r-none`), and a row whose label wraps (`h-auto` with
    `whitespace-normal`, `justify-start` or `text-left`), which sets its own padding. A select is the shared
    `NativeSelect`, never a raw `<select>`. `scripts/check-control-tokens.mjs` fails `bun run build` on the rest.
  - A raw `<button>` is for what is not a command button: a row of a list, tree or menu, a tab, an option, a swatch.
    An icon-only action is `<Button variant="ghost" size="icon-sm">`; the few that stay raw (a key inside a 21px chip,
    a bar too low for the box) are named in the gate with their reason.
  - A glyph has one size per button size: 14px in `default`, `lg` and `icon`, 12.25px in `sm` and `icon-sm`. The
    primitive sets it; a size written on the icon at the call site is not read. A drawing that is not a glyph opts out
    with `data-own-size`.
  - A pointer target is at least 24 by 24 CSS px (WCAG 2.2 target size): `sm` and `icon-sm` keep that floor in px at
    every font size. Korean wraps between words (`:lang(ko)`
    sets `word-break: keep-all`); a label that may wrap takes `break-keep`.
- Token/component ownership:
  - Shared primitives own focus, disabled state, base radius, and control structure.
  - Feature components own domain layout and data density.
  - Theme bundles own palette choices, not component behavior.

## Plugin surfaces (shared guide for plugin authors)
Plugin UIs own their components and styles. The host provides standard MCP Apps context and a small set of hard boundaries for panels inside the workbench.

### What crosses the webview boundary today
- Plugin panels render served MCP Apps HTML through `McpAppView` in a per-server origin. The host stylesheet and components do not cross that boundary.
- Read the initial theme and standard `styles.variables` from `app.getHostContext()`; handle subsequent changes with `onhostcontextchanged`. The host maps its existing theme tokens to that standard vocabulary in `mcp-app-host-context.ts`. See the [authoring guide](guides/mcp-app-authoring.md#realtime-state-without-a-private-push-channel).
- Host context also carries `locale`. Keep strings externalized and use that value to select the panel's UI language.
- The `--ave-*` type tokens mirror the host's own steps exactly: `--ave-text-micro`/`--ave-leading-micro`/`--ave-tracking-micro` are what host `text-micro` renders, and every `--ave-tracking-*` step is normal (0em). Wide tracking is opt-in on the host (`tracking-(--type-tracking-wide)`) and has no plugin token; a panel that wants it sets its own letter-spacing.

### Motion tokens
Every `--ave-motion-*` name keeps publishing; new names are only ever added. The motion scale changed some published
values (no name was removed or renamed):

| Token | Before | Now |
|---|---|---|
| `--ave-motion-fast` | 120ms | 120ms (unchanged) |
| `--ave-motion-normal` | 180ms | 200ms (follows `--ave-motion-base`) |
| `--ave-motion-slow` | 240ms | 320ms |
| `--ave-motion-layout` | 300ms | 320ms (follows `--ave-motion-slow`) |
| `--ave-motion-ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | unchanged |
| `--ave-motion-ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | `cubic-bezier(0.05, 0.7, 0.1, 1)` |
| `--ave-motion-ease-in-out` | `cubic-bezier(0.4, 0, 0.2, 1)` | `cubic-bezier(0.2, 0, 0, 1)` (follows `--ave-motion-ease-standard`) |
| `--ave-motion-instant` | — (new) | 0ms |
| `--ave-motion-base` | — (new) | 200ms |

Prefer `--ave-motion-base` and `--ave-motion-ease-standard` in new panels; `normal`, `layout` and `ease-in-out` are
aliases kept for existing plugins.

### Chrome ownership
- The host draws the page chrome: sidebar entry, `PageShell` title/back control for plugin pages, and panel framing. **Do not draw a second page title bar or back button inside your panel** — your surface starts inside the content area.
- Inline, fullscreen, picture-in-picture, and side-panel presentation are host decisions; the same panel markup must work across them.

### Panel width is yours to spend
- The host hands the panel the **full width of the main pane** and does not cap it (`plugin-ui-host.tsx`, `maxWidth="none"`). Deciding how much of that a given piece of content should use is the plugin's job.
- Cap with `max-width`, never a fixed `width`. A fixed width makes the layout dead to the panel — the plugin renders identically at 928px and at 1960px, and widening the window changes nothing on screen. Stay fluid below the cap so the panel fits the width the host supplies.
- Pick the cap from the content: prose (mail subjects, summaries) wants a reading measure; tabular content (folder lists, counts, matrices) wants the room.
- History: the host used to clamp every plugin panel to the chat reading column (~928px) because the plugin UIs were authored for a ~800px detached window and stretched at full width. That clamp treated the symptom and cost real width. It was removed once the plugins capped themselves; do not reintroduce it.

### Mandatory / recommended / free
| Level | Items |
|---|---|
| **Mandatory** | Fits the supplied container, including the narrow single-tile layout (verify at 360/448/640/1024). No horizontal page scroll. Keyboard-reachable essential actions with visible focus. WCAG AA text contrast. `prefers-reduced-motion` respected. No second page chrome. |
| **Recommended** | The philosophy in this document: operator-workbench feel, dense 4/8/12/16 rhythm, restrained accent (accent = work/selection, status colors literal), compact type scale, icons+tooltips over label noise, literal operational copy. |
| **Free** | Layout, component library, visual identity inside the panel, iconography style, brand accents — anything not listed above. A plugin may look like itself. |

## Token System Assessment
- Decision: keep the existing semantic token and bundle registry architecture. It is structurally sound and already supports multi-theme contrast tests.
- Required improvement: evolve the system beyond color. The previous gap was elevation and motion, which caused local shadow/timing choices to drift across panels and plugin surfaces.
- Implemented direction:
  - Add product-wide motion tokens in `src/styles.css`.
  - Add surface/elevation tokens and utilities in `src/styles.css`.
  - Derive every semantic colour per scheme in `theme/resolve-theme.ts` from the scheme catalog, with contrast enforced when a scheme resolves.
  - Update `docs/development/theme-system.md` so future work follows the new token contract.
- Not needed now:
  - Replacing the theme bundle model.
  - Adding a new design-token package.
  - Moving every spacing utility to CSS variables before a repeated semantic need exists.
- Future migration target:
  - Continue replacing route-local page chrome with `PageShell`/`SettingsSection` when new top-level surfaces are added.

## Accessibility
- Target standard: keyboard and screen-reader accessible desktop UI with WCAG AA contrast for text and meaningful controls.
- Keyboard/focus behavior: every visible command must be reachable by keyboard and expose a clear focus state.
- Contrast/readability: theme contrast tests are required for every shipped bundle.
- Screen-reader semantics: panels use landmarks/labels when they carry independent meaning.
- Reduced motion: every motion collapses to near-zero duration under the reduced-motion preference, every loop stops with a static cue, and the layout stays the same (see Motion).
- Localization: UI must remain stable for Japanese, Chinese, Korean, English, Spanish, French, and German strings.

## Responsive behavior

### Support boundary
- Ave is a **desktop-only** product: the sole runtime is a resizable desktop Electron window. There are no phone or tablet builds, no touch-first target, and no separate mobile app planned.
- Every surface adapts to its container. The main window opens centered at **1243×768** and has a **360px** minimum width. Window bounds and responsive thresholds live in `src/shared/shell-geometry.ts`; [responsive shell and canvas](./design/tiled-chat-groups.md#responsive-shell-and-canvas) defines the layout decisions. Split floors and preferred panel widths do not raise the minimum width of a single tile.

### Width tiers
These tiers guide content density. Shell and canvas decisions use the shared
geometry thresholds and measured container width; viewport utilities do not
determine whether a tile can split or a panel can dock.

| Tier | Window/pane width | Tailwind | What must hold |
|---|---|---|---|
| **Mobile-class** | `< 640px` (window floor: 360px) | base (mobile-first) | The **mandatory baseline**. Single-column layout; primary navigation compacts; every essential action reachable; no horizontal scroll of the page body; floating panels clamp to the viewport. Plugin panels live here whenever docked as a side panel. |
| **Tablet-class** | `640–1023px` | `sm:` / `md:` | Two-pane layouts may appear (list + detail, chat + rail). Density increases; controls may gain labels that were icon-only at mobile-class. Typical for half-screen window snapping and narrow laptops. |
| **Desktop-class** | `≥ 1024px` | `lg:` | Full workbench: sidebar + canvas + right-side action/activity surfaces concurrently. Multi-column settings and wide tables are allowed only here. |

- **Author mobile-first**: style for the narrow container, then enhance as its available width increases. Use container queries when a surface can live inside a tile.
- Tier checks are on **container/window width**, not device detection — a desktop window dragged narrow IS the mobile-class experience.
- Plugin authors: keep essential actions reachable at the width the host supplies, including a narrow main pane. Verify at 360px, 448px, 640px, and 1024px before shipping.

### Layout adaptations
- Primary navigation may compact, but it must not duplicate route ownership.
- Floating panels must clamp to viewport width and height.
- Text inside controls must wrap or truncate intentionally without overlapping adjacent controls.
- Wide content (tables, code, diagrams) scrolls inside its own container — the page body never scrolls horizontally.

### Touch/hover
- Hover is enhancement only; all essential actions remain click/keyboard accessible. Touch input is tolerated (hover-independent affordances), never a design target.

## Interaction states
- Loading: use compact progress or status text near the affected control.
- Empty: state what is empty, not how the feature works. Every empty state is the `EmptyState`
  primitive (`src/components/ui/empty-state.tsx`): one line renders muted `text-dense`; two lines render a
  title (`text-body-sm`, medium) over a muted `text-dense` secondary line with a small gap; at
  most one primary button, and every other action is a link.
- Error: use destructive semantics and include the next actionable recovery when available.
- Success: use success semantics sparingly; success is a state change with the ordinary arrival or fill motion, never a celebration.
- Disabled: preserve legibility and explain disabled controls through tooltip or adjacent status only when the reason is not obvious.
- Highlight: a highlight is carried by the element it marks — the element takes the mark and the ring is drawn on it — never by a separate box placed at coordinates copied from it. A copied rect goes stale on every layout change its copier did not subscribe to, and most in-app shifts fire neither resize nor scroll; a surface anchored to the element (the shared popover) keeps the relation for free.
- Offline/slow network: keep local app navigation responsive and isolate remote failure to the affected operation.
- Notification hierarchy (pick the narrowest surface that fits; it serves the Attention principle — when no surface is necessary, send nothing):
  - **Inline status** next to the affected control — the default for operation results.
  - **Pane-local notice** for transient confirmations of a user-initiated action (e.g. saved).
    The composer dock, side chat and settings save confirmation keep their own inline status
    queues (`useStatusNotices`), drawn by `NoticeToast` in `StatusBar.tsx`:
    - a queue shows one notice at a time and later ones wait behind it (`+N`); a tile's notice
      never repeats in the tile beside it;
    - errors stay until dismissed and every notice has a close button; brief confirmations
      auto-dismiss;
    - conversation notices float at `z-30`, below request cards and clipped below their pane
      toolbar and above the composer; they never move layout;
    - while a modal dialog is open (`DialogContent` registers in `modal-presence.ts`) queues are
      held: nothing shows, expires or is dropped, and the head shows with its full time once the
      modal closes. A notice never takes focus;
    - a pane-local notice that repeats by nature
      is marked `suppressible` and offers "Don't show again", persisted per kind; errors cannot be,
      and Settings → Permissions → "Show hidden notices again" undoes every choice;
    - width is capped at `min(100%, 24rem)` and the notice fades in on `--motion-fast`.
  - **Notices button** (inbox icon, `NotificationBell`) is the single window notification centre. Transient window notices enter
    it without floating elsewhere or reserving title-bar space. Pane-local notices stay in their
    owning pane and are not copied into it. Its popover has two sections:
    - **확인 필요** reuses the work approval list, grouped by project, with "모두 보기" and rows
      that only navigate to the existing cards; decisions stay on those cards;
    - **알림** keeps up to 50 historical notices in memory for this app session, plus banners
      that are still showing. Rows sort by original arrival time, newest first, with stable
      ID ordering for ties; replay delivery order does not decide retention. Each row
      shows severity, message, source and relative time, offers its original action when present,
      and can be cleared with ×; "모두 지우기" clears the history. Restarting the app clears it too.
    - the number counts waiting work approvals only. Unread notices show as a dot, in the
      destructive colour while any of them is an error. Opening the popover marks notices read;
      notices arriving while it is open are read;
    - it stays in the band at every width, outside the "…" menu, like the navigation arrows;
    - a release's "what's new" is one entry here (`ReleaseNotice`), never a title-bar badge or a
      toast. Opening the notes, clearing the row or "모두 지우기" records it as seen in the tour
      state; reading the list does not, so an unopened entry returns on the next start. It is not
      shown on a first run or while guides are off;
    - main-process system, routine, plugin, alert and turn-end records enter the same history,
      including when the OS also shows a notification. A capped main-process ring retains these
      records across renderer reloads with stable identity and arrival time. Replay preserves
      existing rows without duplication; a reload can restore cleared rows because read/clear
      state belongs to the renderer. The ring ends with the app session and never writes to disk.
      Approval and ask-user requests never
      enter the in-app notification history: their cards own attention.
  - **Banner** for persistent conditions that need action. Retired-provider, deprecated-model,
    marketplace-announcement and document-engine-install banners stay in their current places
    and also enter the notices history with the same actions while showing. Showing banners stay outside
    the history cap even when older than the retained history. Once hidden, their rows become
    ordinary capped history. A dismissed banner's row may
    remain as history; clearing its history row does not dismiss the banner. Rerendering a visible
    banner refreshes its actions without creating another unread notice; actions disappear when
    the banner stops showing, and a queued action cannot switch to a later banner or operation.
  - **OS notification** keeps its existing focus and settings gates; delivery also records the
    same event in the notices history, except approval and ask-user requests, which keep their card surfaces.
  - Shared notice rules:
    - `NoticeLiveRegion` announces new notices: errors assertively through `role="alert"`,
      others politely through `role="status"`. Visible notices and the notices popup are not live;
    - the button's accessible label includes the approval and unread counts. Its popover supports
      keyboard opening and closing and returns focus to the button on dismissal; choosing a row
      hands focus to its destination;
    - progress stays in context (the installing row, the running panel), never as a global toast.

## Content voice
- Tone: concise, operational, literal.
- Terminology:
  - Use "tile" for a conversation area and "work panel" for its auxiliary tools.
  - Describe layout changes by available width.
  - Use "provider", "model", "reasoning", "approval", "plugin", "MCP", and "local indexer" consistently.
- Microcopy rules:
  - Do not add tutorial text inside normal app surfaces.
  - Labels identify the data or action.
  - Tooltips can explain icon-only controls or unavailable actions.

## Implementation constraints
- Framework/styling system: React, TypeScript, Tailwind v4 utilities, CSS variables in `src/styles.css`, existing shadcn primitives.
- Design-token constraints:
  - No component-local palette values for reusable UI language.
  - No raw heavy shadow utilities for new floating surfaces when `ave-surface-*` applies.
  - No new dependency for design tokens without a concrete migration need.
- Performance constraints:
  - Theme switching must remain runtime CSS-variable based.
  - Repeated panels should cap rendered detail lists and avoid layout reflow from dynamic counters.
- Compatibility constraints:
  - Keep Electron renderer build, theme bundle tests, contrast tests, and i18n parity tests passing.
- Test/screenshot expectations:
  - Theme changes require bundle invariant tests and contrast coverage.
  - Layout changes require targeted component/e2e smoke or visual inspection when practical.

## Open questions
- Should typography scale tokens be promoted once Japanese/Chinese visual QA identifies repeated density adjustments?
- Plugin UI localization coverage: host context supplies locale changes; each panel owns its translations and locale coverage.
