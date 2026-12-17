# Browser Automation Speed, Accuracy, and Scoped Execution Design

Status: In Progress. Stages 1–2 cover host-internal latency, accuracy, batching, frame/shadow traversal, and coordinate grounding under existing permission boundaries. Stage 3 (`browser_eval` and same-origin credentialed `browser_fetch`) requires an explicit owner decision on `docs/architecture/permission-decision-tree.md` and `src/main/browser/__tests__/browser-tools-source.test.ts` before implementation begins.

## Context and Motivation

Ave's builtin browser panel (`src/main/browser/*`, `src/tools/browser-tools*.ts`, `src/observation/browser-screencast.ts`) already enforces strong isolation and approval invariants (`hardenRemoteWebPreferences`, `pageScope`, `unchangedSinceApproval`, `withGuardedAction`, `BrowserSitePermissions`, and `fenceBrowserReadContent`). However, interactive agent loops currently incur avoidable latency and fragility:

1. **Excessive CDP round-trips per turn**:
   - `attachCdp` sends `DOM.enable`, `Accessibility.enable`, and `Page.enable` sequentially.
   - `pageHasFocus` and `assertOrdinaryActivation` invoke `Accessibility.getFullAXTree` on nearly every interaction (`click`, `type`, `pressKey`), transferring and walking the entire accessibility tree repeatedly inside a single action.
   - Multiple sequential geometry, visibility, and focus calls occur across `resolveRef`, `centerOf`, `scrollIntoViewIfNeeded`, and `withPageFocus`.
2. **Input, selection, and settle edge cases**:
   - Rapid typing into controlled components (e.g., React `_valueTracker`) or masked inputs can miss synthetic state synchronization or lose characters when typed character-by-character without checking focus/value tracking.
   - `settlePageContent` does not consistently wait for Web Font readiness and two compositor frames (`requestAnimationFrame`), causing snapshots or screenshots right after navigation to catch mid-layout frames.
   - Full-page stitched captures repeat `position: fixed` / `position: sticky` chrome across scrolled tiles unless temporarily neutralized in an isolated world and restored identically on completion/error.
3. **Lack of batched actions, deep traversal, and dialog-aware abort**:
   - Multi-field forms require one full LLM turn per field (`snapshot -> type -> snapshot -> click`), magnifying token and round-trip latency.
   - `frameTree` child frames, open Shadow DOM roots, and CSS-transformed quads (`projectPointIntoQuad`) need systematic support.
   - Modal JS dialogs fired mid-action should deterministically halt remaining multi-step actions rather than letting subsequent steps run blindly.
4. **Browser panel JavaScript & same-origin authenticated requests (Stage 3)**:
   - Interactive web applications running inside Ave's browser panel always require page JavaScript enabled (`hardenRemoteWebPreferences` keeps `javascript: true`), and complex agent tasks sometimes need bounded in-page inspection (`browser_eval`) or same-origin authenticated API reads (`browser_fetch`) without leaking raw cookies or crossing origin boundaries.

## Non-Negotiable Invariants

All changes across Stages 1–3 MUST uphold these invariants:

1. **Remote WebPreferences & Untrusted Envelope**: Never weaken `hardenRemoteWebPreferences` (`nodeIntegration: false`, `contextIsolation: true`, `webSecurity: true`, `sandbox: true`, `javascript: true`, `webviewTag: false`). Every browser tool output, screenshot metadata, DOM inspection result, fetch body, and host diagnostic returned to the model MUST stay inside `fenceBrowserContent` / `fenceBrowserReadContent` untrusted boundaries.
2. **Guarded Action & Approval Boundaries**: Preserve `pageScope`, `unchangedSinceApproval`, `BrowserTabRegistry` leases/pauses/owner checks, and `withGuardedAction` pre/post checks (`frameTree`, `DOM.getNodeForLocation`, `DOM.describeNode`, navigation/detach/document-update invalidation). Never add silent aliases, fallback dummy objects, or catch-and-fake defaults on internal contract violations.
3. **Host-Fixed Isolated World Scripts**: Helper scripts injected for DOM settle, React `_valueTracker` synchronization, sticky-element hiding during full-page capture, quad/shadow inspection, or visual marker overlays MUST live as static host constants inside `src/main/browser/` and execute via `Page.createIsolatedWorld` + `Runtime.callFunctionOn`. Page content or plugin input MUST NEVER concatenate into or evaluate inside those helper scripts.
4. **Timeouts & Naming**: All action/settle/batch/eval/fetch timeouts MUST be defined in and read from `TOOL_TIMEOUT_POLICY` (`src/shared/tool-timeout-policy.ts`, multiples of 1000 ms). Tool names MUST match `^[a-zA-Z_][a-zA-Z0-9_]*$` with no dots, hyphens, or silent aliases.
5. **No Host Branching on Plugins**: Zero plugin-specific branches in host browser modules or execution wrappers.
6. **Release Conflict Isolation (v0.16.0)**: Do not touch `web/**`, onboarding/tour/approval-help UI, `WelcomeDialog.tsx`, `ChatView-busy-enter-mode.test.tsx`, managed Python/`uv`/`mxc` docs or runtime files, or `CHANGELOG.md` v0.16.0 sections.

