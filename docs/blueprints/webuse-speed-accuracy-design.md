# Browser Automation Speed, Accuracy, and Scoped Execution Design

Status: Stages 1–3 Implemented (`owner decision 2026-12-17` reflected in `docs/architecture/permission-decision-tree.md` and `src/main/browser/__tests__/browser-tools-source.test.ts`); The additive code-mode tools are included in the current integration. Changing which tools are exposed to the model remains a separate step.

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
6. **Release Conflict Isolation (v0.16.0)**: Keep browser release notes in `CHANGELOG.md` and `web/lib/changelog-en.ts` in sync. Avoid unrelated edits to the site, onboarding/tour/approval-help UI, `WelcomeDialog.tsx`, `ChatView-busy-enter-mode.test.tsx`, managed Python/`uv`/`mxc` docs or runtime files.

---

## Stage 1: CDP Latency Reduction, Input/Settle Accuracy, Snapshot/Capture, and Prompts

**Scope**: Existing 16 `BROWSER_TOOL` tools and internal capture/screencast/prompt modules. No permission tree changes.

### 1.1 CDP Round-Trip Optimization (`browser-actions.ts`, `browser-action-guard.ts`, `browser-layout-probe.ts`)
- **Parallel domain enable**: In `attachCdp`, issue `DOM.enable`, `Accessibility.enable`, and `Page.enable` via `Promise.all` (idempotent per `CdpSession`) while preserving typed error propagation.
- **Eliminate redundant `getFullAXTree` in interaction paths**:
  - Replace `pageHasFocus(cdp)` full-tree scans with a host-fixed isolated-world `PAGE_HAS_FOCUS` probe (`tryPageFocusProbe`), keeping full-tree fallback only for unsupported/legacy transports.
  - Replace `assertOrdinaryActivation(cdp, backendNodeId, submitsForm)`'s unconditional `fullTree(cdp)` walk with targeted `Accessibility.getPartialAXTree({ backendNodeId, fetchRelatives: true })` validated by `partialActivationTree` and `DOM.describeNode`, falling back to `fullTree(cdp, frameId)` only when partial ancestors or form descendants are incomplete.
- **Bounded target preparation & input resilience**:
  - Check `centerOf` content quads against visual viewport bounds before issuing `DOM.scrollIntoViewIfNeeded`, verify layout stability with bounded `WAIT_FOR_DOM_SETTLE` (`tryDomSettle`), and return structured hit-test diagnostics (`SHADOW_HIT_TEST`, `describeObscuringHit`) on occluded targets.
  - Parallelize `snapshot` AX tree + `observeChallenge` and `snapshot` + `capturePreview` calls; release `Network.disable` cleanly on navigation watch teardown; use `WAIT_FOR_TEXT_MUTATION` (`MutationObserver`) in `waitFor(text)` before polling fallback.
  - Handle controlled React/framework inputs via `SYNC_CONTROLLED_INPUT_VALUE` (`_valueTracker`), `READ_EDITABLE_TEXT` (`contenteditable`), masked-value verification (`inputMaskKeepsValue`), and hybrid last-character typing retries.