---

## Stage 1: CDP Latency Reduction, Input/Settle Accuracy, Snapshot/Capture, and Prompts

**Scope**: Existing 16 `BROWSER_TOOL` tools and internal capture/screencast/prompt modules. No permission tree changes.

### 1.1 CDP Round-Trip Optimization (`browser-actions.ts`, `browser-action-guard.ts`, `browser-layout-probe.ts`)
- **Parallel domain enable**: In `attachCdp`, issue `DOM.enable`, `Accessibility.enable`, and `Page.enable` via `Promise.all` (idempotent per `CdpSession`) while preserving typed error propagation.
- **Eliminate redundant `getFullAXTree` in interaction paths**:
  - Replace `pageHasFocus(cdp)` full-tree scans with a lightweight check using host-tracked page focus state plus `Emulation.setFocusEmulationEnabled` where appropriate, or a single isolated layout/focus probe rather than pulling thousands of AX nodes.
  - Replace `assertOrdinaryActivation(cdp, backendNodeId, submitsForm)`'s unconditional `fullTree(cdp)` walk with targeted node inspection (`DOM.describeNode` + optional scoped `Accessibility.getPartialAXTree` on `backendNodeId` only), keeping identical blocking protections for credential inputs (`type="password"`, sensitive autocomplete tokens, sensitive names) and payment/irreversible submit buttons.
- **Bounded target preparation**: Combine viewport metric / box lookup cleanly, avoiding duplicate scroll-and-describe round-trips when the element's content quad is already inside the visual viewport and unoccluded.

### 1.2 Host-Fixed Isolated World Helper (`browser-action-scripts.ts`) & Settle/Input Accuracy
- Extract static, auditable isolated-world script constants into `src/main/browser/browser-action-scripts.ts`, strictly following the existing `browser-capture-scroll.ts` / `browser-layout-probe.ts` verification contract (zero string interpolation of page/model data):
  - **Settle helper**: Wait for `document.fonts?.ready` (bounded) and two nested `requestAnimationFrame` ticks when settling after navigations or DOM-mutating clicks.
  - **Controlled input / mask synchronization**: Resolve element via `DOM.resolveNode`, dispatch input via trusted CDP (`DOM.focus`, `Input.insertText` / `Input.dispatchKeyEvent`), and verify/trigger React `_valueTracker` change notification safely inside the host-fixed script only when native typing leaves a masked/controlled mismatch.
  - **Explicit timeouts**: Consolidate browser settle, snapshot, screenshot, eval, and batch wait budgets in `TOOL_TIMEOUT_POLICY`.

### 1.3 Snapshot Density, Sticky Capture Stabilization, Screencast Cadence, and Prompt Guidance
- **Snapshot compactness (`browser-snapshot.ts`)**: Keep structural roles concise, prune purely redundant wrapper noise without losing landmark/heading/control context, and improve `delta` stability so unchanged chrome subtrees do not burn tokens.
- **Full-page capture stabilization (`browser-capture.ts`, `browser-capture-tiles.ts`, `browser-capture-scroll.ts`)**: Before tiled full-page capture scroll steps (> 1 tile), identify and temporarily neutralize `position: fixed` / `position: sticky` header/footer overlays in the isolated world (restoring inline styles unconditionally in `finally`, alongside `restoreCaptureScroll` and `clearDeviceMetrics`).
- **Screencast frame pacing (`browser-screencast.ts`)**: Clamp redundant duplicate frames cleanly and synchronize surface resize bounds cleanly with main-side viewport metrics.
- **Prompt conciseness (`system-prompt-builder.ts`, `src/i18n/messages/{en,ko}.ts`)**: Document efficient `interactive: true` + `delta: true` workflows, native `browser_select` / `browser_press_key` / `browser_wait` usage, and batching guidance once available.