### 1.2 Host-Fixed Isolated World Helper (`browser-action-scripts.ts`, `browser-dom-snapshot.ts`) & Settle/Input Accuracy
- Extract static, auditable isolated-world script constants into `src/main/browser/browser-action-scripts.ts` and `src/main/browser/browser-dom-snapshot.ts`, strictly following the existing `browser-capture-scroll.ts` / `browser-layout-probe.ts` verification contract (zero string interpolation of page/model data):
  - **Settle & mutation wait helpers**: `WAIT_FOR_DOM_SETTLE` (`document.fonts?.ready` + two nested `requestAnimationFrame` ticks), `WAIT_FOR_TEXT_MUTATION`, `PAGE_HAS_FOCUS`, `SHADOW_HIT_TEST`.
  - **Isolated DOM snapshot fallback (`browser-dom-snapshot.ts`)**: Single depth-first isolated-world walk (`DOM_SNAPSHOT_SCRIPT`) with `WeakMap` style cache and 32-bit `DOM_STYLE_BITS` masks, piercing open `shadowRoot` and same-origin `iframe.contentDocument`, mapped via `domSnapshotToAXNodes` (without synthetic `backendDOMNodeId`) when `Accessibility.getFullAXTree` fails or returns an empty tree.
  - **Controlled input / mask synchronization**: `SYNC_CONTROLLED_INPUT_VALUE` and `READ_EDITABLE_TEXT` bounded inside `withGuardedAction` allow-listed `HOST_NODE_*` scripts.
  - **Explicit timeouts**: Consolidate browser settle, snapshot, screenshot, eval, and batch wait budgets in `TOOL_TIMEOUT_POLICY`.

### 1.3 Snapshot Compression, Diffs, JPEG Capture, Screencast Fallback, and Prompt Guidance
- **Snapshot compactness, self-healing & diffs (`browser-snapshot.ts`)**: 3-pass AST compression (`UNWRAPPABLE_CONTAINERS` wrapper promotion, `LABEL_CARRYING_ROLES` duplicate `StaticText` elision, `capLines` budget clamping), `(role, name, nth, siblingCount)` structural self-healing (`findByFingerprint` + `otherMatchesInfo`), and LCS-backed line diffs (concise `+`/`-` for single hunks, `@@ -a,b +c,d @@` unified hunks with 1 context line for multi-hunk updates, multiset fallback above size threshold).
- **Capture defaults & DPI guidance (`browser-capture.ts`, `shared/browser-capture.ts`, `browser-tools-execute.ts`)**: Default `browser_screenshot` in page actions to compact `jpeg` quality 80 (supporting explicit `png`/`jpeg` and `quality` 50..95), neutralize sticky overlays cleanly across tiled captures, keep PNG conversion only for host previews, and surface `imageScaleNote` when `scale < 1` or `dpr !== 1`.
- **Screencast wedge recovery (`browser-screencast.ts`)**: Switch to bounded `captureFallbackFrame` polling after repeated silent screencast re-arms (`WEDGE_REARM_THRESHOLD = 2`), stopping automatically once real `Page.screencastFrame` frames resume.
- **Prompt conciseness (`shared/browser-challenge.ts`)**: Document reading escalation (`browser_snapshot(interactive, delta)` -> `browser_read_text` -> exact-origin `browser_eval`/`browser_fetch` -> `browser_screenshot(annotate)`) and `browser_batch`/`browser_select`/`browser_wait` workflows via `BROWSER_WORKFLOW_GUIDANCE` while preserving `BROWSER_HUMAN_VERIFICATION_GUIDANCE`.

### Stage 1 Verification Plan
- `bun run typecheck`, `bun run check:i18n-catalog`, `bun run check:import-cycles`, `bun run check:biome`, `bun run check:source-text-safe`.
- Targeted Vitest (`--maxWorkers=2`, never `-u`): `browser-tools-source.test.ts`, `browser-actions.test.ts`, `browser-action-guard.test.ts` (new), `browser-capture.test.ts`, `browser-capture-tiles.test.ts`, `browser-capture-scroll.test.ts`, `browser-screencast.test.ts`, `browser-tools.test.ts`, `system-prompt*.test.ts`.
- Full `bun run build` and `bun run test:ui-e2e -- --project=background`.

---

## Stage 2: Batch Actions, Cross-Frame / Shadow DOM, Coordinate Grounding, and Dialog Aborts

**Scope**: Host-side isolated-world grounding, multi-step `browser_batch`, cross-frame/Shadow DOM resolution, and structured modal dialog abort semantics.

### 2.1 `browser_batch` Tool (`src/shared/browser-tools.ts`, `src/tools/browser-tools*.ts`, `src/main/browser/browser-actions.ts`)