### Stage 1 Verification Plan
- `bun run typecheck`, `bun run check:i18n-catalog`, `bun run check:import-cycles`, `bun run check:biome`, `bun run check:source-text-safe`.
- Targeted Vitest (`--maxWorkers=2`, never `-u`): `browser-tools-source.test.ts`, `browser-actions.test.ts`, `browser-action-guard.test.ts` (new), `browser-capture.test.ts`, `browser-capture-tiles.test.ts`, `browser-capture-scroll.test.ts`, `browser-screencast.test.ts`, `browser-tools.test.ts`, `system-prompt*.test.ts`.
- Full `bun run build` and `bun run test:ui-e2e -- --project=background`.

---

## Stage 2: Batch Actions, Cross-Frame / Shadow DOM, Coordinate Grounding, and Dialog Aborts

**Scope**: Host-side isolated-world grounding, multi-step `browser_batch`, cross-frame/Shadow DOM resolution, and structured modal dialog abort semantics.

### 2.1 `browser_batch` Tool (`src/shared/browser-tools.ts`, `src/tools/browser-tools*.ts`, `src/main/browser/browser-actions.ts`)
- Execute an ordered, bounded array of already-admitted interaction steps (`click`, `type`, `press_key`, `select`, `hover`, `scroll`, `wait`, max steps capped at e.g. 20) in a single tool invocation with `returnDelta?: boolean`.
- **Approval & Guard Invariants**:
  - Uses the exact same `pageScope` / `unchangedSinceApproval` / `agentBrowser` / `userOwnedSurface` checks as the constituent single-action tools.
  - Excludes high-impact steps (`navigate`, `tab_new`, `tab_close`, `upload`, `eval`, `fetch`) so `browser_batch` introduces no privilege elevation over single-step interaction tools.
  - Every step runs inside `withGuardedAction` and respects `pause` / `abort` / navigation-site checks. If any step triggers a top-level origin navigation, unapproved redirect, sensitive control check, or modal JS dialog, remaining steps are **aborted immediately** and the partial execution trace + optional compact snapshot delta are returned inside `fenceBrowserContent`.

### 2.2 Frame & Shadow DOM Traversal + `projectPointIntoQuad` (`browser-snapshot.ts`, `browser-actions.ts`, `browser-action-guard.ts`)
- Walk `Page.getFrameTree` child frames and open Shadow DOM roots when building snapshot ref tables, storing owning `frameId` alongside `backendNodeId` and element fingerprint.
- Update `resolveRef`, `centerOf`, and `withGuardedAction` hit-testing (`DOM.describeNode` + `DOM.getContentQuads` + `DOM.getNodeForLocation` across frame coordinates) so elements inside same-process/child frames or transformed containers resolve accurately via affine quad projection (`projectPointIntoQuad`).

### 2.3 Visual Annotation / Coordinate Fallback & Cross-Platform `MODMASK`
- Add optional visual marker annotation mode on `browser_screenshot` (`annotate?: boolean`) rendered and cleaned up in the isolated world `finally` block so screenshot thumbnails remain side-effect-free on the real DOM.
- Add guarded coordinate-based click support when ref-less canvas/custom UI targets require visual grounding, preserving `DOM.getNodeForLocation` + sensitive-input / irreversible-submit guards (`withGuardedAction`) at the target point.
- Normalize cross-platform modifier bitmasks (`MODMASK`: `8` Meta on macOS, `2` Control on Linux/Windows) cleanly across `pressKey` / `click` modifier parameters.

### 2.4 Structured `DialogOpenError` Interruption
- Detect JS dialog openings (`Page.javascriptDialogOpening` / `dismissedPageDialogs`) deterministically during actions and `browser_batch`, aborting in-flight multi-step sequences with a typed `DialogOpenError` and returning the captured dialog metadata inside the existing untrusted envelope (`withDismissedDialogs`).

### Stage 2 Verification Plan
- All Stage 1 gates plus targeted unit/integration tests covering `browser_batch` partial aborts, dialog aborts, iframe & open Shadow DOM refs, `projectPointIntoQuad`, annotation cleanup, and `MODMASK` parity, followed by `bun run build` and `bun run test:ui-e2e -- --project=background`.

---

## Stage 3: Scoped `browser_eval` & Same-Origin Credentialed `browser_fetch` (Requires Owner Decision)

> **GATE**: Implementation of Stage 3 MUST NOT start until the owner explicitly approves the updated rules in `docs/architecture/permission-decision-tree.md` and the source-guard posture in `src/main/browser/__tests__/browser-tools-source.test.ts`.