> Status (2026-12-20): `browser_batch` has been removed. Multi-step page work is a `browser_execute` script, where each `browser.*` call is classified and approved as a standalone action, and a page dialog stops the whole script.
- Execute an ordered, bounded array of already-admitted interaction steps (`click`, `type`, `press_key`, `select`, `hover`, `scroll`, `wait`, max steps capped at e.g. 20) in a single tool invocation with `returnDelta?: boolean`.
- **Approval & Guard Invariants**:
  - Uses the exact same `pageScope` / `unchangedSinceApproval` / `agentBrowser` / `userOwnedSurface` checks as the constituent single-action tools.
  - Excludes high-impact steps (`navigate`, `tab_new`, `tab_close`, `upload`, `eval`, `fetch`) so `browser_batch` introduces no privilege elevation over single-step interaction tools.
  - Every step runs inside `withGuardedAction` and respects `pause` / `abort` / navigation-site checks. If any step triggers a top-level origin navigation, unapproved redirect, sensitive control check, or modal JS dialog, remaining steps are **aborted immediately** and the partial execution trace + optional compact snapshot delta are returned inside `fenceBrowserContent`.

### 2.2 Frame & Shadow DOM Traversal + `projectPointIntoQuad` (`browser-snapshot.ts`, `browser-actions.ts`, `browser-action-guard.ts`)
- Walk `Page.getFrameTree` child frames with `collectSameOriginChildFrames` (requiring matching `url` origin and non-opaque `securityOrigin`, stopping immediately at cross-origin, opaque, `about:blank`, or `about:srcdoc` boundaries) and open Shadow DOM roots (`mainDocumentContainsNode`, `sameOriginFrameContainsNode`) when building snapshot ref tables. Issue scoped `f1e1`-style refs for same-origin child frames alongside `frameId` and `frameLoaderId`, while keeping cross-origin iframes omitted (`[contents omitted; no refs]`).
- Preserve main-document isolation for `DOM.setFileInputFiles` (`upload` rejects child-frame refs and enforces `mainDocumentContainsNode`).
- Update `resolveRef`, `centerOf`, `withGuardedAction`, `syncControlledInput`, `readEditableText`, `select`, `click`, `clickAt`, `hover`, `drag`, `scroll`, `pressKey`, and keyboard/focus checks (`isAllowedFocusedFrame`, `sameOriginSubframeDocumentContainsNode`) so elements inside same-origin child frames, open Shadow DOM roots, or transformed containers resolve and verify accurately via `projectPointIntoQuad` and per-frame `loaderId`/`frameId` pinning.

### 2.3 Visual Annotation / Desktop Mouse Clicks / Coordinate Fallback & Cross-Platform `MODMASK`
- Add optional visual marker annotation mode on `browser_screenshot` (`annotate?: boolean`, accepting both `e1` and `f1e1` refs) rendered and cleaned up in the isolated world `finally` block so screenshot thumbnails remain side-effect-free on the real DOM.
- Add guarded coordinate-based click support when ref-less canvas/custom UI targets require visual grounding (`clickAt`), and support desktop mouse `button` (`left` | `right` | `middle`) and `clickCount` (`1` | `2`) via `desktopMouseClick` + `BrowserTabRegistry.armMouse`/`recordMouse` attribution (routing default left single-clicks through existing verified `pressAt` touch attribution), preserving `DOM.getNodeForLocation` + sensitive-input / irreversible-submit guards (`withGuardedAction`) at the target point. Single and double clicks use the same activation checks on the actual hit before the first press. Both presses of a double-click go to the same point without a second hit test. If the page changes between presses, the second press may reach a different element.
- Snapshot and native selection share a fixed read-only function in the isolated action world. Across groups it accepts up to 200 options, 800 descendants and 50,000 characters, returns scalar records, and refuses ambiguous choices. Selection revalidates after dispatch.
- Normalize cross-platform CDP modifier bitmasks (`MODMASK`: `4` Meta on macOS, `2` Control elsewhere, `8` Shift, `1` Alt, translated to native Blink modifier bits in `cdpModifiersToNativeMask`) across `pressKey` and `click` modifier parameters.