### 3.1 `browser_eval` Capability
- Allows the model to evaluate JavaScript in the currently bound browser tab against the approved `origin` (`pageScope` + `unchangedSinceApproval` + `withGuardedAction`), returning JSON-serialized primitive/bounded output inside `fenceBrowserContent`.
- Rejects execution on unapproved origins, cross-origin transitions during approval, headless/unattended runs, non-web schemes, or oversized results; aborts cleanly on `TOOL_TIMEOUT_POLICY.browserEvalMs`.
- Preserves `hardenRemoteWebPreferences` (`javascript: true`) across all browser panel tabs and side webviews so page scripts execute naturally without weakening Electron isolation.

### 3.2 `browser_fetch` Capability (Same-Origin Credentialed Browser Request)
- Dedicated host helper (`src/main/browser/browser-page-fetch.ts`) issuing HTTP requests via the tab's Chromium partition (`guest.session.fetch` with `redirect: "manual"`), **strictly pinned to the approved tab origin** (`browserOrigin(requestUrl) === approvedOrigin`).
- **Cookie & Exfiltration Boundaries**:
  - Uses the active tab session's partition network stack (so authenticated cookies for that exact origin apply automatically in the browser network layer), while **never exposing raw `Cookie` / `Set-Cookie` header values or `session.cookies` store reads** to host tool results or the model.
  - Validates every redirect hop before following and refuses any cross-origin redirect or non-HTTP(S) scheme.
  - Enforces SSRF / private-network destination checks (`validateExternalUrl`, host network rules, `screenEgressRequest` exfiltration signal checks).
  - Bounded response size and timeout (`TOOL_TIMEOUT_POLICY`), returned strictly inside `fenceBrowserReadContent` / `fenceBrowserContent`.

### 3.3 Proposed `docs/architecture/permission-decision-tree.md` Changes (Owner Decision Required)

#### Proposal 1 — Line 174 (`Agent browser sites`)
- **BEFORE**:
  > - **Agent browser sites (owner decision 2026-11-08):** builtin tool use in agent-opened tabs is allowed. Opening a new HTTP(S) origin asks the human to allow that exact scheme, host and port for this session, allow any HTTP(S) site for this session, or deny. Dismissal denies. Grants are memory-only, never inherited by children, and end with the session. One grant covers opening and fetching (owner decision 2026-12-11, "fetch 는 두개를 묶도록하자. 그게맞겠다"): a this-site grant answers `web_fetch` to that exact origin (scheme, host and port) in the same conversation at `R`, and a `web_fetch` "Allow for this conversation" remembered by origin lets the agent browser open that origin. No subdomain, scheme or port variant is implied, as in VS Code. Any-site stays a browser-only grant, allow-once grants nothing, and revoking the site ends both. Deny and ask rules, 질문†, the exfiltration and egress screens, the private-network and cross-origin redirect checks of `web_fetch` and headless denial keep their order and still apply. A fetch the site grant answers gets browser-level checks (owner decision 2026-12-11, "브라우저 수준"): only the egress and exfiltration screens run before the grant, and the reviewer is not asked, in auto mode too, as for a page the person allowed in the browser. A headless fetch never uses the grant. Top-level requests, including click/submit navigation, redirects and new windows, must pass site consent before loading. Non-web schemes and embedded credentials stay denied. Admission, deny rules, explicit asks, human-only exfiltration checks, sensitive input and irreversible-submit guards remain authoritative. User-owned tabs retain the shared surface choice; headless actions deny.

- **AFTER (Recommended — Option A)**:
  > - **Agent browser sites (owner decision 2026-11-08):** builtin interaction and observation tool use in agent-opened tabs is allowed, excluding `browser_upload`, `browser_eval`, and state-mutating or cross-origin `browser_fetch` (which follow normal mode/ask checks below after admission, rules, and floors). Opening a new HTTP(S) origin asks the human to allow that exact scheme, host and port for this session, allow any HTTP(S) site for this session, or deny. Dismissal denies. Grants are memory-only, never inherited by children, and end with the session. One grant covers opening and fetching (owner decision 2026-12-11, "fetch 는 두개를 묶도록하자. 그게맞겠다"): a this-site grant answers `web_fetch` and safe (`GET`/`HEAD`) same-origin `browser_fetch` on that exact origin (scheme, host and port) in the same conversation at `R`, and a `web_fetch` "Allow for this conversation" remembered by origin lets the agent browser open that origin. No subdomain, scheme or port variant is implied, as in VS Code. Any-site stays a browser-opening-only grant and never authorizes `web_fetch`, `browser_fetch`, or `browser_eval`; allow-once grants nothing, and revoking the site ends all shared exact-origin grants. `browser_fetch` MUST match the active tab's approved exact origin (blocking cross-origin URLs and cross-origin redirects) and never exposes raw `Cookie` or `Set-Cookie` values to tool outputs. `browser_eval` is bound to the active approved origin (`pageScope` + `unchangedSinceApproval` + `withGuardedAction`), excludes `agent-browser-tool` auto-allow, and enters mode `Q` (`기본`: ask card, `auto`: reviewer, `허용`: allow) in agent-opened tabs. Deny and ask rules, 질문†, the exfiltration and egress screens, the private-network and cross-origin redirect checks of `web_fetch` / `browser_fetch`, and headless denial keep their order and still apply. A `web_fetch` or safe same-origin `browser_fetch` that the exact-origin site grant answers gets browser-level checks (owner decision 2026-12-11, "브라우저 수준"): only the egress and exfiltration screens run before the grant, and the reviewer is not asked, in auto mode too, as for a page the person allowed in the browser. A headless fetch or eval never uses any grant and denies. Top-level requests, including click/submit navigation, redirects and new windows, must pass site consent before loading. Non-web schemes and embedded credentials stay denied. Admission, deny rules, explicit asks, human-only exfiltration checks, sensitive input and irreversible-submit guards remain authoritative. User-owned tabs retain the shared surface choice (with exfiltration guardrails always asking human and cross-origin `browser_fetch` refused); headless actions deny.

  *(Alternative Option B for owner choice: require explicit human card or per-origin confirmation even for `GET`/`HEAD` `browser_fetch` and/or `browser_eval` in `auto` and `허용` modes instead of `this-site` reuse / mode `Q`.)*