### 2.4 Structured `DialogOpenError` Interruption
- Detect JS dialog openings (`Page.javascriptDialogOpening` / `dismissedPageDialogs`) deterministically during actions and `browser_batch`, aborting in-flight multi-step sequences with a typed `DialogOpenError` and returning the captured dialog metadata inside the existing untrusted envelope (`withDismissedDialogs`).

### Stage 2 Verification Plan
- All Stage 1 gates plus targeted unit/integration tests covering `browser_batch` partial aborts, dialog aborts, iframe & open Shadow DOM refs, `projectPointIntoQuad`, annotation cleanup, and `MODMASK` parity, followed by `bun run build` and `bun run test:ui-e2e -- --project=background`.

---

## Stage 3: Scoped `browser_eval` & Read-Only Same-Origin `browser_fetch` (Owner Decision 2026-12-17)

### 3.1 `browser_eval` Capability
- Allowed in attended modes (`strict` / `auto` / `allow`) under an exact-origin `this-site` grant in non-popup agent-opened tabs (`any-site` never covers it; popup tabs with `openerTabId !== null` or `targetKind === "popup"` are excluded). User-owned tabs follow the conversation's shared surface choice; headless and unattended runs deny.
- Preserves `pageScope`, `unchangedSinceApproval`, `withGuardedAction`, site-consent and popup navigation gates, untrusted fence wrapping (`fenceBrowserReadContent`), and `TOOL_TIMEOUT_POLICY.browserEvalMs`.
- Applies `screenBrowserEvalInput` (secret literals, embedded suspicious URLs, network egress primitives combined with external origins or credential storage) to both `expression` and `args`, routing screened hits to `ask-human`. Page-context JS can reach any network and non-HttpOnly storage. It can also click, submit forms and trigger other page actions without the manual-submit guard used by the dedicated click and type tools. Both grant cards and the tool description disclose this scope.

### 3.2 `browser_fetch` Capability (Read-Only Same-Origin GET/HEAD)
- Implemented in `src/main/browser/browser-page-fetch.ts` using `guest.session.fetch` with `redirect: "manual"`, strictly supporting read-only `GET` and `HEAD` only (mutating methods are not offered by schema and are rejected with a clear error with no mode path and no card).
- Requires an exact-origin `this-site` grant (`any-site` excluded; non-popup tabs only; headless/unattended denied; user-owned tabs retain shared surface choice).
- Pins initial request and every redirect hop to the tab's exact approved origin (`allowPrivateNetworks: false`, `allowLoopback: false`, `allowCarrierGradeNat: false`, `screenEgressRequest`, host network rules), strips credential headers (`Cookie`, `Set-Cookie`, `Authorization`, `Proxy-Authorization`, `WWW-Authenticate`, `Proxy-Authenticate`), bounds body size to 256 KiB, and wraps results in `fenceBrowserReadContent`.

### 3.3 `docs/architecture/permission-decision-tree.md` & `browser-tools-source.test.ts`
- `docs/architecture/permission-decision-tree.md` Line 174 (`Agent browser sites`) and Line 398 (`builtin browser in agent-opened tab`) record the exact rules decided in owner decision 2026-12-17 while keeping decision-tree order and Line 399 unchanged.
- `src/main/browser/__tests__/browser-tools-source.test.ts` permits `Runtime.evaluate` solely inside `src/main/browser/browser-eval.ts` (blocking any other `Runtime.` method and pinning `withGuardedAction` and non-popup guards), while pinning `browser-page-fetch.ts`'s `fetchPublicHttpResponse`, private-network/loopback bans, same-origin redirect pinning, and credential header stripping.

## Stage 4: Code-Mode Browser Tool Consolidation (`browser_search` + `browser_execute`)

**Scope**: The owner approved adding both tools before the v0.16.0 tag on 2026-12-17. The later exposure change remains separate.
- **PR 4a (Additive + Confined Sandbox + Tree)**: Adds `browser_search`, `browser_execute`, the separate confined child-process AST sandbox, source guards, single-path parity tests, code-mode E2E specs, and the coordinated `docs/architecture/permission-decision-tree.md` update while keeping all 19 existing browser tools model-visible and unchanged.
- **PR 4b (Exposure Cutover)**: Flips model tool exposure to `browser_search` + `browser_execute` and migrates existing E2E specs after PR 4a is verified.

### Motivation
- Exposing 19 individual browser tool schemas adds continuous per-turn prompt overhead and forces sequential model round-trips for branching, loops, filtering, and multi-action coordination.
- Consolidating model exposure to two tools (`browser_search` + `browser_execute`) cuts per-turn schema overhead and supports single-turn algorithmic composition (`if`/`for`/filtering/chaining) via a typed stateless `browser` SDK without running caller code inside the main process, without breaking `pageScope`/`withGuardedAction`, and without weakening Ave's single permission decision pipeline.

### 4.1 Model-Facing Tool Surface (2 Tools)
- **`browser_search`** (`BROWSER_TOOL.search`, `category: "read"`, `isReadOnly: () => true`):
  - Local, host-fixed read-only catalog lookup over the browser SDK (`{ query?: string; method?: string }`). Produces zero page, tab, or network effects.
  - Empty arguments return a concise method index; providing `query` or `method` returns exact TypeScript signatures, parameter schemas, return envelope format, security constraints, and usage examples.
- **`browser_execute`** (`BROWSER_TOOL.execute`, outer `category: "read"`):
  - Explicit deny/ask rules and `PreToolUse`/`PostToolUse` hooks apply to `browser_execute`, while `browser_execute` grants zero authority of its own.
  - Accepts `{ code: string }` (max 32,768 chars), with host-derived wall-clock ceiling read from `TOOL_TIMEOUT_POLICY.browserCodeMaxMs` via `resolveHostCeilingMs` (never caller-supplied).
  - Exposes a stateless `browser` SDK namespace covering the 18 underlying browser operations (`tabs`, `tabNew`, `tabClose`, `navigate`, `snapshot`, `readText`, `screenshot`, `wait`, `click`, `type`, `hover`, `drag`, `select`, `scroll`, `upload`, `pressKey`, `eval`, `fetch`), excluding recursive `execute`, `search`, and `batch`.

### 4.2 Confined Child-Process AST Sandbox (`browser-code-sandbox-child-main.ts`, `browser-code-sandbox.ts`, `browser-code-sandbox-process.ts`, `browser-code-sandbox-protocol.ts`)
- **Never runs in the main process**:
  - Built as its own esbuild entrypoint (`"browser-code-sandbox-child": "src/main/browser/browser-code-sandbox-child-main.ts"` in `scripts/lib/main-entry-points.mjs` and listed in `MAIN_BUNDLE_ROOT_FILES` in `scripts/lib/main-bundle-budget.mjs`), following the `browser-capture-stitch-child` and `memory-map-child` architecture.
  - Main-process modules import only the thin process launcher (`browser-code-sandbox-process.ts`) and protocol types/framers (`browser-code-sandbox-protocol.ts`), **never** the AST interpreter module (`browser-code-sandbox.ts`).