#### Proposal 2 — Lines 398–399 (Mode behaviour matrix)
- **BEFORE**:
  ```markdown
  | builtin browser in agent-opened tab | tool use allow; new origin ask (this-site / any-site) | same | same | owner decision 2026-11-08; session only, no child inheritance; headless deny. A this-site grant and a web_fetch conversation allow for the same exact origin are one grant (owner decision 2026-12-11) |
  | network / web fetch | ask | reviewer | allow | Codex sandbox network off, Claude WebFetch rules. An attended fetch to an origin the agent browser was allowed for this conversation passes at `R` (owner decision 2026-12-11) |
  ```
- **AFTER (Recommended — Option A)**:
  ```markdown
  | builtin browser interaction/read in agent-opened tab (excl. upload, eval, mutating fetch) | tool use allow; new origin ask (this-site / any-site) | same | same | owner decision 2026-11-08; session only, no child inheritance; headless deny. A this-site grant and a web_fetch / safe same-origin browser_fetch conversation allow for the same exact origin are one grant (owner decision 2026-12-11) |
  | builtin `browser_eval` (agent-opened tab) / state-mutating `browser_fetch` (`POST`/`PUT`/`PATCH`/`DELETE`) | ask | reviewer | allow (unless deny/ask/질문†/exfil) | Bound to active approved exact origin (`pageScope` + `unchangedSinceApproval` + `withGuardedAction`); headless deny; user-owned tabs follow shared surface choice; exfil asks human |
  | network / `web_fetch` and safe same-origin `browser_fetch` (`GET`/`HEAD`) | ask (`this-site` grant allows at `R` after egress/exfil screen) | reviewer (`this-site` grant allows at `R`) | allow | Codex sandbox network off, Claude WebFetch rules. An attended fetch to an exact origin with a live `this-site` grant passes at `R`; `any-site` never allows fetch; `browser_fetch` stays strict same-origin |
  ```

### 3.4 `browser-tools-source.test.ts` Guard Posture
- **Stages 1–2**: Aligns strictly with existing source guards (no new permissive patterns; all isolated-world scripts live in host-fixed constants via `Page.createIsolatedWorld` + `Runtime.callFunctionOn`). Zero loosening.
- **Stage 3 (Requires Owner Decision)**:
  - `browser_fetch` (`browser-page-fetch.ts`): Uses `guest.session.fetch` (never CDP `Fetch.*` and never `session.cookies`) with strict same-origin + manual redirect checks. Updating `browser-tools-source.test.ts` to keep banning `Fetch.*`, `\.cookies\b`, and `Runtime.evaluate` while pinning `browser-page-fetch.ts`'s same-origin guard aligns cleanly without weakening CDP/cookie bans.
  - `browser_eval`: By definition requires evaluating caller-provided JS code on the bound page (`browser-eval.ts` isolated module). Allowing dynamic JS evaluation in `browser-eval.ts` under the explicit approval gate modifies the current invariant that forbids arbitrary `Runtime.evaluate` outside `browser-layout-probe.ts`, so **this specific source-guard change MUST receive owner approval alongside Proposal 1 & 2 before Stage 3 starts**.

---

## Deferred / Out of Scope
- Native OS-level desktop input / window-server automation outside Ave's browser WebContents (explicitly held / deferred).