- **Mandatory offline OS confinement and Node 24 runtime restrictions**:
  - **macOS** (when `isOfflineHolderConfinementActive()`): `spawnSeatbeltOfflineHolder` (Seatbelt offline profile: zero network, writes confined to private staging temp).
  - **Linux** (when `isOfflineHolderConfinementActive()`): `spawnLinuxOfflineHolder` (bubblewrap offline container: zero network, private staging home/temp).
  - **Windows** (when the MXC container backend is selected/ready): `spawnMxcBundledHolder` (`network: "offline"`, `allowWrite: []`).
  - Without an offline OS holder, `browser_execute` returns `code sandbox unavailable`. The existing browser tools remain available. Both code-mode tools require a human approval surface.
  - Status (owner decision 2026-12-20): without an offline holder, `browser_execute` now runs the interpreter unconfined in a separate process and discloses it in the result, the transcript and the system prompt. The per-action browser tools are no longer model tools; they are the host API behind `browser_execute`, and scripts may make 60 calls within 120 seconds.
  - **Always-on runtime hardening flags on every platform**: `--disallow-code-generation-from-strings`, `--max-old-space-size=64`, and Node 24 `--permission` with `--allow-fs-read` narrowed strictly to the child bundle root (and enclosing `.asar` archive path when packaged) — zero `--allow-fs-write`, zero `--allow-child-process`, zero `--allow-worker`, zero `--allow-addons`, and zero `--allow-wasi`. POSIX OS offline holders additionally grant `posixExecutableReadRoot(process.execPath)` plus the nearest enclosing `package.json` single file (never the checkout directory) when loaded from an unpacked development checkout.
- **Narrow IPC Channel**:
  - `stdio: ["pipe", "pipe", "pipe"]` carrying only length-framed structured JSON messages on `stdin`/`stdout` (`{ method, args }` dispatch requests and plain JSON results, completion, or error frames), with bounded path-scrubbed `stderr` diagnostics wrapped inside the untrusted fence on premature exit.
  - The child entrypoint imports zero Electron, filesystem, network, child-process, worker, or `node:vm` modules.
- **Air-Gapped Pure-TS AST Evaluator (Defense-in-Depth inside the child)**:
  - Stateless per-invocation parser and AST interpreter implemented in pure TypeScript (`browser-code-sandbox.ts`) with **zero** `node:vm`, **zero** `eval`, **zero** `new Function`, **zero** `Runtime.evaluate`, and **zero** new npm dependencies.
  - **Supported JS subset**: top-level `await` and single 0-arg `async () => { ... }` expression entrypoints, `const`/`let`/`var` with array/object destructuring, arrow and regular functions, control flow (`if`/`else`, `switch`, `for`, `for..of`, `for..in`, `while`, `do..while`, `break`, `continue`, `return`, `try`/`catch`/`finally`, `throw`), optional chaining `?.`, nullish coalescing `??`, spread syntax, template literals, and bounded regex literals (pattern length <= 256 with nested-quantifier ReDoS rejection).
  - **Allow-listed pure runtime**: safe `Array`/`String`/`Number`/`Boolean` methods, `Object.keys`/`values`/`entries`/`fromEntries`, `JSON`, `Math`, `URL`, `URLSearchParams`, `Set`, `Map`, `Promise.all`/`allSettled`/`race`, and captured `print`/`console.log`.
  - **Defense-in-depth containment**: Dual AST and runtime block on prototype-chain properties (`__proto__`, `constructor`, `prototype`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__`), zero host globals (`process`, `globalThis`, `window`, `require`, `import`, `Buffer`, `fetch`, `setTimeout`, `eval`, `Function`, `Proxy`, `Reflect`), and plain JSON boundary cloning for all values crossing the channel.
  - **Deterministic resource limits**: `MAX_STEPS = 50_000`, `MAX_CALL_DEPTH = 48`, `MAX_BROWSER_CALLS = 60`, `MAX_COLLECTION_SIZE = 200_000`, `MAX_PRINTS = 100`, host wall-clock timeout paused while awaiting host `executeReplay` approval cards, and immediate child termination on abort or `hostRefused`.

### 4.3 Single Permission Pipeline & Source Guards
- `browser_execute` grants **zero** authority of its own. Every `await browser.<method>(args)` invocation dispatches through `services.executeReplay({ id: `${toolUse.id}:code:${callIndex}`, name: canonicalToolName, input }, replayOpts)` into the exact standalone `runToolInvocation` pipeline (`executeReplay -> executeOne -> runToolInvocation`), preserving admission, deny/ask rules, `PreToolUse`/`PostToolUse` hooks, `Ask-Human` escalation, exact-origin `this-site` grants (`browser_eval` / `browser_fetch`), user-owned surface choice, headless/unattended denial, `pageScope`, `unchangedSinceApproval`, `withGuardedAction`, the dedicated click and type tools’ sensitive-input and irreversible-submit guards, and file-upload picker approval. The page actions described in section 3.1 also apply to `browser.eval`.
- **Un-catchable host refusal**: If any inner `browser.*` dispatch returns `hostRefused: true` (user denial, hook denial, headless denial, exfiltration/policy refusal), the host terminates the child process immediately and aborts the entire `browser_execute` run un-catchably so script `try`/`catch` blocks cannot intercept or retry a refusal.
- **Untrusted output fence & media forwarding**: All script return values and `print()` logs are wrapped inside `fenceBrowserReadContent` (`<browser-content trust="untrusted-web-data">`) so processed page text can never weaken or escape the untrusted fence. Within each `browser_execute`, screenshots run one at a time in dispatch order under the shared 30-call and host time limits. Each capture goes through standalone admission and retains its own time, 32 MP and 10 MiB limits. The child receives metadata only. The host releases the previous image before the next capture and returns only the final capture’s image on `ToolExecutionResult`. Cancellation or host refusal discards queued captures. A timed-out readback keeps its tab locked until it settles. If it is still pending after the one-second grace period, the host ends the script and drops queued captures.
- **Source-guard strengthening (`browser-tools-source.test.ts`)**:
  1. Static bans on `node:vm`, `new Function`, and direct `eval(` across `src/main/browser/` and `src/tools/browser-tools*`.
  2. Static assertion that no main-process code path (all `src/` modules outside `browser-code-sandbox-child-main.ts` and `browser-code-sandbox*.test.ts`) ever imports `browser-code-sandbox.ts`.
  3. Static assertion that `browser-code-sandbox.ts` and `browser-code-sandbox-child-main.ts` never import `electron`, `node:fs`, `node:child_process`, `node:net`, `node:http`, `node:https`, `node:dgram`, `node:tls`, `node:worker_threads`, or `node:vm`.

### 4.4 Rollout (Option B Confirmed)
- **PR 4a**: Land `browser_search`, `browser_execute`, the confined child-process AST sandbox, source guards, single-path parity tests, code-mode E2E specs, and the coordinated `docs/architecture/permission-decision-tree.md` update while keeping all 19 existing browser tools model-visible and unchanged.
- **PR 4b**: Flip model exposure to `browser_search` + `browser_execute` (keeping internal target routing via host-private `AsyncLocalStorage` dispatch gate so `agent-observation-context.ts` tracking stays active while direct model calls to the 18 underlying names are refused) and migrate existing E2E specs after PR 4a is verified.

### 4.5 Stage 4 Verification Plan
- Static checks (`typecheck`, `check:biome`, `check:knip`, `check:import-cycles`, `check:i18n-catalog`, `check:source-text-safe`), full `bun run build`, targeted Vitest (`--maxWorkers=2`, including child-process confinement routing, Node `--permission` enforcement, sandbox prototype/global escape, nested-quantifier ReDoS, step/collection/call caps, un-catchable `hostRefused` child termination, single-path permission parity across modes/hooks/headless/exfiltration/popup/user-owned tabs, and `browser-tools-source.test.ts`), and background Playwright Electron E2E (`--project=background`).

---

## Deferred / Out of Scope
- Native OS-level desktop input / window-server automation outside Ave's browser WebContents (explicitly held / deferred).
