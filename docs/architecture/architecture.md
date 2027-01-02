# Ave Architecture Document

Ave is a comprehensive agent browser; its goals are stated in
[docs/vision/README.md](../vision/README.md). The app is built around one
invariant: the host owns trust, storage, project identity,
and tool execution; plugins and renderer surfaces request capabilities through
explicit contracts.

## System Goals

- Keep project context first-class across chat, memory, insights, work board,
  audit, and tool permissions.
- Let the user work from a desktop app without assuming that the process launch
  directory is the project root.
- Make the default workspace project the fallback when the user has not
  explicitly selected a project.
- Route every tool call through the same permission, audit, and execution path
  regardless of whether the tool is builtin, plugin-provided, or MCP-provided.
- Keep UI extension points powerful but bounded by host-owned APIs.
- Preserve deterministic fallbacks for provider, network, or plugin failures.

## Reference Product Hierarchy

Research for host-agent behavior starts with official documentation and current
shipped behavior of comparable coding-agent host products — CLI and desktop
agent hosts whose scope matches Ave's. Those are the primary comparison set for
agent lifecycle, project handling, interaction, and desktop UX. For the browser
and terminal surfaces, the agent browsers and agent terminals named in
[docs/vision/README.md](../vision/README.md) are primary comparisons too. IDE and
workspace products are secondary references: they may inform generic editor,
filesystem, and multi-root conventions, but they do not override host-agent
evidence. Record when a conclusion is an inference rather than a documented
primary-product contract.

## Layer Map

| Layer | Scope | Primary Responsibilities |
| ----------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| User and desktop shell | Electron windows, tray, titlebar, settings, dialogs | Present the app, collect consent, and keep foreground/background behavior predictable. |
| Renderer app | Chat, Insights, Projects, Work Board, plugin slots | Render state from host APIs, never bypass host policy, and keep app workflows ergonomic. |
| Preload and IPC contracts | `src/preload`, `src/ipc`, shared channel constants | Expose narrow typed APIs from the main process to renderer code. |
| Relay and ingress | Loopback local API and app contract (`src/api`), CLI (`src/cli`), MCP loopback (`src/mcp`), and the main-process transport owners that accept non-renderer requests (`local-api-server.ts`, `conversation-command-port.ts`, the platform and tailnet bridges) | Accept external-origin requests, bind each to a trusted transport actor, and reach host services only through host-owned command entrypoints and the same permission and consent chokepoints as the renderer. These transports are transport-agnostic and hold no Electron runtime import, so the same host services can run under a windowless host process. |
| Host services | conversation loop, memory manager, session store, work board, plugin runtime | Own durable state, project identity, LLM orchestration, plugin lifecycle, and execution policy. |
| Tool execution and governance | Tool registry, executor, permissions, audit, sandbox helpers | Enforce one route for builtin/plugin/MCP tool calls and record decisions. |
| External integrations | LLM providers, MCP servers, marketplace, web auth, local indexers | Connect to outside systems through host-owned adapters and explicit credentials. |

Native image requests use the active transport's count and byte limits. Request
projection and dispatch select the same image set without modifying stored
conversation rows: newly authored input and fresh tool images take priority,
then earlier images fill the remaining budget from newest to oldest. Omitted
history images leave explicit text markers. A fresh tool image that cannot fit
returns a visible delivery error to the model so it can request fewer or smaller
images; a valid tool result cannot silently terminate the conversation because
older images consumed the request budget. Authored image input must fit as a
whole, and malformed image payloads still fail at the boundary. A route whose model
cannot take image input has no image budget: it is not offered image-only tools, each
tool-result image reaches it as a text marker, and authored images are refused.

The [image preparation contract](image-preparation.md) owns local image
decoding, bounded source reads and derived visual copies. `view_image` accepts
smaller output budgets for delivery-error recovery while the active transport
retains ownership of request projection and attachment limits.

## Process Boundaries

[Core ownership and process cutover](core-ownership.md) describes the private
Rust control channel, the Windows configuration and command roles, and
the conditions for transferring live services.

Local document previews use a bounded and killable child. Admission covers reading
and parsing; separate startup and parse deadlines cover the child lifecycle.
The [table preview contract](document-previews.md#table-documents) owns request replacement,
container checks, expansion refusals and bounded display windows.
The [page preview contract](document-previews.md#page-documents) adds presentation outlines
and rendered PDF pages through that same lifecycle.
The [agent document tools](agent-document-tools.md) reuse that parser with bounded
model-context selections and policy-checked, session-bound panel requests.
The [XLSX editing contract](xlsx-skill-editing.md) keeps editing in the agent's
ordinary approved sandbox shell. The document panel is a read-only live view;
the host observes and renders, with no document publication API.

### Agent activity observation

One main-process observation daemon owns bounded, session-bound adapter
lifetimes. Its source interface is deliberately separate from its document
rendering engine. Document, browser and terminal adapters share that daemon.
User document, browser and terminal activity is outside the observation
contract. Browser events and terminal history stay in memory and create no
observation files. Document journals retain their existing private process
directories. Neither source becomes transcript content, telemetry,
remote-surface events or provider input.

The [shared schema](../../src/shared/agent-observation.ts) defines canonical
event and acknowledgement shapes; the [daemon](../../src/observation/daemon.ts)
owns delivery. [Browser control](#browser-control-and-tab-lifetime) and the
[permission policy](permission-policy-design.md#shared-browser-control-and-effects)
own command authority and its invalidation.

Every event has `source: "document" | "browser" | "terminal"`,
`actor: "agent"`, host-derived `sessionId`, `target: { id, path }`, monotonically
increasing target-local `seq`, `kind`, `before`, `after`, and `ts` (epoch
milliseconds). Document kinds are `element`, `snapshot`, and `status`.
An element names a cell by sheet name and absolute row/column, a text line
by one-based line number, a paragraph/run by zero-based indices, or a slide
shape by zero-based slide index and shape ID. It carries bounded display
strings in `before`/`after`.
Journal cells are explicitly advisory until reconciliation; native line diffs
and structured document diffs come from a verified save. A snapshot replaces
the bounded rendered table and its recalculation signal, text document, or page
document. A status carries a stable localized code without document contents.
The daemon, not a journal, engine or renderer, supplies actor, session, target
identity, sequence and timestamp.

Browser events reuse that envelope and the private observation channel. An
`action` has `before: null` and bounded metadata in `after`: action, main-issued
tab handle, optional embedded renderer slot, URL, title, and an optional element
description or download state. Browser actions cover navigation, clicks,
typing, tab open/close/switch, downloads, hover, drag, selection, scroll, upload
and supported keys. A browser session has one opaque target identity with
`target.path: "browser"` and required host-derived `target.hostSessionId`.
Document targets retain their existing shape. The hosting identity accompanies
actions and statuses so initial errors or resynchronization can reach the right
panel. The URL is metadata, never a path or authority supplied by a renderer.
Browser statuses report observation errors, delivery resynchronization or
session clearing. These are command receipts, so the
browser adapter needs no document parser or additional rendering engine.

Browser attribution starts only inside the host's model-turn context and an
already authorized tool invocation. Page effects require the exact actor's
active control lease and original live guest; authorized tab switching and
closing may refer to the agent-owned tab's durable identity. A completed close
can describe the original guest after destruction. Failed or cancelled
commands, guest replacement and recognized human takeover supply no successful
action event. Navigation metadata comes from command completion, not general
page navigation or title listeners. User page events are never an observation
source, including in the tab the agent uses. UI/plugin tool origins and
renderer-supplied session metadata cannot create agent provenance. A live
sub-agent routes delivery through its nearest hosted ancestor while events
retain the actual acting session. That validated host binding survives the end
of the child run; session end or loss of window/frame ownership releases it.
Browser live targets end with their acting model turn, even when the conversation
continues. Each new turn retires the prior browser target and its download
listeners before publishing a new target. Turn ownership is tracked independently
of renderer view subscriptions, so releasing a view cannot skip control cleanup.
The existing native input correlation limit still applies: a human click
indistinguishable from an armed agent click cannot
be separately identified. Observation does not strengthen that source proof.

The browser observer retains no typed or selected values, supported-key
operands, cookies, browser storage, arbitrary page text, snapshots or
screenshots. The live preview below is transient display, not retention. Permitted page metadata is limited to the title and bounded
role/name fields from references already available to the agent; it authorizes
no other page-content extraction.
Typing targets omit names as well as values, and credential
field descriptions are redacted. URL metadata omits embedded credentials, query strings
and fragments before entering delivery or retention buffers. Observation
does not copy ordinary browser history or download destinations.

Download admission uses the existing Save-admitted callback and only an
active command receipt for the exact guest, actor and current control lease.
Recognized takeover, caller cancellation and unrelated guests cannot supply
that receipt. The item's URL chain must also match the approved navigation URL
or resolved clicked-link destination from that command. This expected URL is
ephemeral attribution evidence, not retained event data. Click-initiated
downloads also require the native item's user-gesture flag; explicit navigation
and tab opening need no such flag. Unproved button or script downloads and
downloads arriving after the command are excluded. Only state transitions are
retained: started, completed, cancelled or interrupted.
Filenames, destination paths and file contents are omitted. The original
admitted item may complete after the command. Completion listeners end with
the item, acting model turn, session, owning frame/window or observation runtime. Listener-capacity
overload emits resynchronization without interrupting the native download or
throwing through its Save callback. Observation adds no download approval or
automatic open behavior.

A single window-level layer shows one floating card for each agent-used hidden
browser tab, with its title, child title when available, and activity strip.
The picture uses a fixed 16:9 thumbnail box, about 240×135px, and crops the frame
to its top-left with object-fit cover. Its live badge sits inside the picture.
Below 480px window width the card becomes a favicon/title chip. The padded,
inset bottom-right stack occupies no layout space, reserves visible composer,
approval and question surfaces, and sits below decisions in the canvas stacking
context. Its bounds come from the visible pane body below the actual pane
header and end above measured composer, approval and question rectangles; no
header-height estimate is used. Dragging stays in those measured bounds. The
stack never scrolls: newest tabs retain full pictures, older tabs collapse into
chips, and a +N chip opens the first hidden tab if individual chips cannot fit.
Only full pictures subscribe to live frames.
Click or Enter opens the
original tab through workspace routing, including a retained surface without
an assigned pane; a closed tab does nothing. Delete or × dismisses the card
for its host-issued acting-turn observation binding. Same-turn actions keep it
hidden; actual tab activation or a subsequent turn's first use re-arms it.
Position and dismissal are memory-only; the composer has no browser preview row.
Browser panes hidden by the
group layout and conversation tabs in a closed panel or behind another panel
tab qualify; merely unfocused visible panes do not. It is bound
to the exact main-issued tab handle and observation target of the latest agent
action for that renderer tab, and never falls back to another tab. Main admits
only a tab that the acting session leases or owns, or whose owner's direct
parent it is (the same ownership rule that admits tab switch and close events; a
grandparent or sibling session is refused), that is not paused by the user, and
on which that session ran a command within the last 30 seconds. Recognized user
input, address-bar navigation and Stop pause an agent-owned tab; the agent's own
cross-origin navigation does not. User takeover, user navigation, idleness,
model-turn completion/interruption/error, session end and window or frame loss stop it. It reuses the guest's existing in-
process debugger session through Chromium's screencast: it never attaches a
debugger and opens no remote debugging port. Frames are JPEG, at most 640x400,
including the first compositor frame of a static page, and at most four forwarded per second with one
unrendered frame in flight. Main acknowledges every Chromium frame on receipt,
independently of renderer delivery. The screencast is re-armed on each main-
frame commit and after two seconds without a frame while Chromium reports the
page visible; a hidden page is not re-armed until it is visible again. Only a
frame within 1.5 seconds of a commit is decoded: a uniform one keeps the
previous frame, marked as updating; later uniform frames render. A forwarded
frame the renderer never reports painted stops blocking delivery after two
seconds. Closing the page session rejects pending preview commands, including a
stop in progress, at once with a closed error. A transient empty URL during a
cross-site commit is not a close. Frames use a separate private push channel
beside the observation stream and never enter the daemon, its queues, event
history, transcripts or files. The renderer keeps only the newest frame for a
preview element while that element is shown, intersecting both the window and
its clipping ancestors. Losing that visibility stops the screencast, drops its
frame and releases hidden-guest painting. A mounted panel that is hidden, has
no size, is outside the viewport or sits in a hidden document stops the preview
and drops its frame. Only while an agent-driven picture is shown,
an embedded guest keeps painting with zero opacity, clipping, no pointer events,
and aria-hidden and inert attributes. Otherwise hidden guests use visibility
hidden. Revealing the pane or ending observation restores the normal
attributes. Independent native pages retain the compositor connection described
under [browser control and tab lifetime](#browser-control-and-tab-lifetime).
The agent's typing tools already refuse password, card and one-time
code fields, so the preview adds no secret-input display path.

The document adapter starts an exact target, accepts a rendered snapshot and
agent mutation evidence, reconciles a settled save, and disposes all watches,
timers and pending work. A replaceable `DocumentObservationEngine` accepts
already admitted bytes, a format and selection index, and a host-derived session
context. It returns a bounded table, text or page document under cancellation
and releases its session-owned resources when observation ends. The optional
[document conversion engine](document-observation-engine.md) renders page
documents and recalculates temporary workbook copies. Its installation,
verification, offline confinement and warm session queue are separate from
source attribution and the event transport. Engine absence deterministically
selects the existing bounded readers; a format needing the engine reports
`engine-unavailable`. Parse, integrity, confinement and contract errors remain
errors rather than selecting that fallback. Text decoding retains the existing
UTF-8 preview's 2,000,000-byte and 5,000-line ceilings and rejects binary content.

Full default text/code reads can bind observation through the same private
preview read contract and rendered acknowledgement as tables. Selected line
windows, inline snippets and images retain ordinary viewing without observation.
The initial content and digest come from the same admitted bytes. Page documents
use the same admission and acknowledgement path; paragraph/run and slide-shape
diffs come from bounded structured representations of verified before/after
bytes. Rendering a page does not itself create an activity event.
Observed text reads retain only the newest request owner for each actual frame
and canonical path. A late replaced read cannot register or release the newer
view. There are at most 16 current request-owner keys; cancellation still waits
for a filesystem operation already in progress to return.

Scope comes from successful agent `open_document` acknowledgements, bound to
their existing live session/window/main-frame receipt, and exact native
mutation targets known in the current agent turn. Successful native mutations
retain at most 16 exact target identities until that turn ends, even when a
view has not opened yet. No contents are captured for that admission metadata;
watching starts only once a same-session view supplies a rendered baseline.
Turn completion removes this temporary scope, while agent-opened panels retain
their own view lifetime. An ordinary user preview is
only a rendered baseline: it creates no filesystem watch. If an authorized
agent later changes that exact file, it can become an observed target. There
is no workspace enumeration or recursive watch. Target admission requires a
host model-turn context and a successfully authorized tool invocation;
renderer metadata and UI/plugin tool origins cannot create that context.
Watching a parent directory only filters the exact basename so replacement
renames remain observable; it never reads sibling contents.

For an agent document open, the existing tab-selection receipt and a host-accepted
initial rendered-view acknowledgement must both arrive before `open_document`
completes. Either may arrive first; a still-live matching rendered baseline can
satisfy readiness immediately. The original document-open deadline, frame,
session and cancellation guards remain in force. This prevents an immediate
following edit from outrunning baseline admission. Pending agent-open marks
without a parsed view expire within the existing reader startup, parse and busy
retry budgets. Files without a rendered baseline are never watched or read by
the observer merely because a tool named them.

Optional engine preparation verifies the installed payload and starts its
session runtime through the bounded conversion queue under the tool's
cancellation signal. The session instance's readiness probe and required importer
registration complete before the panel request's acknowledgement window starts. Preparation
reads no source document bytes and creates no observation target or filesystem
watch. Native conversion and the existing bounded output reader retain their
own cancellable process budgets.

Filesystem notifications are wakeups, not writer identity. Native mutations
provide their exact intended post-image; the skill provides a tool-bound
journal completion digest. A displayed agent delta requires a matching
pre-image digest rooted in the last acknowledged rendered snapshot and a
matching stable post-image. Consecutive admitted mutations may extend an
unbroken before/after digest chain while a prior snapshot awaits rendering;
they do not advance the rendered comparison baseline. Any gap in that chain
requires reload. Mere temporal overlap with an agent tool is insufficient.
Unattributed or conflicting saves must not be recorded as agent changes.
The adapter debounces notifications for 80 ms, requires two equal descriptor
size/mtime observations 40 ms apart, retries a transient rename for at most
eight settle attempts, and computes the element diff against the last
acknowledged rendered snapshot. A prior user save therefore cannot be folded
into an attributed agent delta.

An agent shell's existing isolated sandbox HOME is its action directory.
`AVE_DOCUMENT_JOURNAL` names only the host-selected
`<HOME>/document-observation/journal.jsonl`; host registration binds this
directory to one admitted tool call, turn and session. The skill appends UTF-8
JSON Lines with version `1`: `begin` has `editId`, canonical `target`, and
`beforeHash`; `cell` has `editId`, `sheet`, A1 `cell`, `before`, and `after`;
`commit` has `editId` and `afterHash`. Hashes are lowercase SHA-256 hex.
The same `begin`/`commit` pair can reconcile an admitted table or page target;
provisional `cell` records apply only to table views. Page paragraph/run and
shape changes come from the verified saved package, never from journal text.
The journal is capped at 2 MiB per invocation, 16 KiB per line, 500 cell
records per edit, and 2,000 display characters per value. The reader reads at
most 64 KiB per poll, retains an incomplete final line until its newline,
and refuses truncation, replacement, links, malformed records and paths
outside the registered action directory. A journal target can match only a
host-known target or an already rendered exact file in that same session;
it creates no general file-read authority.

Journal cells are provisional display data. They never supply document bytes
to the host or authorize a write. A verified save discards the provisional
overlay and renders the actual parsed file, including when journal cell text
disagrees. Failed, cancelled or unverifiable edits clear overlays and require
a reload rather than keeping a draft as file truth. The skill retains its
existing size ceiling, refusal rules, backup and atomic replacement; the host
has no edit IPC, staging publisher, workbook transaction or write token.

Each daemon has at most 16 active targets across document views, browser
sessions and terminal subscriptions, 256 queued events and 1 MiB of queued
metadata per target. A document open at that shared limit answers `busy` and
leaves no view owner behind. It sends
batches of at most 32 events with at most 64 unacknowledged events per target.
Repeated pending document elements coalesce by address; document overload produces a
resynchronization status and a fresh verified snapshot, never an unbounded
replay. Snapshot payloads retain the existing 4 MiB preview cap. Browser
metadata is bounded to 2,048 characters per URL and
256 characters per display string. The browser renderer retains at most 64
events per session to support the current strip, within the same 16-session
limit. This adds no activity-history interface. Delivery overload reports
resynchronization instead of replaying an unbounded history. Browser events
are acknowledged after bounded local consumption and need no document
baseline. Document renderer acknowledgements advance the rendered baseline
only for the matching snapshot sequence; a delivered snapshot is not assumed
rendered. Releasing a view, changing its session, navigating or destroying
its frame, closing or hiding the panel, ending a journal invocation or
shutting down disposes the corresponding capabilities and bounded buffers. A
closed or hidden panel may stay mounted for a retained side chat or browser
tab; its document views keep their sheet, scroll and page position but hold no
subscription, and showing the panel again reads a fresh baseline. No
observation survives a host restart. Ending or clearing a browser session
releases its receipt, download listeners and delivery buffers and clears its
renderer history through a content-free, daemon-sequenced terminal status.
Clear-delivery failure still releases all host buffers and listeners;
session-end and shutdown cleanup report collected failures as an
`AggregateError`. Ending a root conversation also clears its descendants
through the existing session-permission lifetime boundary. Browser
observations stay only in memory; they are not persisted with ordinary browser
bookmarks or history.

Command blocks are admitted through the host's authorized model-turn invocation
context. The shell invocation owns the execution plan and publishes the route,
working directory, exit state and bounded output. Terminal pane commands use
the host's control lease and disclose only the approved command's output for
that pane chat turn. The operating system must show the shell alone on its
terminal before Enter. On macOS the final check also refuses another process
holding the terminal device open.

Every write that reaches the terminal from its view counts as user input.
The one exemption is a write that is exactly one emulator reply to a query
the terminal's own programs sent in their output: device attributes, status,
cursor position, mode reports, colour queries, and focus reports while focus
reporting is on. The reply must match its exact form, answer one outstanding
query, and arrive within 2 seconds of that query, as its own write (xterm.js
sends each reply separately). At most 16 queries are outstanding. A reply shape
alone proves nothing, because the user can type or paste one, and the line
editor runs any keys inside it; a late, unsolicited or batched reply therefore
counts as user input.
Terminal events use the same envelope with `source: "terminal"`. A `snapshot`
replaces the session's bounded `commands` list; `status` carries
`observation-error` or `resync-required`. Each command includes its host-issued
identity, turn/tool identity, command line, directory, start time, duration,
running/completed/failed/cancelled/interrupted/not-run state, known exit code or `null`,
bounded output tail and truncation flag, chosen sandbox mode and egress
decisions.
The invocation issues one shell selection from its admitted native or disposable
route. The approval card, command block and tool row use the same label for
that selection. The observation lease binds the selection at creation and requires an
outcome at settlement. A `not-run` outcome carries a typed refusal or cancellation
reason alongside the issued selection. A `ran` outcome records a handoff and
carries any reported exit code, timeout or known signal. Without an exit
report, the block shows “exit unknown”.

| Not-run producer | Evidence before command handoff |
| --- | --- |
| [Shell process outcome](../../src/tools/shell-tools.ts#L196) | Spawn failed or returned no child PID. |
| [Host process outcome](../../src/tools/shell-tools.ts#L203) | The host control channel did not grant execution to the prelude. |
| [Bash interactive preflight](../../src/tools/shell-tools.ts#L1889) | Preflight refused the command before launch. |
| [Windows contained Bash](../../src/tools/shell-tools.ts#L2070) | The host refused an unsupported route before spawning. |
| [Broker shell failure](../../src/tools/shell-tools.ts#L2288) | The shell request was never successfully written to the broker. |
| [Background host shell](../../src/tools/shell-tools.ts#L2515) | The prelude closed without granting execution. |
| [Checked shell result](../../src/tools/shell-tools.ts#L2594) | The attempt failed before observation opened. Every local launch opens observation before spawn. |
| [POSIX container completion](../../src/tools/shell-tools.ts#L2942) | The Linux launcher reported a start refusal. On macOS, the host had sent no grant when the supervisor reported rejection, lost its channel before readiness, or confirmed cancellation. |
| [POSIX container unwind](../../src/tools/shell-tools.ts#L2997) | An error or cancellation occurred before a child PID was obtained. |
| [Foreground Bash spawn](../../src/tools/shell-tools.ts#L3298) | The spawn call threw. |
| [Windows container unwind](../../src/tools/shell-tools.ts#L4976) | An error or cancellation occurred before a launcher PID was obtained. |
| [Foreground PowerShell spawn](../../src/tools/shell-tools.ts#L5199) | The spawn call threw. |
| [Invocation refusal](../../src/tools/invocation-runner.ts#L546) | Admission denied or cancelled the invocation before execution. |

A command that never started after handoff can show “exit unknown” because
the host cannot prove non-start after losing the channel.

Bash publishes the next working directory after a successful foreground
command changes the session directory. The block
continues to show the directory where the command started.

A local user can open an ended shell block in a fresh manual terminal at the
block's starting directory. The terminal view uses its existing paste path
at the first prompt and leaves execution to the user. Command and directory
text must survive observation redaction and length limits intact. A multiline
draft requires bracketed paste. The terminal starts without any agent lease
or approval transferred from the invocation.

Commands, directories, output and decision details pass through the existing
credential-redaction rules before retention or delivery. Split output cannot
bypass masking; raw pending fragments are bounded independently of the
redacted display tail. Internal observation contract failures remain visible.
The shared shapes and limits live in
[`agent-observation.ts`](../../src/shared/agent-observation.ts). A terminal
target identifies one conversation's read-only subscription; its `path` is the
non-filesystem label `terminal-activity`. Snapshots and statuses have `before: null`.
Output removes control-string payloads and applies bounded current-line carriage
return and backspace rewrites before masking. Broker-side omissions also set the
truncation flag, even when the supplied suffix fits the local tail.

`TERMINAL_OBSERVATION_LIMITS` bounds retention to 16 sessions, 32 commands per
session, 4,096 output characters and 16 decisions per command, with at most
8,192 pending output characters and an 80 ms delivery coalescing interval.
Completed history is evicted before active work; exhausted active capacity
fails explicitly. A lease follows its admitted process beyond a
foreground-to-background handoff. Completion follows process exit. Ending the
conversation or shutting down releases the corresponding leases and buffers.
Terminal observation stays in memory. At boot, an
orphaned background shell's native marker links its cleanup outcome to the
saved shell handle. Recovery updates that tool result to interrupted when the
owning app has exited. It records whether native exit was confirmed and keeps
the marker when exit remains unverified.
Releasing a panel revokes delivery and its queued snapshots; bounded same-session
command history remains available on reopening until eviction or conversation
deletion. User-input revocation leaves an `interrupted` entry containing only
previously redacted output, with an unknown exit code and no later updates.

Shell egress decisions bind the private invocation token to that command.
A terminal token belongs to its whole shell, including earlier background
descendants: decisions captured during an admitted command are explicitly
marked `terminal-session`, not claimed as per-process command causation.
User-input revocation removes that binding before human activity can be
captured, and a terminal token is never bound for an incarnation that has
received user input. The brokered shell transport currently supplies output only on
completion or an existing task read; its commands declare
`outputAvailability: "on-completion"`. Observation neither invents a live
stream nor adds polling that consumes the task's read cursor.
A checked shell execution whose result is released only after repository
revalidation keeps the same quarantine in observation. Its command is admitted
as `on-completion` with held output: output is masked and bounded but enters
no snapshot until the validated result is released. A refused result discards
it, and the entry keeps only command metadata and exit state.

Private observation push and acknowledgement IPC require the same registered
app-window main-frame identity as preview reads: a live registered window,
its actual main frame and default session, rechecked at delivery. Webviews,
plugin partitions, subframes and unregistered contents are refused regardless
of URL. The existing acknowledgement channel also accepts
`{ action: "subscribe-terminal", sessionId }`, checked against the caller's
current conversation/window binding. It returns a host-issued read-only target
identity; the initial and subsequent snapshots use the existing observation
push channel. Rendered/release acknowledgements name that identity, session
and sequence. Renderers ignore older sequences for that target/session;
acknowledgements cannot exceed the latest sequence actually delivered by the
daemon, and repeated older acknowledgements do not move its baseline backward.
No request accepts a document path, script or write payload.
The panel offers no edit affordance or save action. Agent editing retains
the ordinary tool approval path; observation grants no permission and prompts
for no user modification confirmation. Observation adds no confirmation to
any user action.

File/code, table and page viewers share one compact header: format icon, bold
basename, muted monospaced parent path and right-aligned icon-only actions.
The displayed path is workspace-relative when available, otherwise compacted;
it truncates with ellipsis while its title exposes the complete path. Open in
the default application, copy and applicable reload actions have localized
accessible labels. There is no separate path box, file-kind badge or source row.

A single live strip beneath the relevant viewer chrome appears only for
authenticated agent observation activity or its error/resynchronization state.
For documents it reports editing or edited, the latest element change summary
and recency. The current
element has an outline and a small Ave tag; earlier changes retain a faint tint.
These marks use one theme color with light and dark variants. A compact footer
owns format, selected sheet/page or line count, recalculation status and
truncation notices. Idle user-only previews have no live strip. Localized
observation errors occupy that same slot rather than creating additional status rows.
Browser panels use the same compact activity treatment for the latest agent
action, safe URL, element description or download state and recency. User-only
browsing has no observation strip. Closing or switching tabs is an agent event
only when the admitted agent command performs it; user chrome does not emit
activity.
Browser control state and Stop/Resume stay in a persistent toolbar of fixed
height. A compact observation slot of fixed height is reserved from mount and
remains transparent until authenticated activity or errors render the strip.
Control changes and the first observation keep the guest viewport in place
during native input; user-only previews show no agent label or stripe.

Conversation-owned isolated commands render inline with command, directory,
status, known exit code and collapsible bounded output, using an isolated badge
and color band. They reuse the existing authenticated session observation
subscription and rendering contract; there is no separate isolated side-work
surface. Hidden/unmounted conversation views release their subscriptions without
ending the conversation's PTY. Reopening subscribes afresh to bounded same-session
history. Current target/session and sequence checks reject stale events;
observation errors remain visible. Host shells are excluded from this subscription,
including startup, user commands and scrollback. Explicit user-selected host block
attachments are a separate untrusted-context path defined by the
[terminal policy](permission-policy-design.md#commands-typed-into-a-workspace-terminal).

Every open in the OS default application runs one sequence,
`openVerifiedExternalFile` in `src/main/external-open-target.ts`. It walks the
link chain with lstat and readlink only, refusing UNC and device hops before
any realpath. It also refuses a link target with a `..` segment, because the OS
resolves that against physical parents. It then resolves the target, applies the
sensitive-path floor and the allowed-extension list
(`src/shared/preview-external-open.ts`) to both the requested name and the
target, and requires a regular file with no POSIX execute bit. The whole
judgement runs again on a fresh resolution immediately before the open, so the
file that is opened is the one every check judged. Each caller adds only its
own authority:

- `attach.openExternal` serves both the attachment picker or drop path, which
  uses its picker allowlist, and the preview's default-application icon, which
  uses bounded, frame-bound read receipts from successful preview reads that add
  no paths to the attachment allowlist. Both now meet the same allowed-extension
  and execute-bit refusals;
- the folder view's `workspace.openPath` uses project containment: the target
  must lie inside the registered project root it names. It refuses a path with a
  `.` or `..` segment (`invalid-request`) before any lstat or realpath, so the
  checks and the open cannot resolve different files.

Every caller requires the registered main-frame identity, checked again before
the open. The folder view's open also requires a user gesture
(`user-keyboard-required` otherwise). This is a user action: it emits
no agent observation and grants no document write authority.

"Open in editor" (`workspace.openInEditor`, offered by the folder view's
viewer header and by the file rows of the folder view and the side panel's
tree) hands a project file to the editor command the user set in
`documents.editorCommand`. It passes the same admission as
`workspace.openPath` and runs the same sequence with a different hand-off: a
text editor reads a file as text, so the allowed-extension list and the
execute-bit refusal do not apply, while the link-chain walk, the sensitive-path
floor, project containment, the regular-file requirement and the second
resolution all do. Main splits the command into a program and arguments
(blanks separate, quotes group, nothing else is special), fills `{file}` and
`{line}` in afterwards as whole arguments using the verified real path, and
starts the program directly, never through a shell, detached and without the
app's own environment variables. The program is an absolute path or a bare name
found in an absolute `PATH` folder; a relative program is refused
(`invalid-command`), because it would resolve against the app's working
folder. With no command set the answer is `not-configured`, and the renderer
shows that sentence with a button that opens the setting. The command is
written only through `settings.update` from the settings screen; the settings
file is on the sensitive floor, so no tool can write it.

"Edit" in the folder view's viewer header edits a project file's text in the
app (`workspace.readForEdit`, `workspace.saveEdit`). Both calls pass the
admission of `workspace.openPath` and the same twice-resolved target; the last
step reads or replaces the file in main instead of starting a program. They are
the person's own actions: no tool, no approval card and no node in the
permission tree. The save also passes the write guard (sensitive floor and
project scope) on the verified real path.

- **What is editable.** Main reads the file and refuses one a text box cannot
  give back byte for byte: over 1 MiB (`too-large`), not valid UTF-8 or
  containing NUL (`not-text`), more than one line-ending style
  (`mixed-line-endings`), or a link, a file with a second hard link or a
  special file (`not-editable`). The viewer shows the reason and the person's
  editor takes the file. See [`editable-text.ts`](../../src/shared/editable-text.ts).
- **What is saved.** The renderer holds the text with `\n` line breaks and the
  hash of the bytes it was read at. On save main reads the file again, refuses
  with `changed` when the hash differs (nothing is written, the draft stays),
  and otherwise writes the text in the file's own line ending and byte order
  mark through a staged file and a rename, keeping the file's mode. The hash,
  the sender and the project grant are judged again immediately before the
  rename, which is attempted once; the instant between that check and the
  rename is the one window the platform leaves open.
- **Checkpoints.** The save runs inside the code checkpoints' exclusive
  section, so it never lands between a tool's capture and its write. Its effect
  on the ledger is described in [code rewind](../design/code-rewind.md).
- **Drafts.** Unsaved text is kept per path for the life of the window, so
  choosing another file does not drop it. Saving or discarding ends it; neither
  asks first. While a save is on its way the text is locked, also after
  leaving the file and coming back, so its answer never ends a newer draft.

Three host-only stores sit behind these surfaces:

- **Stored write diffs.** The diff of each file write is kept under
  `AVE_HOME/diff-cache/<session>/` for the person's diff cards and read only by
  main. It holds lines of the changed files, so the directory is on the
  sensitive floor and admission-denied for every tool, read and write, in every
  mode, like the credential stores.
- **Key-extension files.** A `.pem` or `.key` name is opened to see whether it
  holds a private key only inside a project (the default project, the
  additional directories and the folders live conversations work in) or when
  it is a file the person picked, dropped or pasted, for as long as that
  attachment is held. It is read through one handle, up to 1 MiB, opened
  without following a link in its last name where the platform can refuse one
  (Windows cannot). Anywhere else, and whenever the file is a link, a
  special file, unreadable or longer than what was read, the name alone makes
  it sensitive, whatever format its first bytes announce: an archive's stored
  entries hold plain text. A folder under such a name is not a key. That
  fail-closed answer is the agent's: its reads ask. What the person does
  themselves (the folder view's listing and viewer, a dropped attachment,
  opening the file in another program) hides or refuses only a file that was seen to
  hold a private-key header, so a large presentation document stays listed,
  attachable and openable. Bytes that reach the model are still the agent's
  read: an attached image's bytes become part of the message, so the bytes
  read are themselves judged for the agent before they leave. Where the host
  may not look inside, the name decides for the person too. Name and location
  rules (`.ssh`, `.gnupg`, the Ave home's `secrets/`, a key-extension name) are
  judged on a path, but the bytes come from the file the handle opened, and a
  folder or the last name may lead elsewhere just while it is opened. So after
  the read, with the handle still open, the judged path is resolved again: it
  must resolve to itself and name that very regular file (same device and file
  number), or the bytes are refused (`changed` for an attached image,
  `unknown` key evidence). This runs on every platform and is the only guard
  where the open follows a link in the last name (Windows). It is two lookups,
  because Node cannot name an open handle's path on macOS or Windows, so a path
  switched to another file and back between them is not seen; nor is a hard
  link that stays in an unprotected folder. The same check binds these other
  host reads to the path they judged: a previewed file or document the agent
  then observes, and the agent's `read_file`, `read_document` and
  `view_image`, which read the real path they judged (`read_file` makes every
  pass over the text through one handle), and `grep_files`. Ripgrep's search
  of the tree only names the files that match; each is judged on its real
  path, which must lie under the searched root's, read by the host through one
  bound handle, and searched again by ripgrep on those bytes alone, decoded
  and held back as binary as in a file it reads itself, so every line, count
  and match shown comes from them. Reads that need no such binding: a
  windowed preview, which only the person sees; the edit tools, which return
  no file text and accept only bytes whose hash matches a bound `read_file`
  or the tool's own last write; the current side of a turn-change excerpt,
  compared with the hash its change recorded; a document the agent observes
  after its own change, compared with that change's hash; a plain file
  mention, which sends only the path for the agent's own `read_file`. Not
  bound: the earlier side of a turn-change excerpt, captured by path just
  before the agent's write and checked afterwards only against the hash it
  was stored with; and the names `list_files` and `glob_files` find by
  walking folders, since Node cannot open a name relative to an open folder. For an agent tool, the rules judged when it
  runs are the admission and directory ones; the other secret-file rules are
  decided before the call, by the permission tree.
- **Clipboard images.** A pasted image is written to a per-profile private
  directory together with a receipt of the file's identity. Release and the
  start sweep delete only a file a receipt names and whose identity still
  matches, taken under a fresh name first. Anything else found there is kept:
  a hard link gives it its name back, and where none can be made it stays whole
  under the fresh name; it is never moved back over its old name. A directory
  without a receipt is left alone whatever it is called.

`folder` is an instance view and a main-surface kind. A folder surface belongs
to one project, is saved in the v2 main layout with its folder and selection,
and is neither an agent tool surface nor movable to a side panel. Its listing
(`workspace.listDir`) hides sensitive entries, links included, and counts them.
It never resolves through a link: a link is outside when its target is a network
or device path, has a `..` segment, leaves the root as spelled (compared without
NFC folding), or passes through another link.

### Host runtime and subprocesses

Host service bootstrap accepts `BootHost` (`src/boot/host-runtime.ts`) for
user-data and resource paths, packaged mode, encryption, network fetches, and
shutdown. Desktop capabilities are optional and required explicitly by
operations that present UI.

The native entrypoint, `src/headless.ts`, runs under standalone Node; its emitted
dependency graph excludes desktop runtime imports. `--exec` and `--set-secret`
construct the ordinary host service graph without a window or renderer; `--serve` keeps
that host available through the authenticated Local API and any explicitly
configured Tailnet surface. Desktop event bridges have no subscription when
their surface is absent. Approval availability is a host capability separate
from the routine `headless` tool-scope flag. A native `--exec` turn carries a
host-issued unattended turn authority that selects the routine policy lane for
that turn alone, so its asks settle as reviewer decisions or structured denials
the model sees. A turn without that authority on a host with nobody to ask gets
the same denial with its cause and goes on; UI-only HostApi calls fail before consuming proposal
state. The
[native host guide](../guides/native-server.md) owns launcher, profile, key-file,
and Linux artifact instructions.

Over one service graph, `startCore` owns the `ConversationSurfaceRuntime` and
`ConversationCommandPort` of every host. Attached clients share the active main conversation,
command arbitration, and ordered event source. Each transport retains its actor,
authorization, and projection boundary; attaching clients does not create
independent concurrent conversation loops. Configured Tailnet surfaces,
including Web, support bounded canonical replay in memory; Local API event
streams remain live-only. The
[surface protocol](multisurface-conversation-runtime.md) owns these contracts.

The desktop still embeds its own host runtime. Its UI has not been converted
into a detached client of `--serve`; desktop shutdown or fatal host-process
failure ends that embedded runtime. A separately launched native host has its
own process lifetime. Shared command and event contracts do not provide desktop
reattachment or survival of a fatal desktop process failure.

Foreground shell execution shares the output collector, timeout input schema,
and deadline/cancellation owner in `src/tools/shell-tools.ts`. Timer conversion
is owned by `resolveShellTimeoutMs` in `src/shared/tool-timeout-policy.ts`, which
the executor ceiling also references. Time under a card never counts as
working time. Where the person's setting closes an unanswered card after some
minutes (`permissions.unansweredCardCloseMinutes`), a command waits for answers
at most 15 minutes in all; after that it asks nothing more and works on to its
own limit, and where a person can be asked the container's own limit stands
those 15 minutes behind it. Where cards never close, which is the default, a
command's question has no end of its own either, and the container is started
with the longest limit a timer can hold. The command's clock takes the setting
when the command starts. Cancellation
terminates the managed child tree. An interrupted foreground call settles after
requesting that termination
and releasing its output pipe ends, even if a descendant keeps an inherited
pipe open. Ordinary completion still drains stdout and stderr through closure;
sandbox cleanup waits for confirmed root termination. Output display keeps a
bounded prefix. Foreground capture also retains the original stdout/stderr bytes
in observed event order in a session artifact owned by `MemoryManager`.

The native headless workload-broker route keeps the Ave controller, encrypted
provider secret and controller logs on the host. At boot, the host binds an
owner-only Unix socket and capability file to one exact running Docker `main`
container. While that route is active, builtin Bash and the canonical file tools
can reach the task only through the broker; transport, binding, expiry and grant
failures never select a local shell or filesystem path. Normal authorization,
reviewer and audit processing still run before the host issues a one-shot grant.
The broker owns Docker identity revalidation, operation deadlines,
cancellation, cgroup-v2 OOM evidence and terminal cleanup receipts. The
[permission policy](permission-policy-design.md#host-native-workload-broker)
defines the full route and lifecycle contract.

Each foreground capture artifact is limited to 5,000,000 bytes. Retained captures
plus active reservations are limited to 20,000,000 bytes per session. Capture
reserves the full artifact allowance before it starts and releases unused
reservation when it settles; retained files count after reload, so concurrent
captures within the host process cannot overbook the session. Separate processes
concurrently writing the same session are outside this ownership contract.
Small outputs remain in the existing preview without reserving an artifact.

Pending disk buffers are bounded at 262,144 bytes (256 KiB). Backpressure pauses
both child streams until the queue drains. A single excessive chunk, quota
exhaustion, storage failure, or interruption produces an explicit `partial` or
`unavailable` capture; the command pipes continue draining when capture cannot
continue. A capture becomes `complete` only after accepted writes and metadata
publication finish. Partial captures expose only retained content; unavailable
captures have no recoverable artifact. Capture status does not replace the shell
exit code, signal, timeout, cancellation, or process cleanup result.

The host derives private artifact locations from validated session/tool identity
and an opaque capture ID. Reads validate ownership, metadata, and content hashes;
symlink traversal is rejected. Transcript saves retain capture references from
current messages and checkpoints and remove only verified, unreferenced captures.
In-flight captures remain reserved; published captures remain pinned until a
session or checkpoint save commits their reference or their invocation abandons
ownership.
The executor abandons undelivered results and the turn releases captures absent
from its final history. New capture admission sweeps verified orphan artifacts
against persisted session/checkpoint references, including after restart.
Unverifiable orphan payloads remain charged to the quota instead of being deleted.
Artifacts preserve whitespace and CRLF even though the display formatter
normalizes them. Recovery decodes the stored bytes as UTF-8 text and omits an
incomplete trailing code point from a partial capture.

Child environment filtering stays in
[`safe-env.ts`](../../src/tools/safe-env.ts). Plain host shells additionally
retain the operator's configured proxy and bypass settings. Sandbox children
keep the generic filtered baseline and receive proxy changes only from their
wrapper. Background incremental output and structured parser output have
separate contracts.

The shared [shell environment description](../../src/shared/shell-execution-environment.ts)
derives host location, HOME, authentication and OS identity from the execution
plan for the prompt and approval UI. The
[explicit host execution contract](permission-policy-design.md#shell-execution-and-explicit-host-approval)
requires a fresh local desktop approval for foreground `executionMode: "host"`
requests. [Saved-session read policy](permission-policy-design.md#saved-session-reads)
separately admits the configured primary conversation store without granting
writes or access to other protected namespaces on macOS and Linux. On Windows,
both confinement substrates keep that store read-denied by design. This
matches external hosts, which have no per-command Windows read exception. A
contained PowerShell command that targets the store for reading reports the
withholding in its result.

The Bash tool resolves the same Bash dialect for foreground, background, and
sandbox execution through `src/lib/shell-resolver.ts`; discovery probes use the
generic filtered child environment. Background handles belong to a session and
retain bounded incremental output. The command panel and Ctrl+B can transfer an
eligible running, unsandboxed POSIX shell without executing it again. Its original
deadline and session cleanup remain in force. Sandbox, explicit host-approval,
broker foreground and Windows execution cannot transfer through this path.
Panel actions bind the expected session and window; output snapshots show a bounded
preview without advancing the model's output cursor.
`bash_output.waitMs` is an integer from 0 to
30,000 ms, default 0. Its default `waitFor: "output"` returns on unread/new output
or completion. Opt-in `waitFor: "completion"` keeps waiting through progress
output until the shell ends or that same wait expires. Both return accumulated
unread output and current status, preserve the output cap and session ownership,
and cancel without consuming unread output. Waiting does not extend any command,
tool, or turn deadline; expiry can return a still-running shell. POSIX background
commands own process groups; Windows background commands use the native job
launcher described in `native/windows-job/README.md`. Session disposal and root
exit release those owned descendants. The native job is a lifecycle mechanism,
not a security sandbox.

Shell interpretation starts in [shell-parser.ts](../../src/shared/shell-parser.ts),
which initializes the packaged grammar before synchronous policy consumers are
available. [shell-analysis.ts](../../src/shared/shell-analysis.ts) lowers its
typed syntax into statements, word parts, redirect ownership and original byte
spans. Active continuations and quoted data are distinguished by the grammar's
lexical reader; the executed command bytes are never normalized. The tokenizer
is a conservative risk projection of this same analysis, not another parser or
a source of path authority. Parse, runtime and unsupported-syntax failures do
not return partial permission evidence. The [grammar build contract](../../tools/shell-parser/README.md)
owns pinned inputs, patch removal conditions, resource bounds and retained
runtime memory. There is no command or analysis-result cache.

[shell-execution.ts](../../src/shared/shell-execution.ts) propagates cwd,
bindings and exit-status possibilities through actual statement scopes. Loop
conditions contribute their final state; unknown outcomes retain every possible
branch. Subshells isolate bindings and cwd, while potential filesystem changes
remain shared. Path operands are resolved at their point of use, preserving
literal dollars, percent signs and symlink traversal before parent components.
Patterns, program text and output data have explicit argument roles; unknown
values cannot authorize paths. Pure data arithmetic and default/alternate
parameter values retain their separate value and effect contracts. Heredoc
substitutions are inspected where expansion occurs, and input remains attached
to its actual consumer. A pipe consumed as shell code is explicitly unresolved.
These rules do not validate the internal behavior of another programming
language or relax traversal, sensitive-path, approval or sandbox gates.

Compound output redirects retain their own statement scope: targets are checked
before the body, and failed opens preserve the incoming state. Function redirects
are checked at invocation. Inherited compound input and dynamic descriptors remain
unsupported. Quoted command substitutions prove a single argument, not its value;
nested effects still require inspection. Double-bracket integer comparisons require
proven integer operands because other strings can trigger arithmetic expansions.

[prepared-shell-invocation.ts](../../src/tools/prepared-shell-invocation.ts)
issues a private host handle after the final command and execution plan are
known. It captures the interpreter, immutable argv, cwd, filtered environment
and observed interpreter capabilities once. Policy and native execution use
those same facts, including every public command-bearing input field. For
sandbox execution an inner launcher passes the original command as one `-c`
argument and fixes the prepared environment after wrapper setup. Its HOME and
temporary directory belong to that invocation; this replaces the shared
temporary directory for the inner command without enlarging allowed roots.
Final grants materialize the wrapper without recapturing environment facts.
After command policy accepts the source, its executable lookups are resolved
through the same typed execution analysis and bound to the prepared invocation
before approval. Only precise, non-sensitive executable files from a provable
captured search path receive read access. The wrapper consumes those frozen
paths; it never grants a whole search directory or the real home directory.
This supports runtimes installed beneath the user home without adding write or
network permissions. Runtime dependency directories and private configuration
are not inferred from the executable's location.
One synchronous claim precedes wrapper or spawn effects. A denied preparation
is released, pending wrapper work retains ownership until settlement, and a
spawned child's resources remain until confirmed termination even if the tool
result settles earlier. Background execution retains its existing plan limits
and session cleanup owner.

PowerShell uses [native AST facts](../../src/tools/powershell-ast.ts), not Bash
interpretation. Its literal arguments, parameters and redirects remain distinct.
Function definitions and .NET method invocation are explicitly unsupported:
the previous command-only summary omitted their execution effects. This is a
public compatibility restriction, not a claim that the native shell rejects
them. Supported cmdlet output, exit, timeout and cleanup remain covered through
the public tool in [shell-tools.test.ts](../../src/tools/__tests__/shell-tools.test.ts);
native process stress has a separate lifecycle test boundary. The
[permission contract](permission-policy-design.md) records other explicit
analysis limits and their regression owners.

Text file reads and previews share `readTextFileWindow` in
`src/tools/file-read-core.ts`. Its `content` preserves the source separators
between selected lines and omits the final selected line's separator, so a
returned fragment can be used by the exact edit and patch tools. Both consumers
use that content directly. Logical line offsets, limits, counts and truncation
remain independent of line-ending style; reads stream the file and release the
stream when the requested window is complete. Edits preserve exact matching and
use replacement text as supplied without implicit newline conversion.

External controllers can explicitly retain a headless session after its turn
for later use of its background services. The caller owns eventual release;
normal shutdown still cleans the session and descendants. The
[CLI lifecycle contract](multisurface-conversation-runtime.md) owns the flags,
completion record and signal semantics.

The renderer is a presentation surface. It does not read arbitrary files, mutate
settings directly, or execute tools. It calls preload APIs, which map to IPC
handlers in the main process. The main process validates arguments, resolves
current project context, and dispatches to host services.

Plugin UI code runs inside host-created shells. The host resolves plugin asset
URLs, applies theme tokens, and passes a bridge. Plugin code can request host
operations only through declared capabilities and HostApi methods.

A preload that runs in a sandboxed frame can require only `electron` (with its
`electron/renderer` and `electron/common` subpaths), and since Electron 45 it
runs without `Buffer`, `setImmediate` and `clearImmediate`. The sandboxed frames
are the floating dock window and plugin and MCP app webviews. Anything such a
preload would resolve from disk, such as the dock's plugin shell and preload
URLs, is resolved by main and passed as window arguments. Each preload's file
and sandbox mode come from one table, `src/shared/preload-bundles.json`: windows
spread `preloadPreferences(id)`, sessions register `preloadBundlePath(id)`, and
webpack builds a preload config per row. `test/scripts/preload-sites.test.ts`
reads `src` with the TypeScript compiler. It finds windows by their resolved
Electron type and follows electron through imports, `require` and awaited
dynamic imports. It holds these sites to the table: window `webPreferences`,
`registerPreloadScript`, guest `sandbox` assignments, and `<webview>`s created
in JSX, `createElement`, `document.createElement` with `setAttribute`, HTML
string literals and the HTML sinks `innerHTML`, `outerHTML`,
`insertAdjacentHTML`, `document.write`, `parseFromString`,
`createContextualFragment`, `setHTMLUnsafe` and `dangerouslySetInnerHTML`. In
those sites it refuses what it cannot read: computed keys, spreads whose type
may carry `webPreferences`, non-literal options or `webpreferences` requests, a
window class used as a value, subclassed or passed to `Reflect.construct`, a
dynamic import of electron that is not awaited into a binding, and HTML with an
interpolated tag name or an interpolation that could carry markup. Code that
reaches Electron outside these forms is not checked; the attach guards in main
are what enforce a guest's preferences. Each window that hosts `<webview>`s sets
its guests' preferences in main: the main window routes MCP app and
side-browser partitions to their guards (`configureMainWindowWebviewAttach`) and
refuses any other partition. The `build` composite's `check-sandboxed-preloads`
fails when webpack builds a preload the table does not classify, or when a row
has no webpack config or asset copy behind it. It then checks the built file of
each table row: a sandboxed one may require only the modules above, may name
none of the removed globals, and may have no chunks. It does not scan `dist/src`
for other files.

Every surface that copies theme values follows the theme the host renderer has
applied, including a theme updated in place under the same id. Extension views
receive standard MCP Apps host-context updates, including theme, locale and
`styles.variables`; there is no parallel plugin view theme bridge. Main sends
the floating dock's host chrome a `{ theme, terminalFontFamily }` snapshot on
mount and forwards theme and terminal font changes on `ave:dock:theme`. MCP app views build their host context
from the theme already written to `:root` (`appliedTheme` / `appliedRevision`),
so an app never receives one theme's shell with another theme's tokens. An open
HTML preview is a snapshot: it keeps the theme it was created with, and the next
preview uses the current theme. Its LLM HTML runs in a sandboxed `<webview>` guest
of its own, which the host does not reach into. Reloading the preview would
discard the document's state.

MCP servers are treated as external tool providers. Their tools are normalized
into the same registry and are subject to the same permission and audit
requirements as other tools.

The relay and ingress layer serves surfaces other than the renderer: the
loopback local API, the CLI over that API, the MCP loopback, and the paired
platform and tailnet bridges. Each surface binds to a trusted transport actor
and reaches host services only through host-owned command entrypoints; it does
not carry its own project resolution, policy path, or consent surface. These
transports are transport-agnostic and free of Electron runtime imports, which is
what lets the same host services run under a windowless host process rather than
only inside the Electron boot. Consent for an external-origin mutating request
is still resolved at the single `ApprovalGate` chokepoint; when no consent
surface can present the request, the gate denies it for that call. The local API
and the CLI accept only commands listed in the app command table
(`src/contract/app-commands.ts`), never a renderer channel name; a command the
table marks app-only is refused with where in Ave to make the change. Desktop-only
pieces such as the Settings pipeline are handed in by the desktop host, so the
headless host refuses what it cannot run. This section records only the boundary
the rest of the host depends on.

### Artifact link sharing

Sharing one artifact by link has its own HTTP server (`src/main/artifact-share`),
apart from every ingress above. It listens on a random loopback port, holds one
document built from what the user saw at the click, and serves two paths under an
unguessable prefix: Ave's page and, in a sandboxed frame without that page's
origin, the document. It reads no files, answers only for the public host name
and accepts only `GET`, `HEAD` and, in a private share, the number form. A private
share answers with nothing of the artifact until the visitor has entered its
random six-digit number; ten wrong numbers, counted over all visitors, end it. The
number is shown in the user's window only: it is in no log, tool result or
conversation.

The user's own ngrok carries the address (`src/main/ngrok-tunnel.ts`). Ave neither
installs it nor reads its configuration or token, and holds one tunnel at a time
for the whole app. A share starts only with a native click in the app window; no
tool, Local API, CLI, MCP or Tailnet caller reaches its channels. It ends when the
user stops it, at the chosen time if there is one, when ngrok ends, or when Ave
quits; it is never restarted under another address. The page
passes through ngrok's servers, which can read it. ngrok's local API on this
computer is open to the user's other programs; that is a known limit.

Ave ends only the ngrok process it started: with the app also after a crash, by the
job object on Windows and by the launch group's watcher elsewhere. The share server
refuses every request but keeps its port until ngrok is gone, and a share whose
ngrok does not end is shown as such, not as closed. Another ngrok on the computer
is never looked for, used or ended.

## Project Identity

Project identity is not inferred from `process.cwd()`. Ave is a desktop app,
so project scope comes from host-owned app state:

- selected project in the sidebar or project header;
- default workspace project when no explicit project is selected;
- normalized session metadata (`projectRoot`, `projectName`) for persisted
  conversations and insights;
- per-project memory, work-board reports, and token usage aggregation.

The canonical, normalized absolute path is the project identity. A basename is
display text only and must never be used to merge, remove, authorize, or recover
a root. Canonically equal paths deduplicate; different paths with the same
basename remain different projects. Their labels are disambiguated with parent
path context, expanding only as far as necessary to make each label clear. There
is no same-name fallback when a path is absent or stale.

Workspace roots follow one host-owned lifecycle:

1. Validate persisted roots at startup and again before runtime use. A confirmed
   missing path, `ENOTDIR`, or an existing non-directory is pruned. A transient
   access, device, network, or I/O failure is retained and audited for a later
   retry; uncertainty is not treated as deletion.
2. Add or re-add a root only after main-process validation confirms an existing
   directory and the permission store accepts its canonical path. A duplicate
   basename is allowed; a duplicate canonical path is not added twice.
3. Workspace-root lifecycle operations are serialized globally, including
   overlapping parent and descendant roots, so add, remove, and reconciliation
   cannot cross persisted snapshots. Removal shrinks both persistent and live
   scope. Before the settings entry is removed, durably prune routine
   directories and path-scoped grants under that root, then detach project
   metadata from every host-owned conversation namespace. A separately
   registered descendant root is an exclusion boundary and retains its own
   grants and routine scope. Missing cleanup services or any persistence failure
   retain the settings entry (fail closed). After settings persistence, revoke
   live scope in every session, but abort active turns only in the removed
   project, including its side chats and sub-agents. Turns in other projects
   continue even if they held directory grants for the removed root. The preview
   and abort share the project selector. A legitimately unbound side chat or
   standalone routine belongs to no project and continues. An unresolvable
   non-null project root or inconsistent binding is an internal contract error.
   Turn admission exposes its cancellation controller before provider readiness.
   Removing the owning project revokes that session's work even when idle;
   admitted turns and later submissions are cancelled until an explicit session
   transition establishes a new work scope. Rebinding execution directories to
   the default project does not authorize the removed project's pending work.
   The terminal owner event carries that same work-revocation state so queues
   discard pending and reserved rows, invalidate scheduled drains, and ignore
   late guide replies instead of resubmitting under the default project.
4. Preserve conversation transcripts during the mandatory pre-removal metadata
   detachment. Under a metadata lock, clear only `projectRoot` and `projectName`
   from matching sessions, retain every other metadata field and the JSONL
   transcript, then reindex the session search row. A stale metadata write must
   not reattach a root after removal.
5. Project lists are derived only from the current validated root registry.
   Session metadata cannot synthesize a removed project row. Detached and
   intentionally unscoped sessions are shown under the default project (the
   sidebar's 기본 프로젝트), and the removal dialog says so; their
   stored identity is never reassigned by basename or silently rewritten to the
   default root. Clearing project metadata currently makes a detached session
   indistinguishable from a conversation that was unscoped from creation. This
   is an Ave implementation choice, not a shared reference-product convention;
   the surveyed agent hosts support transcript preservation but none of them
   automatically reclassify such a session as a general conversation. When an unscoped conversation executes, the host binds that
   turn to the default workspace execution context.

## Conversation Loop

The conversation loop builds the system prompt, session history, project
context, memory context, available tools, and provider configuration for each
turn. It streams model output, collects tool calls, dispatches tool execution,
and commits turn artifacts back to the session store.

The return-here action can restore conversation, native file-tool edits, or
both at a durable user-message boundary. The [code rewind design](../design/code-rewind.md)
owns capture boundaries, restore conflict refusal, storage limits and untracked
effects. Its [latest-turn review contract](../design/code-rewind.md#latest-turn-change-review)
defines recorded change summaries above the composer, a unified Files tree
with responsive side-by-side detail, and existing file-mention references with
host-authorized, bounded context and clickable file previews. Settled-turn review
reads remain outside the conversation mutation boundary and discard results when
the group, session epoch, authorized roots or latest initiating turn changes.

Important rules:

- New interactive desktop main chats use concise built-in tool descriptions.
  Session metadata pins the choice before the first transcript write. Resume
  and both kinds of fork retain it. Missing or unknown values keep the original
  standard descriptions, including for empty conversations. A command's explicit
  concise option applies only to that live command session. The original
  compact choice retains its separate result reader. Sessions pinned to
  `compact-result-read` combine the two readers only when both builtins are
  offered. In that scope the shell uses concise command and field guidance
  with the same approval, archive and platform restrictions.
- Sessions pinned to `compact-reference-catalog` keep
  the combined reader and offer `memory_write` and `skill_read` through the
  catalog when both lookup and forwarding are available. The full definitions
  enter history on demand without changing the stable tool list. Fixed lists
  and unattended runs keep their original offer. If a provider rejects a
  lookup or forwarding schema, that turn rebuilds the direct offer under the
  same permissions and continues excluding every rejected schema. Stored
  choices and earlier transcripts are never rewritten.
- New interactive desktop main chats pin `compact-file-batches` before the
  first request. They keep reference discovery and project the available
  file operations as `read`, `write`, `edit`, `open`, `move`, `delete` and `copy`.
  Each takes 1–32 items. Read modes distinguish text, documents, images,
  directory entries, name patterns, content search and prior results.
  The patch tool is absent. A move waits for a later response after an edit.
  A separate `shell` call takes one command and requires an explicit
  interpreter only when both are offered. A refused choice never changes
  interpreters. Existing conversations and their forks retain the stored
  profile. Fixed lists, child runs and command-line runs keep their own tools.
- An over-budget group has no effects, nor has a malformed group that changes
  files. In a `read` of several items a malformed item is reported at its
  place and the others run. Each admitted item passes
  through the original tool's authorization and scheduling, records its own
  outcome and retains its own provenance. A refusal does not grant access to
  a sibling. The journal retains canonical calls. The provider sees its
  original call id and argument order followed by one ordered set of results.
  The stored mapping contains keys and indices only, never a second copy of
  file contents. An imported session discards that mapping.
- Explicit project metadata must be attached before a project-scoped new
  session is persisted; a general conversation remains unscoped.
- Tool calls must not execute until the permission manager has resolved the
  decision path.
- A provider round succeeds only after an explicit completion event. EOF after
  text, reasoning, or tool calls remains a stream error. Internal stream deadlines
  and unsolicited provider aborts are errors; caller cancellation remains an
  interruption. An explicitly completed empty response retains its stop reason.
- Stream activity is observed before event mapping, so incremental tool input
  resets the same idle deadline as text or reasoning deltas.
- Text and reasoning deltas preserve their original content, including standalone
  whitespace. Native size bounds and identity checks apply independently of the
  nonblank validation for complete prompts.
- Input estimates count the fields a route replays. Display-only assistant
  thought is excluded; signed reasoning selection is shared by the estimator
  and wire mapper. Before a fallback route is selected, preflight reserves the
  largest complete request projection among the routes that may serve the
  request. Local output estimates still count generated thought.
- Fallback routes are the user's configured chain. Every entry may serve until
  the conversation's first model turn is committed: history holds model output
  or a compaction summary (host notices and an interrupted row with no model
  output do not count). After that, only entries the user marked for
  mid-conversation use may serve, because a switch drops the prior reasoning
  and cache, and only in a loop whose caller shows the switch on the existing
  `model.fallback` event (the chat and side chat toast). With none marked, or
  in a loop without that notice (sub-agents, stages, routines), the failure
  surfaces as the request's error and the model does not change. Routes saved
  before the mark existed were marked once by a settings migration, so they
  keep serving mid-conversation; routes added later start unmarked.
- Compaction measures the assembled pending request, including pending
  instructions and the current summary prompt, before and after rewriting
  history. Measurement does not consume an instruction's execution allowance.
- Long histories are compacted through the structured compact path rather than
  silent truncation.
- Manual compaction accepts focus instructions. Compaction runs as a hidden
  one-shot system subagent instance. An unset model follows the originating
  conversation's model and authentication route at invocation. An explicit model
  stores its vendor, preset, endpoint, credential namespace and project routing.
  The shared system subagent resolver used by permission review validates that
  saved identity independently of the chat runtime. A changed or disconnected
  destination remains unavailable until the user chooses it again. Summary
  input respects that route's context budget. After a switch to a smaller
  input budget, over-limit history can use the previous primary model for
  one recap before the new model runs. Manual compaction uses the same route
  for over-limit history. The recap reads history before the new prompt and
  uses current credentials, and only while the previous turn's address or
  project is still the configured one. Recent-history preservation uses the
  chat budget.
  An unavailable selection fails
  compaction visibly and retains the original history. Legacy route-bound
  choices retain their historical endpoint and credential identity during
  migration. Selections without sufficient destination identity remain visible
  as unavailable in settings until replaced.
  Manual compaction carries the active turn and session cancellation signal
  through recap generation and checkpoint preparation. Session changes reject
  pending results. Cancellation after a boundary commits preserves that result
  and suppresses completion notifications.
- System subagents perform internal summarization, permission review, memory
  management and decision work as provider instances. They have no user-facing session, session-history
  entry, subagent panel row or transcript agent card. Compaction commits its result
  through the originating conversation's existing transcript boundary.
- A round that stops at `end_turn` with reasoning but no visible text and no
  tool call does not end the turn: the loop re-prompts it a bounded number of
  times before returning, asking for the answer to the user's last message or
  the next action. The re-prompt does not mention the earlier reasoning, which
  is not sent back to the model. The re-prompt is stored as a host user row after the
  committed reasoning row, which stays as committed: the reasoning is never
  rewritten into assistant text, and every later request repeats the bytes the
  re-prompt round sent, which signed reasoning after it is bound to. The
  transcript, its export, session previews and search do not show the stored
  re-prompt, and turn context never attaches to it. It is appended as a host
  instruction, so it does not count as another principal speaking in the user's
  turn. Retry and continue replay the user's own message, never the re-prompt.
- Retry re-runs the latest turn from its start row and never reaches an older
  turn. Rows the host adds inside a turn (guidance, hook context, stop-hook
  feedback, the re-prompt) are marked as in-turn, so they are skipped when
  finding that row. A turn started by an agent message is refused and kept. A
  turn the user started is replayed as one user-keyboard turn: its original
  message, then the text the model received from each keyboard-verified composer
  guide row of that turn, in order, separated by blank lines. Host and plugin
  guidance, hook context and the re-prompt are not re-sent. Composer-queue
  steering has no keyboard proof, so it keeps its other-principal treatment and
  is not re-sent either; when the turn had any, retry shows a notice saying so.
- Window notices, including foreground turn-end records, enter the notices
  button's session history rather than the composer notification area. OS delivery keeps its focus,
  settings and cooldown gates and also records the event there. Approval
  and ask-user requests stay on their cards and never enter the in-app history.
- The main window uses one responsive layout. A wide canvas may show up to
  four conversations; a narrow canvas draws the focused tile while preserving
  the tree, hidden conversations, and the saved maximized choice. Each tile is
  its own conversation loop in the main process,
  addressed by `chatGroupId` on every per-conversation `ave:chat:*` channel;
  the loops share the memory manager and the window-wide idle services. A
  closed tile releases its loop. Width alone never releases a loop.
  `src/shared/shell-geometry.ts` owns window bounds and layout thresholds;
  `use-container-narrow.ts` applies them to independent shell and canvas
  measurements. Panels dock or overlay inside their tile without changing OS
  window bounds. The sidebar's expanded, rail, or hidden choice persists in
  `system.sidebarState`; without a saved choice, the minimum-width window
  starts hidden. Hidden navigation reserves no content width and reopens from
  the title bar. See [responsive geometry](../design/tiled-chat-groups.md#responsive-shell-and-canvas).
- Several main windows may be open ("New Window", `CmdOrCtrl+Shift+N`, or the
  tray). Only a packaged app on its real profile registers itself as the OS
  `ave://` handler; unpackaged, E2E, relocated-`AVE_HOME` and `--user-data-dir`
  launches skip (`src/main/ave-protocol-registration.ts`), so a dev or test run
  cannot take the installed app's deep links. Launching the app again without
  an `ave://` link restores and focuses
  the primary window — or opens a fresh primary when it was closed — instead of
  opening another beside it. `app-state.ts`
  owns the set: broadcasts go to every main window (`getAppWindows`), point-to-
  point sends and dialogs go to the window in use or the sender's window, and
  the first live window is the primary one. Closing the primary while other
  windows are open never reloads or re-roles them: they keep their tiles and
  running turns, the primary conversation keeps running in main with no
  window, and the next window opened (or a relaunch) becomes the primary and
  resumes it. Approval cards and ask-user questions are routed when raised,
  not to a window bound at boot: to the window whose tile shows the asking
  session, else the window in use. A renderer that loads later reads both
  back (`ave:approval:pending`, `ave:ask-user-question:pending`), so a card
  whose window closed re-shows where its session is drawn next. A secondary window's chat group ids
  are scoped to that window in main (`window-<webContentsId>:<id>`), so its
  tiles — its first tile included — are conversations of their own; its
  document carries `?aveWindow=secondary` so it does not resume the primary's
  window-active session. The `MAX_CHAT_GROUPS` ceiling is shared by all
  windows. Closing a window while another is open closes it; only the last one
  follows the close-button preference.
- The chat side panel's browser (`persist:ave-side-browser`,
  `src/main/side-browser-webview.ts`) works like a normal browser: http(s)
  navigation and redirects, popups and OAuth windows (native-framed child
  windows of the owning main window, so they close with it, on the same
  session with no preload, sandboxed, context-isolated, guarded recursively),
  downloads, and a Chromium/Edge user agent so sign-in pages accept it.
  Downloads always go through the native Save dialog, and the user picks every
  final path: Ave never chooses one and nothing opens a saved file. Each
  download is written to a private staging file under the Ave home
  (`browser-downloads/`, an unguessable name, a host-only 0700 directory that
  tools and confined processes are denied) and paused until its dialog is
  answered; the staging location is private staging only, never a
  destination. The folder is verified at start (a plain directory owned by
  the user, resolving inside the canonical Ave home); when it cannot be
  verified, or the native file helper below is missing or broken, every
  download is refused with a notice. Setup errors allow startup to continue
  only once that refusal handler is registered; incomplete policy installation
  fails through the startup error handler. The asynchronous boot sweep finishes
  or reaches its bounded kill-confirmation ceiling before bootstrap; an
  unconfirmed sweep leaves downloads refused. The folder is created before
  bootstrap starts any confined process, so a Windows projection that denies the Ave home's
  existing children per snapshot already sees it. A page's Save dialogs show one at a time, so a
  download that starts while one is open waits for its own dialog instead of
  being lost. The chosen path is bound when the dialog answers: its folder's
  identity and the final name. The file is put there by a rename or, across
  volumes, through an exclusive temporary file and an atomic rename, which is
  the commit point a cancel is serialized against; the name must not be a
  link. Every step that creates, moves or removes a file (publication, the
  temporary file and its commit, and every cleanup) opens the staging folder
  and the chosen folder, refuses one that is not the verified or bound
  folder, and names files only relative to those open folders until it ends,
  so a folder moved or replaced by a link after its check is never written
  through. Linux reaches files through the held descriptor; on macOS and
  Windows a helper shipped with Ave performs each step
  (`native/macos-dir-ops`, `native/windows-path-kind`), and on Windows it also
  holds every folder above them so none can be renamed meanwhile. A helper
  that says nothing for `browserDownloadHelperStallMs`, or does not end that
  long after a cancel, is killed and its exit awaited before the step fails;
  a killed copy's temporary file is removed through the chosen folder, held
  anew, only after it is moved aside and checked to be the file the copy
  wrote, a helper that stops a copy itself removes its temporary file the
  same way. The writing handle supplies ownership. Record reads, record
  writes, removal retries and restoration use held directories. The sweep
  compares the recorded fingerprint inside the held operation before
  restoring a mismatched file by an exclusive copy. The source stays if
  the destination cannot be verified against the new writing handle.
  When exclusive isolation is unavailable, cleanup keeps and records the
  entry. Cross-volume publication verifies the part and the final entry
  around an exclusive rename. It identifies the previous target before
  copying, moves it aside exclusively before commit, and verifies it before
  retirement. A failed commit restores the previous target exclusively or
  records a leftover. See the [helper protocol](../../native/macos-dir-ops/README.md).

  I1. The host touches part, hidden and record entries only through held
  directory operations.

  I2. The part's identity comes only from the writing handle.

  I3. Destructive cleanup requires exclusive isolation and handle
  verification. If that proof is unavailable, cleanup leaves and records
  the entry.

  I4. A displaced original moves only by identity-preserving rename.
  Startup uses the separate target recovery operation for its record.
  Copy-back applies only to copy-part recovery.

  I5. Before authorizing isolation, the host syncs a record containing the
  hidden name, the original and writer identities, and the copy session.
  Startup reads target records first. A target matching the writer confirms
  commit and any remaining hidden original is retired by identity. An absent
  hidden entry and a target matching the original confirm rollback. A vacant
  target permits exclusive restoration of the verified hidden original.
  Other observations keep the record and are logged. The recorded part is
  removed by identity before the record is removed. Failed or unconfirmed
  retirement keeps the record for the next startup.

  I6. The copy session binds the old target identity captured before ready
  and the writing identity from the part handle. A target leftover must
  match the authorized original and hidden name on the held destination volume.
  A named copy-part leftover must carry the writing identity.

  Accepted residual.

  (a) the gap between the final fd verify and the unlink of a random hidden name; (b) anything after a verified restore or commit (the user's own act). Nothing else.

  A closed dialog, a failed download or a failed
  move removes the staged file and is reported cancelled or failed.
  Staged files a crash left behind are removed at the next start. At most 4
  downloads wait for a dialog at once, and a waiting one that writes more
  than 8 MiB is stopped. A page origin gets at most 3 Save dialogs a minute
  that the user did not save from. Each refusal is cancelled, logged and
  reported in the tab. A same-user process outside every sandbox can still
  read the bytes already in flight when a download is paused. Other schemes
  stay blocked. Site capability decisions are separate from agent control and
  origin approval; see [Browser And Terminal Workspace](#browser-and-terminal-workspace).

A long turn uses per-call limits and progress guidance. Each API-backed chat call
is bounded by the route's effective output limit
(`resolveContextWindowForRoute(...).output` in `src/shared/context-budget.ts`): the
requested limit — the vendor block's `outputTokenLimit` when the user set one, else
the host default of 32,000 (`requestedLlmOutputTokenLimit`, source `host-default`) —
clamped to the model's output ceiling, which is what the endpoint's `/models` row
reported, else the model catalog's `limits.output`; an unknown ceiling clamps
nothing. A vendor block stores `outputTokenLimit` only when the user set it, so the
default is never written back. The adapter honours the route's resolved ceiling when
supplied, including an unknown ceiling; other requests meet the eligible catalog
ceiling, which is where purpose-specific limits (finalize, background, memory,
reviewer) meet it. The output that would still fit the remaining context is recorded
in the turn summary (`modelSettings.remainingContextOutputTokens`) and never clamps a
request. Each API-backed turn whose last request uses the primary route records the
catalog `sha256` and the effective window, output, reasoning and prices with their
sources in its turn summary and audit `turn` row. Native serialization may narrow
those limits further (not when the endpoint reported the ceiling, which is sent as resolved);
`modelSettings.requestControls` keeps the serialized output
and thinking controls beside the route's output resolution, and the recorded numeric
reasoning budget matches that serialized value
(`src/shared/run-model-settings.ts`); see `docs/design/model-capability-catalog.md`.
A model's window, price, input modalities and reasoning levels come from the user's
settings, the endpoint's report or the catalog, never from its name. Where none states
them, the window is the 128K host fallback (source `fallback`), the price is unknown,
images are refused and an OpenAI-family request sends no reasoning effort. Host-owned
values live in `src/shared/model-host-policy.ts`: the 32,000 default output, the 128K
fallback, the credible-window ceiling, TPM defaults, and request-control projection. A declared numeric reasoning budget
selects numeric thinking; qualitative-only reasoning selects adaptive thinking,
which requests summarized reasoning text so the reasoning view and the
reasoning-only re-prompt see what the model reasoned.
Unknown entries carry no inferred control. Protocol selection reads reported
controls or catalog reasoning support instead of model-version patterns.
A model that is going away is in one of two tiers (`resolveModelRetirement`,
`src/shared/context-budget.ts`). **Retired:** a public vendor's own complete `/models`
listing on its native host no longer names it (never for local, self-hosted, gateway,
custom-`baseUrl` or Azure routes; a failed or partial listing proves nothing). Only an
id the active catalog knows exactly under the vendor's mapped provider can be judged;
a fine-tune, an account-scoped deployment or a model newer than the snapshot never is. A saved
selection sets the `llm.retiredProvider` marker when a listing proves it retired,
including mid-session. The marker withholds API-key chat and credentials until the
selection or listing resolves the retirement. Every model transport rereads its route's
retirement evidence at the wire, immediately before each network attempt, so a transport's
own retry cannot reach a model proven retired. **Deprecated:** the active catalog marks it `deprecated` where the route
establishes its identity; no marker, chat and credentials keep working, and the window
shows a non-blocking notice. The listing outranks the catalog. Both tiers are hidden from
every picker; the host keeps no retired-name list. See [retired models](../design/model-capability-catalog.md#61-retired-models-slice-7-follow-up-owner-direction-2026-10-13).
Whether a route's model reasons and what it costs may also come from the route's
own `/models` report (`resolveReasoningSupport`; `resolveModelPricing`'s
`endpoint-report` source): the user's named entry, then the report, then the catalog. A
commercial OpenAI-compatible endpoint receives only the reasoning parameter its report
names (`reasoning`, `reasoning_effort` or `include_reasoning`); the self-hosted class keeps
its own switch and budget. See [endpoint reports](../design/model-capability-catalog.md#51-reasoning-an-endpoint-reports-slice-7-follow-up-owner-direction-2026-10-13).
The catalog in force is chosen once per launch (`src/core/model-catalog/bundled.ts`): a
`AVE_MODEL_CATALOG` pin (`bundled`, a cached `<sha256>`, or an absolute file path; a pin
that cannot be honoured fails boot), else the verified refreshed copy in
`<AVE_HOME>/cache/model-catalog/` when it is no older than the bundled snapshot, else
the bundled snapshot. An interactive launch refreshes that cache from
`https://models.dev/api.json` at most daily (`llm.modelCatalogRefresh`, default on; off
under the pin or the managed policy's `modelCatalog.refresh: "off"`), through
`fetchPublicHttpResponse` on the host's single-hop transport, never a plugin path: a
GET omitting session authentication, cookies and user content; redirects are refused,
headers and body share a 15 s deadline, and decompressed body bytes are capped at
16,777,216. The source sees the IP address and ordinary transport headers. Failed
attempts also count toward the daily cadence; publication retains at most five cached
catalogs. A refreshed copy takes effect at the next launch, and any failed refresh keeps
the catalog already in force. See [the refresh contract](../design/model-capability-catalog.md#7-refresh-slice-6).
User-configured thinking budgets apply per API call, including each
call after a tool result; they introduce no cumulative quota for a user turn.
They are non-negative integers capped at the highest fixed preset strictly below
the effective output ceiling. Settings and composer share these presets: low
4,000, medium 8,000, high 16,000, and xhigh 32,000. The default 32,000 output exposes
only low/medium/high and caps thinking at 16,000; xhigh returns at 32,001 output.
If no preset fits, the custom budget is capped at output minus one, with a minimum
of zero. The same resolver normalizes profile loading and settings patches.
Fresh settings use 8,000. Valid custom budgets such as 10,000 or 14,000 stay unchanged until an
explicit preset selection; the UI shows their exact value. If no preset fits,
the existing custom budget and thinking on/off remain available. Retry uses the
user ceiling and restores the prior budget afterward. Raw internal generation
retains its separate protocol contract.

Ordinary oversized text tool results remain verbatim in live memory and the
renderer, and within the artifact storage cap they remain in file-backed session
artifacts. Provider requests receive a bounded head/tail preview with the
original size and `toolUseId`. The builtin
`read_tool_result_chunk` tool reads from an absolute UTF-16 `offset`, returns an
exact `nextOffset`, and can find a literal `query` at or after that offset. Its
shared size contract defaults to 3,000 characters and accepts 500 through 5,000;
changing `maxChars` never changes the requested position. Returned boundaries do
not split Unicode surrogate pairs. Search misses return `found: false` and no
next offset; after a match, `nextOffset` continues after the returned context.

In conversations with combined reads, the model calls `read_file` with
a single `result` object in place of `path`. It contains `toolUseId`, a UTF-16
`offset`, a `maxChars` budget and an optional literal `query`. The loop resolves
the call to the original result reader before authorization. Mixed arguments
are rejected. It never records a file read for editing. Producer trust,
artifact availability and audit follow the result reader. Provider replay
restores the model’s original call and projects only the host recovery
instructions. Stored results retain their original text.

`web_fetch` retains at most 2 MiB of response body bytes in a fixed buffer and
cancels body reads when the tool caller aborts. It extracts readable text only
from declared HTML; other response text keeps its whitespace and markup.
Complete bounded text enters the same history and chunk-recovery path above,
without a producer-side preview cut. If JSON escaping expands the serialized
result beyond `MAX_TOOL_RESULT_ARTIFACT_BYTES`, the tool returns an explicit
size error instead of an unrecoverable partial success. Per-hop network and
approval checks still apply before reading each response.

Foreground shell history and session records retain the bounded display prefix
and a trusted capture reference. The persisted preview ceiling is 16,384 UTF-16
characters, which preserves the 12,000-character shell display plus completion
annotations; the smaller provider head/tail budget applies only to projection. Generic artifact serialization must not replace
the captured bytes with that prefix. Recovery first resolves the current
history's `toolUseId`, then validates the matching capture. Session reload keeps
a bounded preview and validates reference metadata and file ownership without
eagerly loading the artifact. Missing or invalid references are explicitly
unavailable. Provider recovery stubs are projections rather than persisted
preview content. Forking a checkpoint into a different session marks these
session-owned captures unavailable; it does not copy their original files.
Chunk reads and literal
search use the same UTF-16 offset contract and report capture completeness;
reaching the end of retained partial content never means the complete command
output was recovered. Only host execution bookkeeping can attach trusted capture
references. Provider requests keep their existing bounded preview budget.

Smaller purpose-specific limits stay with the internal/background
`generateText` callers that own them. Managed subscription transports retain
their own output-control contract. A provider-reported `max_tokens` completion
uses the existing length-continuation path without a second truncation branch. From
the other side, every `chat.progressNudgeRounds` assistant rounds (and early when
tool errors pile up) the loop sends a progress notification carrying
the round count, elapsed time and tool call/error totals, and two instructions:
verify once when the work is done, with the smallest check that proves each
change rather than on a schedule, and change approach when the current one is
not converging. The cadence counts assistant rounds, not loop iterations —
schema-drop retries and length continuations reuse the iteration without
advancing the round — so a notification always falls on an ordinary round and
never on a continuation, whose request must end with the assistant prefill. Its
text says which round it describes, so it stays true in history; the
`progress.nudge` decision records the cause. `0` turns it off.

### Conversation history ownership

The renderer reads large transcripts and archived turns through the existing
session history channel. A page ends at a complete turn boundary. Its byte
range lets the reader verify adjacency, and its opaque cursor identifies a
particular version of the original file. Scrolling back toward the latest
turn replays the same cursors. A stale or failed read leaves the visible rows
in place. The host also checks the archive boundary when a large transcript
has become a checkpoint. Navigation performs no writes to either file.

The renderer charges reloadable pages against a shared estimate of 24 MiB
per session and 64 MiB per document. It releases rows at the opposite edge
and keeps the small addresses needed for a return trip. A single large turn
can exceed the estimate. The working history, live stream and drafts have
separate owners. A hidden tile at the live end can release its reloadable
pages after five idle seconds. Active edits, selection and a reader positioned
in older turns keep their place.

Model context is independent of viewport position. The loop owns its current
rows. After compaction it can verify past content and allowed image rewrites
from digests without retaining the removed bodies. Restoring the same session
preserves this evidence. Switching sessions retires the old evidence, and
disposing of a loop releases its cached request and expiry timer.

### Append-only request history

Within one conversation every request is an exact prefix of the next one: the
next request repeats each content block the previous one sent, in order, and
adds blocks after them. Cache markers are not content and may move. Signed
reasoning is bound to the bytes before it, and providers cache by prefix, so a
host edit to a row the model has already seen invalidates both from that row
on. The prefix breaks only at these known points, each one deliberate:

- **Compaction** (see below) replaces older rows, and the runs it covers, with
  its summary.
- **Images:** at the turn boundary, images from earlier turns become a text
  placeholder; inside a turn, the request image bound (below) replaces the
  oldest images with the same placeholder when compaction could not bring the
  count down.
- **The tool set changes:** the tool list is the first block of the request, and
  it is rebuilt when an extension or server is activated, switched or connected
  below the token limit for extension tools, or takes them past it (once in a
  conversation), when a question about the built-in tools resets the active
  extensions, when a terminal is bound to the chat, when a turn runs with nobody
  there, or when the provider refused a tool schema. Looking a tool up does not: `tool_search` answers with
  the definition as an ordinary result, and `call_tool` passes the call on. The
  loop turns `call_tool` into the call of the named tool right after the model's
  answer, so permission, cards, hooks, records and the chat see that tool alone;
  the provider is sent the call as the model wrote it.
- **Tool-result clear:** at a turn start, after an idle gap past the cache
  lifetime or where the preflight guard would otherwise compact, older large
  tool results become a stub that names them (below), in one batch.
- **Retry:** retrying a turn truncates history to the turn's start and sends it
  again.

`src/engine/__tests__/request-history-append-only.test.ts` holds the contract:
it runs a multi-turn conversation (turn context, a progress notification, a
memory-note change, skill memory, a capped tool result, an image and its turn
boundary, a resume from disk, and compaction) through the real loop, replays
every request through the API adapter on the Claude and the OpenAI-compatible
wire, and fails on any break other than compaction and the image placeholder. It
also covers a session that collects 25 schedule runs, a turn whose request fails
after it was sent, a screenshot turn that reaches the image bound with
compaction off or ineffective, and a session whose tool-result clear breaks the
prefix once, at the turn boundary it runs at.

Recorded schedule runs follow the same rule. Each run enters the request once, in
recorded order among the transcript rows, as a bounded data row, and stays there
until compaction covers it; no window drops older runs and no count is rewritten.
Compaction summarizes every run older than the last compacted row, and bounds
runs by recency among themselves too: the newest 20 stay verbatim and every
older run is summarized wherever it sits, also after the last answer or after an
earlier boundary. Runs left out of the summary to fit its input budget are still
covered by the boundary, so none returns. Recovery from a context overflow keeps
no run verbatim. A boundary saved while the former rolling window was in use
keeps its omitted-run cutoff.

A turn that fails or is stopped keeps what the model has seen. The history notes
the rows each dispatched request carried (marks survive the clear and refill of
compaction or an image rewrite); a host-injected row of that turn (initial
guidance, an agent message's input, guidance delivered in the failed round)
stays, marked `failedTurn`, when a request carried it, and is removed only when
it was never sent. A row that stays counts as delivered: guidance is not queued
again, and the parent mailbox acknowledges the sub-agent reports such a row
carries, so they are not delivered a second time. So the next turn's request
extends the failed one. After a reload these rows render as their live frames
did (a delivered-guidance badge, an agent-message origin badge, or the sub-agent
report box) with an "Unanswered" mark.

On the Claude route the adapter places four cache breakpoints, as VS Code
Copilot does: the last tool, the system block, and the last cacheable block of
each of the two newest provider messages (adjacent tool-result and user rows are
one provider message; thinking blocks and a trailing assistant prefill are never
marked). The tail mark extends the cache every round, and the older one keeps a
hit covering everything before it when the tail misses, for example after the
cache TTL expires during a slow tool call. The `openai` and `azure-foundry`
slots cache automatically by `promptCacheKey` and get no markers.

Every breakpoint asks for Anthropic's default five-minute lifetime, except in an
interactive main chat with `chat.promptCacheExtendedTtl` on (the default).
There every breakpoint but the newest asks for one hour. The older message
breakpoint sits on the assistant message the last response added, so the
one-hour entry moves forward every round and covers everything but the newest
tool results or user row. The next turn reads it after a pause of five to sixty
minutes, however many tool rounds the turn ran. Only the newest message, read
within seconds, is written at the five-minute price (1.25x base input against
2x), and the provider's rule that one-hour entries come before five-minute ones
holds. Headless and exec runs, unattended stages, routines and sub-agents keep
five minutes on every breakpoint: nobody comes back to them after a pause. The
one-hour lifetime goes only to Anthropic's own endpoint. A custom base URL (a
gateway or proxy) may reject the `ttl` field or drop it, so it keeps five
minutes. The host also trusts the hour only when the provider reports a
one-hour write (`cache_creation.ephemeral_1h_input_tokens`); otherwise the
request counts as five minutes (`writtenPromptCacheTtl`).

The system prompt holds only resident sections: role, safety, AGENTS.md, tool
strategy, browser guidance and the sources of loaded extension tools,
environment, the continuity guard and, last, the project's AGENTS.md. Every
section before that one is equal in all conversations of the same settings, in
any folder, so a provider or a local model server can reuse the tools and those
sections for a new conversation. Values that differ per profile, temp folder or
install (the application paths) are in the turn context; what they mean and the
rules for them stay in the environment section. With explicit cache marks the
part before the project's AGENTS.md has its own mark. It covers the tools too,
so the tool list then has none and the request keeps to four. Two
turns of one conversation therefore send the same system bytes, and a change
between turns does not rewrite the cached system block and the history behind
it. That browser and source section follows the tool scope, as the tools array does, and the
tools array is first in the provider's order. The system prompt changes only
on a resident change (AGENTS.md, locale, tool scope, environment). When it
changes, the turn stops replaying every signed thinking block, because each
block is bound to the prefix before it (`system_prompt.changed`). The check runs
at turn start and after an in-turn compaction rebuilds the system prompt. The
hash of the system prompt sent is stored on the newest row whenever it differs
from the latest one in history (`systemPromptSha256`). So the first turn after a
resume also catches a change made while the session was closed.

Host text for a round (the turn context, a progress notification, skill
memory) is written into history before the first request that carries it, in
the `hostParts` metadata of the round's last row, and every later request
repeats it unchanged. This follows VS Code Copilot, which freezes each turn's
rendered context into the turn's history. It is metadata, so the transcript,
titles, search and quote evidence see only what the row's author wrote, and the
history treats the write as metadata-only rather than as new content. On a user
row the texts follow its own parts; after a tool result or an assistant row they
form one host user row, which the API adapter joins with an adjacent user
message as it does any two adjacent user rows, so roles keep alternating. The
projection is one pure function of the stored rows, applied where history
becomes a request and where a request is measured.

Browser hand-back notices use the same host parts. Request assembly adds a
pending notice to a copy of its carrier, then commits that part to history
after a successful provider response. See [Browser control and tab lifetime](#browser-control-and-tab-lifetime).

The turn context goes with new input. It holds the date, the application
paths, the session title,
the role preset, the staged-origin warning, the skills catalog, MCP server
guidance, MCP app context, the browser pane note, the deferred tool catalog,
the requestable plugin catalog, user preferences, the memory index and
overview, indexed knowledge, ranked memory notes and the host-shell note.
New main chats using the combined reader omit the memory index only if its
visible text matches the unmodified starter template. User preferences and
selected notes remain independent.
Untrusted sections keep their own fences and labels inside the block, and no
item text can close the block. A compaction inside the turn can summarize the
row that carried an item; the items the remaining rows no longer hold are then
written onto the newest row before it is first sent. Each item is keyed. New
input means: the turn's first request
(whether it opens on the user's row, initial guidance, hook context or an agent
message), a round in which guidance was injected, or a row of the user's own. A
round that follows a tool result, the reasoning re-prompt or stop-hook feedback
carries none. Following Codex
CLI's world-state rendering, a turn writes only the items whose value differs
from the latest copy still in history, and writes nothing when nothing changed.
The baseline is read from the stored rows (`hostContextState`), so a resumed
session computes the same one, and an item whose copy compaction removed is
written again. An item that no longer applies is replaced by a line saying so.
The staged-origin warning describes the turn's own input and is written on every
turn that has it. The clock is the local date with its UTC offset, not the
minute, so the date item changes once a day. Skill memory is written when the
recall for the skills loaded in the turn changes. Each write is spent at the
round's single assembly point, so a recorded notification always corresponds to
one the model was actually handed.

Tool results are capped once, when they enter history, and do not change after
that except where the host stubs a held result (a window shrink, the round
budget, the compaction fit and the turn-start clear, all below). The limits are set per turn from the
route's window (`toolResultCaps`). The room between the compaction threshold and
the usable window bounds both one result and one round's results together, so a
round that starts under the threshold still fits the usable window however many
calls it makes. One result's cap is that room bounded by `MIN_TOOL_RESULT_TOKENS`
(2,000) and `MAX_TOOL_RESULT_TOKENS` (25,000, Claude Code's Read default; Codex
uses 10,000 per model). A 200K window gets 25,000 per result and 32,000 per
round, the 128K fallback about 19,600 for each, and a 32K model about 5,100.
Before a turn sets them, an append uses the floor, as does a tool call with no
model round behind it. `read_file` fits its line window to the same per-result
cap the history applies, less a tenth (at most 1,000 tokens) left for the hook
feedback or pre-hook note the host appends after the tool returns, so a read is
not stubbed. A result over the cap is marked `truncated` at append, and every
request sends the same bounded head/tail stub with its original size and
`toolUseId`; the full text stays recoverable through `read_tool_result_chunk`
(below). Before the next request carries a round, the history stubs the round's
largest results (those over the floor) until the round fits its budget. The
choice depends only on the results, not on the order they finished, and those
rows have not been sent, so the request prefix stays append-only. The host admits
an ordered prefix of up to 32 tool calls per round. Built-ins, plugin and MCP
tools share that budget, including calls resolved through `call_tool`.
At most ten calls may spawn agents. Admission stops at the first excess call
so later effects cannot run ahead of an omitted step.

Five ordinary calls and up to ten delegations remain available when token
counts are missing or headroom is low. To admit a larger batch, the reported
input and output must leave room before preflight for a floor-sized result
and framing per call, including delegations. The executor still checks
arguments, scope and approval per call. Only tools declared safe to run
together can overlap. Document reads and moves still run in order. A round of results under the floor is not
stubbed here and can pass the budget, and rounds add up across a turn; the
compaction check before every request covers both (below). The stub and every
chunk page fit under the
floor, so recovery works on the smallest window. VS Code Copilot caps a result
at 50% of the window because it has no recovery path.

Restore (reload, compaction, image eviction) never measures against the current
cap. A held mark stays while its content is larger than its stub, and an unmarked row
is marked only over the ceiling, so a reload or an in-place restore sends the
rows it sent before. The history records the largest cap its unmarked rows came
in under (the ceiling after a restore). When a turn sets a smaller cap (a switch
to a smaller window), every held unmarked result over the new cap is marked.
That costs one cache break at that turn; after it every request fits the new
window and append-only resumes. A larger cap un-marks nothing.

For a fixed read-heavy session (8 files of 1,500 source-like lines read whole,
one read per round, `scripts/perf/bench-tool-result-window.ts`), the 200K window
needed 97 requests at the 2,000-token cap and 9 at the current cap. The first
compaction came before request 63 against 7: the same history size triggers it,
so it comes after the same amount of file content, in fewer requests. Input
resent before that compaction fell from about 4.2M tokens to about 0.39M. On
the 128K fallback the figures were 97 against 17 requests and 1.6M against 0.32M
tokens; on 32K, 97 against 48 and 98K against 38K. The round budget does not
change these sequential reads; it only stubs parallel results that would not
fit together.

Compaction keeps the last five tool rounds of a turn verbatim, and five rounds
that each fill the round budget reach the usable window by themselves. So when
compaction (on a threshold hit or a forced recovery) leaves the request at or
over the threshold, whether it summarized older rows or had nothing outside the
protected rounds to summarize, the history stubs results anywhere in it,
sub-floor ones included, until the request is at or under 90% of the threshold,
so the next request does not cross it and compact again. Results the model has
already seen go first, largest first; results of the round the next request
carries are stubbed only when those are not enough, since the model would need
a chunk read to see them at all. Each
stubbed row stays with its call and keeps its recovery id, so no pair is broken
and nothing is dropped; a result no larger than its stub is left alone. Most of
those rows were already sent, so this breaks the cache once, as the compaction
that runs it does.

At a turn start, just before the preflight guard, older large results can be
cleared in one batch (`clearAgedToolResults`, the `turn-start-clear` reason). This
replaces the earlier rule that a result never changes after it enters history
(owner decision 2026-12-21). It runs only when automatic
compaction is on, and only where the break it causes costs nothing or replaces
a bigger one: once the provider cache has lapsed, when the next request is
uncached anyway, once the measured request reaches half the preflight
threshold; or, with the cache warm, once it reaches the threshold itself, where
the alternative is compaction now. The cache counts as lapsed when the last
request the provider reported cache use for was sent longer ago than the cache
lifetime. That lifetime is the one the request's older message breakpoint was
written with (`promptCacheLifetimeMs` in `prompt-cache.ts`): Anthropic's default
5 minutes, or one hour in an interactive main chat when the provider reported a
one-hour write, refreshed on each hit. The
loop keeps the latest end among such requests (`promptCacheWarmUntil`). The
cache also counts as lapsed when no request since the session started or
resumed reported any. A pass resets the calibrated context fill to
the new projection, as compaction does, so the guard measures the cleared
request; the next pass waits until the request grows by a quarter of the
threshold. It takes results outside the three
latest user turns and the turn just asked that are at least 400 tokens and still
sent in full, never an error, an image, a skill read or a row carrying directory
instructions (clearing it would attach them again on every turn), and only when the batch
frees at least a tenth of the request. A warm pass that frees C tokens re-writes the R tokens after its first
marked row once (1.25 x base input against 0.1 for a cache read, Anthropic's
standard rates) and saves
0.1 x C per later request, so on its own it would need about 11.5 x R / C
requests to pay back; that is why a warm cache waits for the threshold. A cleared
row is marked `compactedAt`; it keeps its text, the wire sends `[tool_result stripped: tool=…, origLen=…, toolUseId="…". …]`, which
names the result and how to read it back through `read_tool_result_chunk`, and
saving writes the text as an artifact, so it stays recoverable after a reload.
A stub saved once keeps its bytes on every later save. Session files saved
before stubs named their result hold the short `[tool_result stripped: tool=…,
origLen=…]` form; it is kept as saved, so a reload sends the same bytes.

All four stub through one history entry point, `markToolResultStubbed(row,
reason)`, a metadata-only update, so the history does not treat the row as new
content. The reason picks the mark: `round-budget` and `compaction-fit` keep the
bounded head/tail preview (`truncated`), `turn-start-clear` the short named stub
(`compactedAt`). A stubbed row no longer carries its directory instructions, so
they attach again to the next eligible result. The clear filters markable results in
history order and applies its own wire-size floor. Preview stubs rank eligible
results by sent status, then unpinned first, then largest first. A result a
`read_file` pointer (below) names is pinned: the clear never takes one a kept row
names, and the other reasons take a pinned sent result after the other sent ones
but before any not yet sent. A pointer whose result is stubbed or summarized anyway is
sent as a line saying so, so no request points the model at a stub.

A model with preserved thinking binds each signed thinking block to everything
before it, so a host rewrite of an earlier, already sent row makes every block
after that row fail the provider's prefix check, with a 400 error or the
reasoning dropped. A summary that applies replaces everything before the rows it
keeps, so it strips their signed thinking; it keeps the open tool round's only on
an extended-thinking route (`claudeThinkingIsAdaptive` false), which checks no
prefix but needs the last assistant turn to open with thinking. A prefix-checked
or unknown route keeps none, since adaptive thinking needs no block at the start
of a turn. Each stub reason has its own rule. `round-budget` stubs results the
next request carries for the first time: nothing sent follows them, so nothing is
withheld, and the open round's call keeps its thinking, which must be sent back.
`turn-start-clear` runs before the turn's first request with no round open, and
the turn-boundary image placeholder rewrites rows at the same point: the
assistant rows after the first rewritten row are marked
`replayedThinkingWithheld` (metadata-only). `compaction-fit` runs inside a turn,
also when compaction itself changed nothing, and its rule follows the route the
last request went to (`claudeThinkingIsAdaptive`). A route with prefix checks
(adaptive thinking, and any route whose control is unknown) first stubs only
results no sendable thinking follows, which changes no block's prefix; if that
does not fit, before each sent result it then stubs it leaves out the thinking
after that result, the open round's included: those are the newest blocks, which
the provider allows leaving out (never one in between), and adaptive thinking
needs no block at the start of the open turn. The older run keeps its prefix. An extended-thinking route without prefix checks keeps
only the turn in progress, so it withholds after a sent row except the open
tool round's thinking, which must be sent back. The wire
leaves out withheld thinking while keeping the rows' text and tool calls. The thinking still sent is the
unbroken run of oldest blocks, which the provider allows; blocks produced later
are bound to the rewritten prefix (each block sent after the first must follow
the same block it followed when produced, and a withheld block was never sent
before them). A reasoning-only row whose thinking is withheld is not sent at
all, like any empty assistant row. The in-turn image bound below is not covered:
it rewrites rows inside an open tool round, whose thinking an extended-thinking
route must be sent back, so withholding cannot keep that request valid there; it runs at most once per ten images.

`read_file` does not send a file's text again when the model still has it. A
read whose file key, whole-file hash and window match the last read_file result
that carried them returns a short line pointing at that result's `toolUseId`,
but only while the loop still holds that result and sends it exactly as shown
(not stubbed, cleared, compacted or rewritten); otherwise, and for workload
reads that cannot prove unchanged bytes, the full text goes out again. The read
is recorded for the edit gate either way. The loop marks a pointer row with the
result it names (`meta.readPointerTo`, from what read_file recorded, never parsed
from text). A pointer whose result is no longer sent in full, because compaction
summarized it away or it is sent as a stub, goes out as a line saying so and
asking for a fresh read.

Compaction is the only summarizing way history shrinks. It starts once the measured
request reaches the preflight threshold, 0.8 of the usable window (the same
fill as VS Code's ~0.80 background-summarization threshold), runs through the
existing structured compact path, and re-arms only after a quarter of the
threshold of new growth when a pass could not shrink the request. There is no
second summarizer and no summary below that threshold. The summarizer reads the
transcript and schedule runs without host parts, so host text is never
summarized as something the user said.

When the last chat request can still be served from the provider's prompt
cache, the summary request repeats it byte for byte as a cached prefix (its
system prompt, tools, model, thinking and output controls, cache key and
messages) and appends one user message: the summarizer's instructions, a line
telling it where the summarized part ends inside that prefix (the first row
that stays verbatim, quoted), the summary template, and digest lines only for
summarized rows the prefix did not carry, so each summarized row is read once.
The text inside `<turn-context>` blocks is named host context. This applies only
when the provider reported cache use for that request and the primary route
answered it (not a fallback model), compaction runs on the same chat provider,
route and cache key (no separate compaction model, which can never share the
chat cache), within the cache lifetime, every history row the request carried is
still unchanged, neither forced recovery nor a rate-limit compaction is running
(neither may spend a second large request), the request fits the route, and the
appended message keeps the request's thinking in context. Claude models that
keep only the turn in progress strip every earlier thinking block once a user
message that is not a tool result follows, so the prefix would miss from the
first thinking block of the request's open turn. Adaptive thinking runs only on
models that keep all prior turns, so on any other Claude route a request whose
open turn sent signed thinking uses the digest. The request is sent on the
primary route alone, without the finished turn's callbacks, retries or fallback
chain, and the cache use it reports is traced (`COMPACTION_CACHED_PREFIX`), with
a warning when it read nothing from the cache. The loop keeps the recorded
request only for the cache lifetime, and drops it at once when the turn-boundary
image placeholder changes rows it carried, so its image bytes are not held
longer than the cache that could use them. Otherwise, or when that request fails or its reply is
not a full 12-section summary, the summary request is the digest alone, as
above. Both go through the shared reviewer queue, where a summary runs ahead of
queued background memory work.
  The summary's output limit is an eighth of the summarizing model's window,
  from 1,200 to 4,000 tokens, and 1,200 when the window is unknown. A summary
  that ended at its limit counts as a failed try. When the second one is cut
  off too, its whole lines are kept, and every section the cut reached says
  that it is missing or incomplete. When no section has a whole line, the
  compaction fails and the history stays; automatic compaction then asks the
  same model again only after the request grew by a quarter of the threshold,
  or when the provider refuses the request.

Images follow VS Code Copilot. A tool-produced image stays in history for the
whole turn that produced it; there is no age- or round-based eviction inside a
turn. At the next turn boundary every image still in history is dropped, and the
row's `imageShown` mark makes the wire send `[Image was previously shown to
you.]` after its text instead. Session files never store image bytes, so a
reloaded row sends the same placeholder. Inside a turn, a request whose image
count reaches 80 first compacts through the in-turn compaction path even below
the token threshold (trigger `image-count`). The bound does not depend on that
compaction: when it is off, unavailable or leaves the count at 80 or more, the
oldest images become the placeholder down to 70 (a tool result drops its image;
a user row records how many of its leading images are withheld, and the request
projection sends the placeholder in their place). So no request reaches the
smallest documented per-request image limit (100 for Claude models with a
200k-token window), and the prefix breaks once per ten further images.

Tool-produced images remain tool-result data in stored history. The API adapter
owns their wire representation. A route with text-only tool output sends the
paired tool results first, then derives one visual input with explicit tool
provenance for that result group. A following user or host instruction shares
that row to preserve role alternation. This translation does not create a user
turn, dispatch commands, or grant tool output additional authority. Error status
and attached images are both retained. Request estimates include transmitted
images and exclude images removed by tool-result compaction. Subscription
transports preserve each retained tool image as an indexed native attachment,
with its tool-call identity and error status in the corresponding history row.
Later host instructions do not hide those images. The existing native image
count, byte and MIME bounds remain authoritative; no tool path is reread or
remote image URL fetched by this projection. Original user images retain their
existing newest-user-message scope. Subscription request estimates count the
same retained images sent through the native channel.

## Provider Adapters

The engine exchanges `GenericMessage`, `StreamTurnParams`, and `StreamEvent`
with providers. The common OpenAI provider module connects API-key requests
and Codex subscription requests to this contract. It owns the model-visible
request projection; transport adapters retain their wire formats, credentials,
and native session state. Subscription credentials never become API keys, and
an unavailable connection never silently selects another authentication route.

### Provider network route

Every API-key model call, provider embedding, memory model download and Vertex
access token goes through one transport,
[`provider-transport.ts`](../../src/main/provider-transport.ts). There is no
host-specific route, and a model call without this transport is refused.

- Each connection takes its route from the upstream proxy resolver: the proxy
  entered in Settings → Connections → Proxy, or else the proxy variables and
  `NO_PROXY`, then the computer's proxy or PAC answer. Loopback is
  always direct. The resolver caches an answer briefly and asks again after a
  failed connection; sockets belong to one route and are never reused on another.
- A configured proxy that fails is reported and never bypassed. A direct route
  is used only when the PAC answer lists it or the computer has no proxy.
- A password is sent to its own proxy only. SOCKS is refused,
  and `ALL_PROXY` is ignored here; only the sandbox's upstream proxy follows it.
- Node cannot sign in with Kerberos or NTLM, so a proxy that needs either is
  reported as asking for a password.
- The vendors' own services are verified with the bundled roots plus the
  corporate certificate when it is turned on. A server that the person or an
  installed preset configured is also verified with the computer's store, which
  is read once, at the first such connection (about 0.2 s).
- The transport uses Node sockets, not Chromium's: Chromium allows six HTTP/1.1
  connections per host, which starves parallel streams to a local server, and on
  macOS and Linux it ends HTTP/2 streams when the network changes.

The proxy variables also apply to the app's default Chromium session, so model
lists, web tools, plugin requests, MCP over HTTP, the ChatGPT plan and
marketplace downloads take the same route. That session cannot send a password
and Ave does not support SOCKS, so when a variable carries a password or names a
SOCKS proxy the session keeps the computer's settings.
Browser tabs, sign-in windows, MCP apps and the updater keep the computer's
settings.

A proxy entered in Settings (the `upstreamProxy` setting) replaces all of this
for every session, confined commands included.
[`desktop-proxy.ts`](../../src/boot/desktop-proxy.ts) hears of each session when
Electron creates it and sets the proxy at once; a change
closes the sessions' connections and forgets their sign-ins. Chromium asks for
the password through `login` events, which `net.fetch` does not raise: the host
fetch and the updater first sign their session in with one `HEAD` without a key.
A saved password is tested with one `CONNECT` before it is stored. When the
proxy later refuses it, Ave holds it back from every following request until a new
one is saved or a check succeeds, and clears the sessions' remembered sign-ins.
Until then Chromium attaches the old password by itself, once for every connection
it is opening at that moment: a page with 20 hosts can send it 20 times. A password that cannot be
decrypted counts as none; the proxy still applies. The
renderer gets the user name and whether a password is stored, never the
password. Remote agents (A2A) do not use the proxy. The agent's
`browser.fetch` refuses a site behind a proxy, because the site's address cannot be
checked from here; its error names the browser tab as the way. The public-address guard still looks names up on this
computer, also for a model server the person entered.

Programs that Ave starts outside the sandbox (the subscription CLIs, marketplace
git, uv, and local MCP servers with `npx` and `uvx`) get the entered proxy through
[`proxy-door.ts`](../../src/main/proxy-door.ts): a listener on loopback with a
random token that takes each route from the same resolver and signs in itself.
- A program never sees the proxy's password. The token travels in the environment
  only, never in a command line, and is removed from output before it is logged.
- The door opens with the first program and stays until Ave ends. It follows a
  changed setting, and a change ends its open connections.
- It does not connect to this computer. A sandboxed command would need an approval
  for the door's port and the token, which it never gets.
- Git uses it only for a proxied address. An exception keeps git's own address check.
- Proxy variables in an MCP server's own settings win. Node servers also get
  `NODE_USE_ENV_PROXY`, without which Node ignores the variables; a program that
  ignores them still connects directly.
- While Ave follows the computer, these programs keep what they had.

Marketplace, extension and extension dependency downloads
([`pinned-fetch.ts`](../../src/marketplace/net/pinned-fetch.ts)) sign in to an entered
proxy themselves, on the desktop and on the headless host. A refused password is
sent once, and an exception keeps the address check of a direct connection.

The [installed CLI subscription runtime](claude-code-subscription-runtime.md)
defines its model selection, billing disclosure and isolated authentication.
It admits only publisher-signed releases at or above a single-sourced minimum
version; a signed release older than the previous install but above that
minimum is accepted by design, because the provider's stable channel trails
its latest release and publishes no revocation list.

API requests retain the existing SDK transport and configured reasoning/output
controls. Subscription requests retain their active native profile and governed
tool handoff. A numeric API thinking budget does not override a native reasoning
profile. In both cases Ave owns the conversation loop, tool execution, approval,
memory, and broadcasts to attached surfaces.

Child-process adapters share `JsonLineReader` for UTF-8 JSONL framing and
`JsonRpcPendingRequests` for request identity, pending promises, and timer
cleanup. Framing limits apply to individual lines, including fragmented lines;
receiving several valid lines in one OS chunk does not make them oversized.
The reader stops after a framing error or owner closure. Each adapter supplies
its existing timeout and error policy, rejects unsupported native host requests,
and owns process shutdown. Native thread, turn, and session state remain in the
protocol adapter rather than in the shared RPC registry.

Transport failure diagnostics may retain the pending request's host-issued
`operation`, validated against the closed `PROVIDER_RPC_OPERATIONS` catalogue.
Only its finite ASCII labels are accepted; request parameters, paths, prompt
text, credentials, and remote operation fields are excluded. This metadata
passes unchanged through the subscription provider and stream collector to the
error trace without selecting retries or changing deadlines. Where the protocol
separates turn-start acknowledgement from terminal notification, the RPC timer
ends at acknowledgement. An RPC whose response completes the prompt retains
the adapter's existing prompt deadline and cancellation grace instead.

The [provider integration design](openai-provider-integration.md) describes
the connection boundaries and extension points.

## Memory

Memory is host-owned and project-aware. User preferences, long-term memories,
and work-board memory are read and written through storage seams, not renderer
filesystem access. Korean natural-language triggers remain supported where they
are part of runtime intent parsing, but default app-generated memory templates
are English.

Memory writes should preserve source provenance and avoid storing secrets,
credentials, raw private data, or unsupported claims.

Memory use is recorded in `memories/usage.jsonl` (`src/memory/memory-usage-log.ts`),
one row per managed memory id with `via`: `injected` (in a turn's context when
a round is assembled for send, before the provider call, so a request that then
fails still counts), `searched` (on the page `memory_search` returned) or `read`
(`memory_read`). Rows
hold ids, session and anchor message ids and a timestamp only, never memory or
user text, and the file is size-capped by dropping its oldest rows. Legacy notes
without a managed id are not recorded. Only builders on the user's memory store
record injection; isolated sub-agent builders, including work-board runs, read
the sub-agent store, so their use appears only as `searched` or `read`.

Per-turn memory selection (`selectRelevantMemories`) is judged from the current
message plus the conversation's two turns before it. Ranking uses a derived
index at `search/memory-index.db` in the Ave home
(`src/memory/retrieval/`): SQLite FTS5 BM25 over terms from a pluggable text
normalizer (default: `Intl.Segmenter` words, NFKC and case folding, light
Korean particle and English inflection folding; adapters register by id). The
current message and the three-turn text are ranked separately and fused by
reciprocal rank. Semantic recall is optional (`features.memoryRetrievalEmbeddings`,
default off): when on, the memory map's local model (multilingual-e5-small)
embeds notes and the query through the memory-map runtime, so the same
inference route admission, model verification and inference child apply and
main never loads the model. The verified model folder is re-hashed only on
first use or when its files' identity (inode, size, modify and change times)
changes, and the hash stops on abort. On macOS and Linux retrieval keeps one
warm confined child (`InferenceSession`): the model files are streamed and
loaded once, later requests carry only a task, admission is checked before each
request and before each result, a turn's query goes before queued backfill,
and the child stops on idle, a model change, a stuck request, the setting
switched off, or quit. On Windows each request keeps its own child, because a
result is committed only after that child's exit is confirmed. Note vectors are
float32 BLOBs in the index, filled in the background (aborted when the setting
is switched off or the app quits); a turn waits at most 3 s for its query vector, and
notes join the cosine ranking only above the model's calibrated similarity
floor. A missing model, a refused route, a failure or the deadline makes that
turn rank by BM25 alone, with a log line. `memory_search` adds, after the
ranked hits, every note the earlier substring matcher would have found. The
note files stay the source of truth: before every query the index is
reconciled against the directory listing (names, sizes, mtimes, no opens), Ave's
own memory writes update it directly (`memoryNoteChanged`), and a missing,
corrupt, or differently built index is rebuilt from the files with a log line.
Note provenance is checked in the one note read the index and the re-checks
share, so a held-out note is never indexed, embedded or injected; when the
provenance manifest changes (or after the one-shot re-admission) the next
query re-reads every note, and a ranked note whose re-read fails is dropped
from the index at once. The index decides nothing about scope: it filters with
the same prompt-visibility rule as before, and each selected note is re-read
and re-checked on disk, so only selected notes are opened. If the index cannot be
opened at all, selection injects nothing and logs an error; note writes never
fail because of it.

Managed memories are either global or scoped to one project, and the default
project (identified by its path) is an ordinary project scope: its memories are
not global and do not feed the global long-term overview. Global memories apply
in every project. Saving from the UI always names the target scope.

Each managed memory has an append-only change history (created, updated,
retired, deleted) that records who acted. Rows keep only a
masked, bounded title and excerpt of the changed text. Deleting a memory
removes that text from its history rows and keeps what happened, who did it,
when, and a digest. If the text cannot be removed, the delete fails. The
history file is size-capped, and a read reports where rotation cut it. A
failed history write never fails the memory change, and later reads of that
memory report its history as incomplete. A crash between the memory write and
its history row leaves no row and no mark.

Memory note provenance (owner decision 2026-12-21). Each note in the user's
`memories/` store (every `memories/*.md`, dot names and any letter case
included, except the `MEMORY.md` index; the store and the manifest share this
one name rule, so a file the store reads is never ungated; retired copies in
`memories/retired/*.md` follow the same rule) has an entry
in the home content trust manifest: the SHA-256 of the bytes Ave last wrote,
recorded through the manifest's write intent like any covered input and dropped
when Ave deletes the note, before the file goes, so a delete that cannot record
the drop fails with the note still in place. A note enters a turn's prompt, the long-term
overview sources, `memory_search`, `memory_read`, the memory map and
id-based updates only when the bytes read match that entry; the check hashes the
bytes already read for parsing and opens nothing more (about 3 µs per note,
measured by `scripts/perf/bench-memory-provenance.ts`). A note without a
matching entry (dropped into the folder, edited outside Ave, written by an
older build, or in a home whose manifest is refused) is held out: it is kept,
listed by masked title in the memory panel, and grants nothing. A same-title
save then creates a new note instead of inheriting the held-out note's
metadata. Note entries are not review inputs: they never make home trust
pending, never force confinement and never appear in the home review. The
first attended turn of a boot whose home review is settled (not pending)
re-admits, once, each held-out managed
note whose newest change-history row is not a deletion, has no failed or
unreadable row, and names the same body digest, masked title and scope; the
manifest then records `memoryNotesReadmitted` and the history is never an
admission source again. A history read that fails leaves the window open for
the next attended turn. A fresh home and damaged manifest bytes start with the
window closed. An absent manifest on a home with content (a home from before the
manifest, or one whose manifest was deleted) starts with it open, but that home
review is pending, so re-admission waits until the user has settled it. Id-less legacy notes, generated overviews and
notes whose rows predate the change history (added 2026-11-04) or were rotated
out of it have no such row and stay held out; there is no approve path for them. Known limit: `history.jsonl` is not itself a trust
input, so before re-admission runs a writer who can add a note can also add a
matching row; deleting the manifest to reopen the window first makes the home
review pending. Side-chat and sub-agent stores live in
their own namespaces and are not under the manifest, as their indexes are not.

Memory writes after external content (owner decision 2026-12-21). A turn that
called an MCP or plugin tool, a builtin that reaches a model-chosen URL (web
search, web fetch, the browser tools), a builtin surfacing MCP server data, or
a builtin that declares an external-content result (`terminal_run`,
`terminal_read`, `skill_read`, `skill_load`, `agent_spawn`, `agent_send`,
`agent_status`) carries the memory
taint `external-tool-result` for the rest of the turn, as Codex
`memories.disable_on_external_context` does. A tool the registry does not know
counts as external. `read_tool_result_chunk` re-reads an earlier result and is
as external as the tool that produced it; a result whose producer the session
history does not name counts as external. `memory_write` and `memory_delete` refuse with that reason
and tell the model the user can ask in a fresh turn, and automatic capture is
skipped. `/remember` runs as a command turn that calls no tools, so it never
carries this taint. The taint does not change the turn's permission
trust origin or skill-memory evidence. The permission rule "Work after reading" reads it:
a turn that carries it keeps asking before work that follows a file read. The taint is per turn, as the
owner decision states, so external content an earlier turn left in the
conversation does not block a later turn; a turn that resumes an interrupted
turn continues it and inherits the taint when the interrupted part called such
a tool. Any call taints, refused and failed ones included. The taint applies from the
next model round: a `memory_write` issued in the same round as a `web_fetch`
still saves, because the model chose it before reading that output; every
later round of the turn is refused. Local builtins
(`read_file`, `grep_files`, the sandboxed shell, including a `curl` it runs)
do not; their output keeps the existing project-file rules.

Memory upkeep is automatic (owner decision 2026-12-21): the system, not the
user, deduplicates, merges and forgets. The judgement is delegated to the
memory manager model, a system subagent chosen in Settings (LLM, "Memory
management model", `llm.memoryManagerModelSelection`). It is stored and resolved
like the compaction model, through the shared system subagent resolver: null
follows the chat model and route; a saved destination is used only as itself,
and when it is unavailable the call fails rather than falling back to chat. The
capture, consolidation, write-decision, retirement and harvest reviewer tasks
run on it; preference refresh, recap and skill lessons stay on chat.

- Write decision. Every new memory (`memory_write` without an id, automatic
  capture, `/remember`, the pre-compaction harvest) is decided after the caller's
  existing checks (taint, approval, DLP, size and marker rules). The host sends
  the candidate and at most five related memories from the candidate's exact
  scope (a project candidate never sees global or another project's memories;
  derived overviews are never offered), scrubbed, as JSON data. The model answers
  ADD, UPDATE one id, MERGE ids (the first survives), DELETE ids (add the
  candidate, retire those), or NOOP naming the id that already holds it, with a
  reason and an optional `expiresAt` at least one day ahead. The host refuses
  any id outside the set it sent, repeated ids, edits to pinned memories, unsafe
  text and bad expiries. Each related memory is shown at most 600 characters
  with secrets masked; one shown cut short or masked is marked partial, and
  UPDATE or MERGE naming it is refused, because a rewrite replaces the whole
  note. The rewrite then applies under the store lock only if the note still
  holds exactly the text the model saw and is not pinned, so a note edited or
  pinned while the model answered is left alone; a note the user wrote keeps
  source `user` when a capture or tool save is folded into it. No related memory
  means ADD without a model call; no model, a request failure, an invalid answer
  or a refused rewrite all add the candidate as a new memory with a logged
  reason, so a memory is never dropped. When the selected model cannot be
  resolved, the save notice says so. The write decision does not queue behind
  idle consolidation: it runs beside the reviewer's serial queue. An update by
  id is the caller's own decision and goes to the store directly. Related memories come
  from a lexical lookup behind `MemoryRelatedLookup`, which a retrieval index can
  replace.
- Retirement. MERGE, DELETE, the lifecycle pass and expiry retire softly: the
  file moves byte for byte to `memories/retired/` beside a JSON record (id,
  title, scope, time, reason, `memory-manager` or `expired`, superseding id).
  The move goes through note provenance: the copy's digest is recorded under
  `memories/retired/<name>.md` in the home manifest and the active note's entry
  is dropped before its file goes. A retired memory leaves selection, search
  and the index; its history gains a `retired` row and keeps its text, and the
  one-shot re-admission treats that row like a deletion. Retirement stays
  automatic but is visible and reversible: the save notice names what a save
  retired and its undo restores them; the memory panel lists retired memories
  of its scope (masked title, reason) with a restore action. A restore puts the
  copy back under its original name with its id (without an end date that has
  passed), admits it through provenance, records a `restored` row, keeps a
  memory the user brought back out of later lifecycle passes, and is refused when the copy's bytes no
  longer match its recorded digest or its title is in use again. Pinned memories
  are never retired or given an expiry.
- Idle maintenance. Capture, the lifecycle pass, preference refresh and
  consolidation run in that order while the computer is idle, not on battery,
  and no chat, routine or sub-agent turn runs; the last two are on by default
  (`features.idlePreferenceRefresh`, `features.idleMemoryConsolidation`), and a
  notice says so once, and these two wait until the person has used an Ave
  window with that notice in the inbox. Each step stores the fingerprint of the sources it had
  answered in `memories/idle-work.json`, so unchanged sources are not sent
  again, also after a restart. The person's return, battery power, sleep or quit
  cancels the open request and changes nothing; a busy CPU alone does not. The
  profile is replaced only by a complete answer; an answer that ended at its
  output limit is refused, and that profile is left alone until it changes. The same file keeps the last
  thirty changes for thirty days (profile, overview, retirement, end date); the
  memory panel lists them, and each can be undone unless what it wrote has
  changed since.
- Lifecycle pass. Before consolidation in each idle maintenance cycle, at most
  once every six hours per scope (global and the current project; the last run
  per scope is kept in `memories/lifecycle-state.json`, so restarts keep the
  cadence), expired
  memories are retired without a model, then the newest thirty memories of the
  scope go to the model with how many recent conversations each went unused
  (from `usage.jsonl`, within the window the capped log still covers). It names
  memories to retire (stale, contradicted, superseded) and time-bound ones to
  expire, at most ten in total across both lists, each expiry at least one day
  ahead. One invalid item refuses the whole answer, and a failed request
  retires nothing. Unchanged memories are looked at again once a week.
- Capture. A short reply (at most 24 characters and four words) is reviewed
  together with the question that ends the assistant answer just before the
  turn's row; the memory must be what the user affirmed, with evidence quoted
  from either. The pair is reviewed only when automatic capture admitted the
  question's own turn (keyboard input, complete, no taint of any kind), and a
  question from a turn that called an external-content tool is never offered,
  so a per-turn taint is not carried into the next turn. Before compaction rewrites history, the user rows it drops are
  queued for one harvest. Rows carry no input origin, so the harvest reads only
  turns automatic capture itself admitted (keyboard, complete, untainted,
  DLP-clean), held in process memory, newest first up to 6,000 characters; it
  never reads tool, file, web or host-injected text, and it runs in the capture
  queue so it cannot fail or delay compaction. Each harvested memory passes the
  same checks as a captured message and then the write decision.
- Cache. The long-term overview in the system prompt is frozen per conversation:
  a memory saved mid-session no longer drops it (the overview's source
  fingerprint changes, which used to remove it and change the cached prompt
  once). Removing memory text (delete, retire, a user's rewrite, an undo)
  re-reads it at once.

A memory learned in a conversation records where it came from: the session id
and, when one exists, the id of the user message that opened the turn. It
stores ids only; the quoted text is read from the session when shown, so the
memory store never copies conversation text. The origin comes from host
metadata only, never from model or renderer input, and a direct save from the
memory UI has none.

### Owner decisions on memory

Changing these two sentences needs an owner decision. They came word for word from the [permission decision tree](permission-decision-tree.md) on 2026-12-25 and change no permission decision.

- **Memory after external content (owner decision 2026-12-21):** a turn that took in any MCP or plugin tool result, a web search, web fetch or browser tool result, or another tool result Ave marks as external content cannot write or delete memory (`memory_write`, `memory_delete`) and gets no automatic memory capture, as Codex `memories.disable_on_external_context` does; the refusal names that reason and that the user can ask in a fresh turn. This only narrows the memory tools; the permission decisions of a turn with outside content are in the [decision tree](permission-decision-tree.md#after-reading), and its trust origin and skill-memory evidence are unchanged.
- **Memory note provenance (owner decision 2026-12-21):** a note in the user's `memories/` store enters prompts, or `memory_search` and `memory_read` results, only when its bytes match the digest Ave recorded in the Ave home trust manifest when it wrote them. A note without a matching digest is held out and listed, never deleted, grants nothing and does not make Ave home trust pending. Notes from before the digest existed are re-admitted once, at the first attended session with no pending Ave home review, only when Ave's own change history vouches for them.

## Insights

Insights is the default home for calendar-based activity review:

- calendar heatmap for token usage;
- selected-day usage details;
- daily LLM narrative with deterministic fallback;
- starred items for the selected day;
- conversation and project activity summaries.

Token usage covers the main, side chat and subagent conversations and the model
calls Ave makes on its own, such as memory work, compaction and permission
review. Those calls have no transcript, so each is recorded when it ends in
`usage/background.jsonl` (`src/engine/background-usage-log.ts`): counts and price
only, never text, names, paths or ids. The usage page lists them by kind and
counts them in its totals (see `docs/references/observability-guide.md`).

Daily narratives are generated through host IPC and must fail closed to the
deterministic UI fallback when no provider is configured or generation fails.

## Work Board

The Work Board is a host domain, not only a plugin. It stores items, activity,
reports, and work-flow memory under host-managed storage. Reports default to
English prompts and English seeded examples. Per-project report paths use the
normalized project key.

The work board can still integrate with plugin and subagent flows, but the host
owns storage, approvals, and audit.

Item runs execute as sub-agent sessions whose origin names the item
(`work-board:<itemId>`), so their conversations live in the isolated sub-agent
namespace, never in the main chat store. As soon as the plan child links, the
engine records it as the item's `runSessionId` and emits a `planning` progress
event carrying that id, so a board opened mid-plan can claim the child's tool
approvals. The engine replaces it with the
execute child's id, and emits an `executing` progress event carrying that id,
as soon as the execute child links (before its first round). Each link write
changes only the session id and appends no activity entry. If it fails, the
run settles as an error even when the child finished: a run whose session the
board cannot record is not reported as completed.

While the execute child runs, the local user can steer or stop it
(`ave:work-board:steer-run`, `ave:work-board:cancel-run`). Both are internal,
sender-validated channels from a board window's main frame that require a
consumed keyboard gesture (`CHANNEL_GESTURE: "required"`); a call without one
is refused, not downgraded. The engine resolves the child from its own record
of the item's execute child, never from renderer input. A steer is queued for
the child's next round boundary as host-fenced guidance with no principal and
no sender prefix, so it neither grants the child user-keyboard capabilities nor
raises an other-principal floor; nothing is stored for a later resume.
Acceptance (`ok: true`) means queued, not delivered: if the child's turn ends
before its next round boundary, the steer is dropped and only the audit records
it (`work-board:steer:deferred:<reason>`). The board learns either outcome from
a `runProgress` event carrying only `steer: {messageId, status}`: `delivered`
names the turn that took it, `dropped` names the loop's reason. Such an event
is never the run's phase. A second stop while the first is unwinding is the same stop. A stop
uses the ordinary sub-agent interrupt, and a run the user stopped settles as
`cancelled` (shown as stopped, not as an error). Planning and plan approval
are not steerable or stoppable here. See
[permission-decision-tree.md](./permission-decision-tree.md), S→T and the
"Delegated work" note; the tree is unchanged.

Plan approval is a work approval, not a tool-approval card (owner decision
2026-11-04; [permission-decision-tree.md](./permission-decision-tree.md),
"Work approvals"). When the plan child finishes, the engine stores the plan and
a pending `planApproval` on the item in one write and the run returns
`awaiting_approval`; nothing waits in the approval gate, so there is no timeout,
and a restart keeps the pending plan (boot reconciliation leaves an
`awaiting_approval` run alone only while its plan, run id and pending decision
are whole and the plan hash still matches; anything less becomes `error`).
A template run has the same boundary for its stages:
`ave:work-board:decide-stage`, `ave:work-board:decide-join` and
`ave:work-board:retry-stage` (internal, sender-validated board-window main
frame, `CHANNEL_GESTURE: "required"`) carry the run id, the stage or join id,
the attempt and the hash the card showed, never the output; the stage scheduler
checks each against the stored run before anything changes. The scheduler
reads the pin, the source, the stage runs, the joins and the gates of a run
only through its run-state seam (`src/work-board/workflow/run-state.ts`), keyed
by run id; a board row names its run by id and nothing on the row is read as
run state. The seam is the board store's covered run file
(`work-board/workflow-runs.json`). The write that ends a run stores the final
stage states and `settled` together in that file; the board row is written
after it and only shows it, so after a crash between the two writes boot
restores the row from the record. A run a restart left unsettled is shown as
resuming (`templateRunState`, added by the host on every list and get, never
taken from a row) until the scheduler has taken it over; nothing starts by
itself, and the user continues, decides or stops it. Deleting a run's row
cancels the run and interrupts its live stage children.

A stage with pinned output declarations can use `stage_request_output` to
record a request for its human gate. The host matches the tool and its owner
exactly and records canonical arguments that the ordinary approval card can
show in full. Tool operand declarations are display only. The desktop stage
gate shows the full request and binds the decision to a native gesture, the
stage result digest and the output digest. A click or keyboard gesture can
approve the gate or retry a tool output. The host computes the output digest
from the stored stage result and requests and keeps it in memory.

After recording approval, the host invokes each declared tool through the
ordinary permission tree as another principal, with the deciding window as the
approver. The call uses the authorized project root or the default workspace.
The ordinary card shows the arguments the handler receives. A hook that changes
those arguments prevents dispatch. The tool reads any file named in the
arguments when it runs, under its ordinary permissions and confinement. The
host records the path as text and does not bind file contents to the approval.
A Stop cancels the open output card and records the output as interrupted. Row
removal cancels the card and leaves no output outcome. An execution left pending
is never replayed at startup. A user can retry a failed or denied tool output
under the same approval binding.

A push request binds a configured remote's one resolved, sanitized push URL
and the run ref's commit. The host accepts HTTPS and SSH destinations and
refuses local transports at intake and launch. The resolved URL and locked
run ref must still match the approved URL and commit. The host checks configuration
rewrites and effective URL-scoped HTTP settings, and suppresses inherited push
options. It holds the run ref during transport and cancels transport if the
lock process exits early. The push uses the approved commit as its source
and the same-named run branch as its sole destination, without force or
tags. A subsequent push requires a new request and approval.

`ave:work-board:decide-plan` (internal, sender-validated board-window main
frame, `CHANNEL_GESTURE: "required"`) carries the run id, the hash of the plan
the card showed and the decision, never the plan text. The store checks all of
them, and for approve also that the item's title, detail and project still
match the snapshot the plan prompt was built from, so an edit made while the
plan child was still planning leaves the plan stale (`plan_stale`), inside the
board lock, and
writes the decision before anything acts on it: approve moves the run to
`executing` in that write, so a second approval finds nothing pending. Approve
spawns the execute child; request changes (a note is required) re-plans the
same run with the prior plan and the note as host-fenced non-principal
guidance, so the plan child's permissions do not change; reject ends the run
as `denied`. The continuing run broadcasts its own `run-started` (`resumed`)
and `run-finished`. The audit records `work-approval:decided` with the run, the
plan hash prefix and the decision, never the note. Run fields and
`planApproval` are engine-written: `ave:work-board:update` refuses any field
other than title, detail, due date and priority.

Briefing runs
(`work-board-briefing:<kind>`) are not runs of an item.

Work approvals ("확인 필요" in the UI) are work-level decisions, separate from
tool-execution approvals, which stay in the conversation's ApprovalDock.
`ave:work-approvals:list` is a read-only projection over the stores that own
each decision. It covers open work proposals (`unscoped`) and routines needing
attention (`global`). A routine needs attention when plugins are missing, a
held-back plugin id is invalid, or its last run failed and the failure is not
acknowledged. A failure is listed even on a dismissed record (a shutdown routine
stays dismissed after it fails). `ave:routines:ack-failure` clears exactly the
failure the card showed, by its `firedAt`, and returns `routine-failure-stale`
when a newer failure replaced it. A successful or notify-only result is not a
decision and is never listed. Plan approvals (project-scoped) join with WA-1.
Memories save without approval, so they are not a source. The list returns
the requested project's items plus the unscoped and global ones, with a `total`
across every authorized project for the title-bar badge. Titles and summaries
are DLP-masked. Views are built field by field, so
a routine prompt or a proposal task brief never crosses this channel. A missing
source store is a `work-approvals-source-unavailable` result, never a silently
shorter list. Each source store signals after its own write, whichever path made
it (IPC, plugin HostApi, scheduler). The boot step `wireWorkApprovalsChanged`
subscribes to those signals and broadcasts the payload-free
`ave:work-approvals:changed` so windows re-list. Actions stay on each source's
own channel.

## Conversation List

Every conversation the app keeps is listed in the sidebar's conversation tab.
They do not all live in one place: the app runs three separate `MemoryManager`
instances — the main store (`~/.ave/sessions/`), the side-chat store
(`~/.ave/side-chat/`) and the sub-agent store (`~/.ave/subagent/`) — and a
listing of one of them can never see the others.

`ave:chat:sessions` federates them. Its `families` option selects which
conversation families to read; each store is listed by its own manager, every
row is stamped with its family by the one classifier (`sessionFamilyOf`), and
the rows are merged into a single list ordered by `modifiedAt`. A request that
names no family is answered from the main store alone under its `kind` filter,
which is what every caller but the sidebar wants.

Each store receives the same bounded row limit and time cursor. The federated
rows are sorted by modification time and id, then limited again. The last row
in `sessions` remains the continuation cursor. Primary-page summary reads stay
bounded by the requested page. A sidebar query also returns one complete projection of
page rows, running or attention rows, and their full same-project ancestor
chains. Ancestor recovery guards cycles and reports ancestry beyond 64 levels.
Main slices conversation and open-surface roots per project while retaining branches with running,
attention or selected descendants. Running and attention flags are read after
the asynchronous structure reads and returned with the rows.

The tree is project → conversation → the conversation's sub-agents and the
terminals and pages it created. Owner decision, 2026-12-11 (card answer "대화 아래
중첩 (권장)"): "프로젝트 → 대화 → [그 대화의 서브에이전트 대화 + 그 대화가 만든
페이지/터미널]". It revises the 2026-11-05 layout (commit 64ed41100), which put a
project's conversations and every open surface in one flat list.

- **Creator.** A surface's creator is main's durable owner of the tab: the agent
  session that opened it, and that session's direct parent for a sub-agent's tab.
  The renderer sends it with each surface in the sidebar query as `creator`.
  Today only an agent's `browser.tabNew()` records one; a terminal has no creator.
- **Placement.** A created surface sits under its creator when that conversation is
  listed in the same project. Otherwise it sits under the creator's parent, the
  same fallback as sub-agent nesting. Otherwise a work-panel tab sits under the
  conversation whose panel holds it (`panelOwner`, below). A main-area surface the
  user opened stays at the project root, as does one with no listed creator or
  panel owner. An archived conversation is not listed unless the archive is shown
  or the list keeps it as context (selected, kept, or the parent of a running or
  waiting conversation); until then its surfaces stay roots. Main and the renderer
  apply the same rule, so both count a surface the same way. A `creator` or
  `panelOwner` that is not a session id refuses the query. The browser registry
  refuses such an actor where it enters, and the state parser where it is read, so
  an odd id fails at its producer rather than as a whole sidebar query.
- **Cycle guard.** A surface whose parent chain runs back through its own pane chat
  also stays at the root. This covers a pane chat that loaded its own blank page.
- **Paging.** A nested surface is not a root. It takes no place among the recent
  rows (`TREE_RECENT_LIMIT`) or main's page, and is listed whenever its conversation
  is. A kept nested surface (on screen, asking for attention, or exited) keeps that
  conversation in the list, as a running sub-agent keeps its parent.
- **Expansion.** A conversation's branch follows the sub-agent rule. It is open while
  the conversation is selected or the user opened it. It is also open while a row
  below it is selected or running, or is a terminal or page the window shows.
- **Pane chats.** A surface's pane chat stays under that surface wherever the surface
  sits.
- **Recency.** A surface counts as used when it is shown, and when an agent starts
  acting in it: a browser action, or an agent taking a terminal. So a root-level
  surface the user opened rises when an agent works in it.
- **Work panels.** A conversation's work panel (its side-panel terminals and pages)
  belongs to the conversation, not to the pane. Owner decision, 2026-12-11: "작업패널
  소유는 대화입니다. 칸을따라가는건 오동작임".
  - *Switch.* When a pane switches from conversation B to A, B's terminals and pages
    leave the pane's tab store for B's parked panel (`conversation-panels.ts`), and
    A's parked panel comes in. Records move; shells and guests do not. A parked
    terminal keeps its shell, and the registry keeps a parked page's guest live.
  - *Return and other panes.* Returning to B brings back the same tab ids, the
    selected tab and the panel's open state. A pane always takes its conversation's
    parked panel, so a conversation opened in another pane brings its panel there.
    A pane that closes parks its conversation's panel. A parked page is handed over
    live: the store that takes it lists it at once, so the web-surface layer never
    sees it in no store and its guest is never retired.
  - *No conversation.* A pane that shows no conversation (between B and C) parks B's
    panel at once and holds what is opened meanwhile for the next conversation it
    shows. A pane that closes showing none gives its tabs to the window as the user's
    own top-level surfaces in the default project. Tabs handed over before the
    project list loads wait for it, their pages kept live; none is closed. So do a version 2 pane's waiting
    tabs when that pane closes before showing a conversation.
  - *What stays.* A pane's own file, preview and launcher tabs stay with the pane.
  - *Sidebar.* A sidebar click on a parked tab opens its conversation on that tab.
  - *Agent ops.* An agent's select of a parked page changes only what the panel
    shows when it comes back, and its close closes the page. Neither puts anything
    on screen.
  - *Ending.* Deleting a conversation closes its panel: parked tabs at once, and the
    panel a pane still showing it parks when it lets go. The deletion is remembered
    only until the last such pane lets go. An archived conversation keeps its panel
    parked.
  - *Main.* Main treats parked tabs as side-panel tabs (placement `side-panel`)
    while no pane shows them.
  - *Persistence.* The saved layout (version 3) keeps `panels` by session id. A
    version 2 layout is read as version 3. Its pane-keyed `sideTabs` wait until
    that pane shows a conversation, then become that conversation's panel
    (`assignPaneSideTabs`). Tabs of a pane that shows none, restored or opened while
    it shows none, are saved in `sideTabs` under that pane. Two panes showing one
    conversation save one panel with both panes' tabs.
- **ARIA.** Every tree row carries `aria-level`, `aria-setsize` and `aria-posinset`,
  counted among the rows under the same parent, as VS Code's `abstractTree` and
  `listView` set them. Section captions are not rows. The roving tab stop is the row
  keyboard focus last stood on. A selection made while no row holds focus moves the
  tab stop to the selected row, which is the open sub-agent when there is one.

Activity, start and completion events are re-query hints. Session hydration
starts the first query; title and deletion handlers request the same refresh.
The renderer coalesces them into at most one query in flight and one pending
query. The request sequence advances when a query starts. Coalesced hints
leave the in-flight response eligible to replace the entire sidebar state
for the requested slice and its required branches and ancestors.
It applies no event deltas or separate activity snapshots. Expanding a parent
adds its id to the next query, which loads direct children by parent id and
returns the complete projection again. The same request ordering covers
successive expansions of each parent.

| Family | Store | Row | Opens |
| --- | --- | --- | --- |
| `main` | main | chat glyph, the conversation's title | the conversation, in the focused tile |
| `routine` | main (`sessionKind: "routine"`) | routine glyph, the run's title | the run, through the same session-load path the routine panel uses |
| `work-board` | sub-agent (origin names an item) | work glyph, the item's title | the board item, newest run transcript expanded |
| `subagent` | sub-agent | child title, nested beneath its parent | read-only child transcript |
| `side-chat` | side-chat | side-chat glyph, nested under its live pane or listed ordinarily | the bound live terminal or page and its pane chat; with no live pane binding, the conversation and its side-chat tab |

Ordinary child sessions use the `subagent` family. The list carries their existing
host-written `originSessionId` from the sub-agent store; checkpoint ancestry is
unrelated. The sidebar nests them beneath a listed parent in the same project,
without moving an orphan or a child from another project out of its own list.
Branches default to collapsed away from the selected parent and stay expanded
while a descendant is selected or running. The existing tree levels, roving
focus and arrow navigation apply to these rows too. A child opens the read-only
transcript viewer. Reading a child of an inactive or deleted parent requires
proof of the exact origin-child relationship from host-written metadata through
an explicit sidebar read scope. Tile and side-chat transcript reads retain their
active-parent requirement; sidebar reads never use transcript references as an
ownership substitute.

Only a `main` row carries the main store's actions. Every other family is
read-only in the list — open, and nothing else: no rename, archive, pin, delete
or drag, because those actions target ordinary conversations in the main store.
Main hides archived branches unless they are selected or contain a running or
attention session. Required archived ancestors carry `context: true` and keep
their archived styling. The renderer draws every returned row and partitions
the projection into project and pane groups.

A side chat records the conversation it was started beside as its
`originSessionId`, written by the host on the turn that first gives the side
chat a file. The ordinary side-chat row uses that origin when it opens. A side chat whose
conversation is not in the list remains reachable in its own right.

A pane chat is nested beneath its terminal or page row only when its host-recorded
`paneTabId` matches the live surface inventory and the host's current,
window-scoped session binding snapshot. It is excluded from the independent
General and project conversation lists. Creator ownership may place the surface
inside a project; the pane chat still belongs beneath that surface. Closing the
surface ends the live binding and the host archives its chat. The retained row
appears in its ordinary project or General location only under Show archived,
with a localized former-terminal or former-page caption. It remains openable
through the ordinary side-chat route. The archive toggle remains reachable even
when all archived rows belong to projects. Stored pane identity is provenance,
not authority to reopen a closed surface. Starting a new pane chat clears the
previous chat’s pane identity.

Until the first valid host binding snapshot arrives, pane-bound session rows are
omitted. Unarchived pane chats without a matching live surface and binding in
this window are also omitted: the global session list can include chats active
in another window. A window-local absence never establishes that a binding has
ended; the former-chat caption requires the host’s persisted archival state.

A terminal or web pane opens the side chat in its own panel (the header's
panel toggle), beside the page or terminal, as that pane's own conversation.
Each open pane chat has its own conversation loop, made on its first turn and
kept by main per window and pane tab (`paneChatLoops`); the side panel's chat
keeps the app's side loop. Pane chats and the side panel therefore stream at
the same time, and each refuses only a second send on its own loop
(`streaming-active`). There is no cap: a pane loop lives only while its pane
is open, and ends with the pane, its window, or the app. All of them write the
side-chat store. A pane's turn binds its session to the pane's tab
(`browserTabRegistry` bound conversations), and the session's row records the
tab (`paneTabId`), so a restart reopens each restored pane on its conversation
(restored tabs keep their ids). A turn from a conversation's side panel runs
on the side loop in the session its view shows; a conversation a pane holds
is refused there (`session-open-in-pane`). The refusal names its owning pane tab
only in that pane's window; the renderer checks the live tab inventory before
offering Open, independently of the conversation list's current page or filter.
Explicit host refusals are operation notices; unknown execution or transport
failures remain stream errors even before the first stream frame.
Hiding or unmounting a pane chat
does not abort its turn. Its renderer transcript subscription follows the tab's
lifetime; returning to the chat reattaches to that transcript. Reopening a pane's chat reads its
history (`ave:sidechat:pane-history`); the chat's New starts the pane afresh
and the pane's close ends it (`ave:sidechat:end-pane-chat`), stopping only
that pane's turn and archiving a closed pane's conversation. A pane that ends
while its conversation is loading sends nothing (`pane-chat-ended`). When an
authorized `browser_tab_close` destroys an agent-owned pane's page, its turn
runs to its end before its pane chat ends. Releasing a borrowed user tab keeps
the page alive.

Browser tools called without a tab id act on the bound browser
tab, and sub-agents inherit it through their hosting session; a bound tab that
is gone, or of the other kind, is an error, never another tab. A click uses
touch input, which the window routes through its one touch sequence
even when sent through the page's own protocol session; so each press runs
alone in its window, a started press always ends, and a press counts only when
its own page reports it and no other page of the window took a touch. A conversation
that is not a pane's uses the active browser for browser tools. The exact terminal pane chat can run a command in its bound host shell under
its user-owned surface choice and host control lease. The pane chat claims its session's approval cards,
so the window's lane does not draw them again.

## Browser And Terminal Workspace

Chat, browser, and terminal remain simultaneous workspace surfaces. Side/main
placement is presentation state: moving a pane preserves its live browser guest
and its one host shell. The [workspace guide](../guides/browser-terminal-workspace.md)
explains the user workflow; [permission policy](permission-policy-design.md#shared-browser-control-and-effects)
owns consent and effect checks. These contracts describe code behavior; native
interaction and provider-authentication validation remain separate evidence.

### Browser control and tab lifetime

The browser sandbox and context isolation are always enabled. Agent authority
is an additional host-owned layer in `src/shared/browser-surface.ts` and
`src/main/browser/browser-tab-registry.ts`; selecting Human mode never removes
the browser sandbox. Origin approval authorizes an operation on a page, not a
complete network firewall for that page.

The registry publishes revisioned state with `human`, `agent-active`, and
`human-paused` modes. Recognized human page input, Stop, and user navigation invalidate
pending agent effects and persistently pause mutation. Read-only observation
still follows normal policy. Only explicit Resume in trusted browser chrome
can restore eligible control; a tool, navigation, or a later turn cannot resume
it. Document and control generations bind actions and approvals, so a stale
approval does not survive pause followed by Resume. Renderers subscribe before
their initial state fetch and ignore older revisions.

Resume records a host notice for the controlling conversation and registry tab,
including a tab with an opaque origin. Each Resume replaces the pending notice
for that conversation and tab with one for the new control generation. Request
assembly projects each pending notice once, reusing any retained copy of that
generation. A new notice goes with the first browser tool result of the round,
including refusals, or in the round's user-role host context. After a successful
provider response, the conversation stores the projected parts in history and
acknowledges the generations carried by that request. Until that response, Stop,
request failure and history rewrites leave the notices pending.

Page input and navigation on a handed-back HTTP(S) page require a successful
snapshot by the acting conversation after Resume, at the current document and
control generations. The first such snapshot uses a fresh outline for the
requested view. Partial results count, including oversized results with a
preview and a handle for reading chunks. Snapshot execution establishes
freshness independently of history compaction. Oversized hook feedback is
omitted when it would displace the snapshot. Element refs from before Resume
expire. New tabs and existing blank tabs can load their first HTTP(S) page
with destination approval.

An admitted mutation blocked on Human control waits up to 90 seconds for
Resume on that conversation's tab. Resume completes the waiting call with a
request for a fresh snapshot, and normal notice delivery applies. The original
action remains stopped. Resume never enqueues a turn.

Native mouse receipts do not expose an injected-versus-human source bit. Ordinary
pointer/range drag uses host-armed one-shot correlation of the exact live guest,
button, coordinates, click count, down/up phase, and order. Each expectation
expires after one second within a maximum five-second sequence, with one
mouse/wheel watch per owning window. A mismatch pauses mutation. Wheel gestures
must follow a marked native wheel event and the expected begin/update/end
sequence. Keyboard input retains its debugger-source flags.

HTML5 text drag has a separate guarded path because a native renderer may finish
the drag without a raw mouse-up receipt. A generic input acknowledgement is not
proof that release or drop was delivered. The host instead correlates a
browser-originated `dragIntercepted` event with the observed source press and
the same live guest, document, lease, and endpoints. It captures one bounded
text-only payload and reuses that immutable payload for guarded enter/over/drop.
Ordinary pointer/range drag still requires native down and up receipts.

This is bounded correlation, not perfect provenance: a human click at the same
expected coordinates/button/phase during the armed interval is indistinguishable
through the native API. Extra or mismatched observable input still interrupts,
but the host cannot promise that every simultaneous human click wins. Stop and
trusted-chrome navigation remain explicit takeover controls.

Creator identity is durable and distinct from the current control lease. A
lease identifies the actual conversation actor, its direct parent when present,
and an `owned` or `borrowed` lifetime. Window-wide tab discovery grants no
authority over another conversation's tabs. Conversation-scoped `browser.tabs()`
can include the caller's direct children; aggregation uses the stored
direct-parent relation, not a recursive hosting-window ancestor. An owned tab authorizes its creator,
the creator's direct parent, or a direct child whose trusted parent is the
creator. This relation is symmetric across one parent/child step; a grandchild,
sibling, or unrelated session cannot inherit that authority. An existing lease
still excludes a different caller. Release revokes only the matching
lease, so a late cleanup cannot release a newer controller.

Agent-created tabs open in the background by default and remain for human
handoff after a turn. `browser.tabs({ select })` is how the agent shows a page.
An agent's select of a page, its own or a user's page it may act on, records
that page as its working tab and does not wait for the view; it never focuses,
maximizes or replaces what the user is looking at. Later calls that name no tab
act on the working tab, for a pane chat bound to another page and for a
delegated child too, with the usual owner and lease checks on each call. A top-level conversation's
select also asks the window to show the page: a chat-panel host selects the
tab and opens its side panel if it is closed, without moving keyboard focus,
but only while the chat it shows is that conversation. A conversation in the
background, a chat the pane has switched away from, and a page in the main
area (a pane chat's page included, which is already the page in that chat's
pane) change nothing on screen: no panel opens, no pane gains focus or
maximize, and no pane's content is replaced. A delegated child's select only
records its working tab. Below a turn's folded work, each page its
scripts opened with `browser.tabNew()` or `browser.navigate()` is named once
(the `browser_execute` result reports the page it left and marks it opened); its
control to show the page is offered only while a tab with that handle is
still owned by the conversation and still at the address its latest browser
call reported (a click that moved the page counts), because handles restart
at `tab-1` on every app start. The address field and these lines show the
address with the approval cards' `displayUrl` rules, which follow Chromium's
url_formatter, for display only: the host is never unescaped, the username
and password are not shown, and the path, query and fragment decode only
unreserved ASCII and visible characters, never an invisible, reordering,
spacing, default-ignorable or lock-emoji character, a slash lookalike, or a
character whose NFKC form is ASCII punctuation.
An explicit agent close destroys only a creator-owned tab
within that authorized one-step relationship. Closing a borrowed tab
through the tool releases its association and reports that the page was retained.
User chrome close destroys the actual tab; window/app shutdown releases its
resources.

Agent-created pages use independent `WebContentsView` hosts from their initial
blank document. Main owns their lifetime in
[`browser-native-surfaces.ts`](../../src/main/browser/browser-native-surfaces.ts);
user-opened pages retain the embedded webview host. Both hosts use the same
registry identity, side-browser session, sandbox, navigation admission, site
capabilities, downloads, history, page actions and capture services. Creation
requires a current pending agent-tab request or a restored durable creator
binding; renderer metadata alone cannot authorize it. The blank page is bound
and parked before an ordinary browser tool admits and loads the requested site.
The app UI view's provisional `about:blank` document initializes neither the
host API nor appearance readers; its navigated app document receives a fresh
preload. A provisional document therefore cannot act as application chrome.

An independent page retains its native compositor connection and last nonzero
viewport while parked. Its clipping container stays in its actual owning window,
wholly to the left of the window's content area. Native root detachment can lose
painting and input acknowledgements; document visibility
and layout dimensions alone do not establish compositor readiness.
Presentation moves that same container into its pane. Parking first receives the
registry's acknowledgement, then moves the container outside the window.
The parked page cannot receive user pointer input or explicit native focus.
Pane movement, renderer remounts, and owning-window resize or hide preserve page
identity. A remount
reacquires a presentation epoch rather than replacing the document; stale
epochs and placement sequences cannot reattach an old mount. Renderer component
cleanup only parks the page. Explicit tab close, true surface retirement, or
owning-window close destroys it. Serialization and capture density resolve the
registry's logical owner window, independently of temporary native attachment.

The main window's app document is a transparent `WebContentsView` above the
independent page views. [`main-window-host.ts`](../../src/main/main-window-host.ts)
owns this `BaseWindow` composition, its explicit UI `webContents`, resizing,
close lifecycle and native focus. Attaching a page keeps the app document
topmost. The renderer places a page sentinel inside its actual pane slot and
keeps the ancestor branch transparent there; chrome, cards, menus and dialogs
paint normally above the live page. Pane clipping enforces pane boundaries,
while overlays and host drag retain the attached live page. During host resize,
the page stays attached and its viewport follows the pane bounds.
When a floating page crosses its own conversation transcript, only that
registered panel host's transcript paint is excluded beneath the page hole.
Decisions, composer, unrelated transcripts and the live page are separate
surfaces; the exclusion does not clip the page or the app's overlays.

The app document receives UI input. Private preload capture forwards only
trusted pointer events whose topmost DOM hit is an explicit native-page hole;
an overlay intercepts its own area through ordinary DOM hit testing. Main
validates the registered top-level UI sender, attached page identity,
presentation epoch and monotonically increasing pointer sequence before
translating host coordinates with UI zoom. Pointer down records user takeover
and focuses the page; wheel input records takeover without changing focus.
Passive hover and leave update the page without takeover or focus. A gesture
keeps its original down identity through release; cancellation from main clears
only that matching capture, so a late cancellation cannot clear a newer one.
Detachment, presentation replacement, loss of focus or rejected delivery end
stale capture. Host UI drags never become page gestures. Page cursor updates
apply to the matching hole through an allowed CSS cursor set. Valid bounded
custom cursor images retain their logical size and hotspot after native scale
conversion; invalid or oversized data uses the automatic cursor. This path is
unavailable to agent actions.
Keyboard and IME events stay out of pointer forwarding; explicit user page
entry uses native focus. The
[composition acceptance record](../development/browser-ui-layer-acceptance.md)
separates code checks, composed-window evidence and OS focus coverage.

At model-turn end, the host clears that turn's live browser presentation and
returns its idle owned tabs to human control without clearing creator identity,
opener provenance or the retained guest. Human-paused tabs keep their explicit
Resume requirement. Exact-turn held leases retire publicly at once, while a
private settlement fence excludes new actions until the old handler releases;
late release cannot reactivate control. Newer-turn and non-model leases remain
untouched. Subsequent actions still pass the same owner and permission gates.

Agent new-window callbacks queue site admission and tab opening under the
originating command's exact guest and lease. The command awaits that outcome
before releasing control and reports popup errors. Document transitions preserve
that lease lifetime; command failure, takeover, cancellation or lease loss aborts
pending admission before a late grant can be recorded. Adapter cancellation and
the command lifetime both constrain intercepted navigation consent.

Native popups enter the registry only through the validated child-window
callback. They keep the owning window, guarded session, opener relationship,
and sandbox; they can have a tool handle without a renderer tab slot. Popups
start with user permission provenance. Discovery or focus does not inherit the
opener's origin approval or remove sensitive-field restrictions.

Tool `tabId` values are main-issued handles, while browser chrome identifies
slots with `rendererTabId`. `BrowserTabsApi.stop`, `pause`, and `resume` accept
only renderer IDs. These IDs are distinct from main-issued tool handles. The
browser workspace library/find/zoom/preview API addresses the same slots for
both page hosts; a native descriptor carries main-issued page identity rather
than imitating webview methods.

Agent-origin actions on independent pages use page-local focus emulation even
when the page is visible. They never borrow native keyboard focus. Parked
independent-page input records its exact control lease without capturing or
restoring a renderer focus receipt. Page-local focus does not route OS keyboard
input to the page and ends with its action receipt. The exact focused node must
belong to the main document; a null native focused frame is accepted only under
that proof, and a different focused frame remains refused. Guest, document,
control-generation and lease checks remain authoritative.

User entry into a presented independent page uses a main-owned focus operation.
It refuses parked pages and hidden owning windows, records user takeover before
focusing the page, and does not activate a background application. Actual user
focus on the page also pauses agent mutation; agent-marked action scopes do not
count as user focus. User navigation, back, forward and reload invalidate agent
control before navigating. Page navigation invalidates its document/control
state only for a main-frame transition; a child-frame load cannot masquerade as
page navigation or revoke the active action. Development tools remain a user action.

Native edit-menu admission for an independent page requires the registry's
`human-paused` takeover state, an attached page, and actual native focus on both
the page and its visible owning window.
[`native-edit-context-menu.ts`](../../src/main/native-edit-context-menu.ts)
resolves the page's origin from the owning `View` hierarchy and translates the
page-local menu position once. Permission guards and coordinate unit tests do
not establish OS menu placement or foreground input coverage.

The retained user-page webview host keeps its existing focus and parking rules.
Its main-owned `focus` operation resolves the stored renderer ID, visible owning
window and active embedded tab, preserving guest, document, control generation
and lease across awaits. Trusted renderer chrome focuses only the connected
visible webview. Visible-page completion requires actual native guest focus;
keyboard actions independently require `focusedFrame === mainFrame`. Popups
require their registered native focus callback and observed native focus.
Before hiding a visible webview, the renderer waits for main to acknowledge
parking after blocking keyboard input and removing native guest focus. A failed
acknowledgement leaves it visible; showing paints it before clearing parking.
Unmarked native keyboard input to parked guests is blocked, and accidental
focus returns to visible chrome.

Parked webview input retains page-local focus emulation, then reasserts the
current host frame after protocol touch or field focus and awaits the renderer
acknowledgement. Restoration never blurs or refocuses an active editor;
remembered controls are used only when the body or no element is active. The
owning window and renderer document must both hold foreground focus before a
handoff. Main verifies keyboard ownership through the owning host's focused
frame, rather than a child view's shared root-focus bit. Visible embedded input
captures a renderer receipt before borrowing focus. Restoration tries usable
remembered host controls when the old control disappears, refuses a replaced or
hidden previous guest, and preserves deliberate user focus movement. Painting
activity belongs to the physical guest across action adapters; only its final
participant may start the idle grace or restore original throttling.

Managed guest owners share one native destruction subscription. The dispatcher
indexes guest IDs with physical identity guards; each owner has an independent
registration and the last unsubscribe removes the native subscription. Destruction
retires the record before notifying a snapshot of owners, so reentrancy, one
owner's cleanup failure, or an old guest's late cleanup cannot skip another owner
or affect a replacement. Already-destroyed registrations notify immediately;
preview startup releases its returned close disposer before issuing commands or
arming timers if that notification closes it during registration.

Pointer input uses guest-local viewport coordinates. Native node hit testing adds
the measured document scroll offset to that point; host placement is never added.
The exact main-frame subtree and live document lease remain checked before input.
App zoom preserves each guest's independent per-site zoom. Protocol input remains
in guest CSS pixels; native local pointer receipts use guest-zoomed DIP coordinates,
with float32 precision for both the factor and product. Only receipt expectations
are converted, without host zoom or device scale. Zoom must remain unchanged across
pointer confirmation and touch contact; a destroyed guest cannot provide a receipt.

### Typed page actions and browser chrome

The model sees two browser tools: `browser_search`, a local read-only catalog of
the browser API, and `browser_execute`, which runs a model-written script against
that API. Per-action browser operations are not model tools. They are host API
calls made from browser_execute, and each is classified and approved exactly as
before. The API offers typed snapshot, screenshot, navigation, click, text, and
key operations plus hover, drag, native single-select, targeted scroll,
picker-only upload, and exact-origin eval and read-only fetch. Each `browser.*`
call binds its action tool by object and re-enters the standalone invocation
pipeline, so its classification, rules, reviewer, hooks, grants and card are
those of the single action; no registry name resolves an action, so a model call
naming one is an unknown tool. A sub-agent tool scope that names action names
limits browser_execute's calls to those actions and refuses any other; a scope
that names browser_execute alone reaches every action. A refused call or a page
dialog stops the whole script. Every call that has not started its first page action is
stopped, including one still waiting on a card or on a site card inside its handler, and that card is withdrawn; a
call whose page action has started finishes it. A refusal stops the other calls when the host fixes it, before the
refused call's own bookkeeping, post hooks and audit run, so a call approved in between does not act. The script runs in a separate child process, under the offline OS holder
when the host has one. On hosts without the offline holder, the interpreter runs
unconfined in a separate process, and the result, transcript and log disclose it.
Each child runs one script. On macOS and Linux, a conversation's next script may start
in a child launched while the previous script ran, with the same launch, flags and
confinement. Before that child gets the script, the confinement decision is checked when
the run takes it and again once its launch has finished; if either differs from the
decision it was launched under, it is released and the run launches its own child. It is
also released on any sandbox status change, when the session ends, at app quit or after
30 idle seconds. A run that is stopping, or whose session has ended, starts no such child.
Windows launches a child per script.
A script makes at most 60 browser calls within 120 seconds, and its result is
bounded like any browser read. Schemas and execution both validate operands.
Page effects recheck the live document, target reference, recipient, and
control generation.
Every browser tool result, including host validation and action errors, remains
inside the untrusted browser-content envelope. Diagnostics can interpolate page
titles, accessible names and navigation URLs; a host error is not a trusted-text
exception. String bounds and fence neutralization apply inside that same boundary.
The fixed hand-back notice is appended outside the envelope and contains only
host text and the registry-issued tab handle.
Navigation returns after exposed accessibility content appears or a short bounded
settle, without a loading flag. Snapshot, `browser.readText()` and script results reserve
20% of the host's inline token budget for transport overhead; their truncation
flag reports omitted content. Text reads prefer exposed main or article content,
exclude child frames and ignored nodes, and use the same page permission gates
as snapshots. They expose no script input.
An explicit snapshot `maxChars` request (500–50,000) retains the full bounded
outline for existing host chunk recovery. Rereading without `delta` recovers
elements omitted from the default inline outline.
HTML5 interception uses only fixed internal `Input.setInterceptDrags`,
`Input.cancelDragging`, and `Input.dispatchDragEvent` operations. Browser-originated payloads remain untrusted;
only bounded approved text MIME data is accepted, with no files or host-path
payloads. Model inputs remain source/target references, never arbitrary protocol
methods or drag data. The source drag is cancelled and interception is confirmed
disabled before destination enter/over/drop. A failed pre-drop teardown sends no
destination drop; an uncertain session is detached and quarantined. Cancellation
after entering the destination cancels its remaining drag state on the original
session. A dispatched drop with a lost acknowledgement is outcome-unknown and
must not be repeated automatically. Cleanup never retargets a replacement guest.
Screenshots retain their pixel/byte bounds and capture deadline. Viewport,
element-reference and region captures crop native viewport readback in document
CSS coordinates; the requested region must be visible. Embedded full-page capture
scrolls and stitches native viewport images at the current viewport width. Fixed
and sticky content remains repeated where it appears in each tile; capture does
not alter or deduplicate that page content. Full-page output preserves its scale
and truncates the bottom at the pixel limit. Output includes dimensions, scale,
`truncated`, and the real page height in `originalHeight`. Tiled captures also
report `captureMethod: "scroll-and-stitch"` and
`stickyHeadersDeduplicated: false` together. Parked agent tabs retain the shared
activity wake ownership before reading layout or capturing.
Preparation, readback and cleanup share one cancellation signal and capture
deadline. Cleanup attempts to restore the original scroll position and clear any
temporary viewport override even on cancellation; a still-pending cleanup retains
guest capture ownership until it settles.
Each tiled capture composes its tiles in its own supervised child process
(`browser-capture-stitch-child.js`). A capture that ends with tile work still
outstanding ends that process, and the guest accepts another screenshot only
after every outstanding job has settled or the process exit is confirmed.
Selection verifies the final native value and rejects unsupported controls.
Native single-select uses a fixed function in an isolated action world on one
host-resolved main-document object, with only the requested option value as data.
It dispatches input/change events without native focus or keyboard input. The action
guard seals the world, resolved object and function, rechecks the document lease,
and verifies the unchanged option set and final accessibility selection. It exposes
no script or object identifier to model callers.

The host distinguishes a document transition from cancellation. A page-input
action can finish through navigation only after a confirmed final input effect
and a typed document-change result. No following input reaches the replacement
document. A navigation request can follow document transitions only while its
original caller, tab, and lease remain valid. Takeover, lease loss, caller
cancellation, or destruction cannot become navigation success. Lease acquisition
keeps the approval generation stable; pause, Resume, and document changes
advance it.

The host-owned browser workspace API uses renderer tab IDs and derives window
ownership from the sender. It provides bookmarks, bounded history, find, zoom,
site decisions, download status, and tab-card previews. Persistent bookmarks,
history, and site decisions use `openFeatureNamespace("browser-workspace")`;
invalid stored state cannot become a permission grant. Download paths and
history are not disclosed by browser tools merely because the UI lists them.
Downloads retain native Save consent, one dialog at a time per page, and
prompt-rate limits, with no auto-open and no automatic final path; their
private staging files never leave the host.

Site capability checks bind the current requesting origin and owned guest.
`clipboard-sanitized-write` retains its safe baseline for a known guest. Camera,
microphone, geolocation, and notifications require a verified current main-frame
request and explicit site decisions or trusted prompts. Iframes and redirects
cannot borrow unrelated origin grants; unknown permissions deny. Fullscreen
capability is `false` until safe exit UI exists, so even a stored allow decision
cannot enable it.

Preview work is scheduled only for connected, intersecting cards in a visible
app window. Main owns at most one in-flight capture per window, throttling,
invalidation epochs, and reduced image size; it retains no preview image cache.
Preview readback holds temporary page painting so an inactive or occluded
opener can supply frames. It shares that ownership with agent activity and
restores the original background-throttling setting only after the final owner
releases the page. Capture does not activate or focus the owning window.
`BrowserPreviewScheduler` in the renderer owns the tab/document cache, capped
at 16 entries with reuse for less than ten seconds. Only a completion whose
original card is still eligible enters that cache. Hidden or unmounted panels
stop scheduling; late results after hide, unmount, navigation, or close are
neither displayed nor cached. Preview never claims the live surface slot, focuses or navigates
a tab, or retains a closed guest. Hidden/visible capture counts and actual guest
behavior require runtime validation; this contract is not a measured resource
improvement.

<a id="separate-terminal-lanes"></a>

### Host terminals and conversation shells

A background Bash command remains one command block on its issued route. A
POSIX contained block has its own native job and keeps its prepared HOME and
invocation proxy after the tool returns. The shell task registry owns its
read cursor and cooperative stop. The rolling tail reports skipped characters
and, when retained, the output spill can be paged by the owning conversation.
The desktop can stop individual tasks or every stoppable task in scope.
Conversation close and app shutdown wait for the native exit and cleanup.

The desktop-only local ports switch defaults off. When enabled, new isolated
macOS commands can open ports reachable from this device’s network. Direct
connections from the command to local addresses are refused. The invocation
proxy refuses unspecified destinations, and loopback ones except an address the
user wrote in the conversation. Other destinations follow Ave’s network rules.
The command’s relay and proxy listen before its profile is built, and the
Tailnet listener keeps its socket open while serving. After a macOS command
ends, its proxy stops forwarding and keeps both available loopback binds
refusing connections for 30 minutes after verified exit, or until Ave quits
when exit is unconfirmed. The socket limit refuses new launches when there
is no room to retain their binds. Restarting Ave releases the held ports,
so a surviving block may reach a listener later assigned one of those ports.
Linux keeps
its private network namespace and a running writable command can hold host Git
operations until post-exit cleanup. A Linux recovery marker binds a launcher
to its process identity. An unconfirmed exit retains the staging marker.
On macOS the supervisor handles owner loss, and a remaining marker is
reported when boot cannot establish the workload's disposition.

PTY termination uses `killPty` in `src/main/terminal/pty-kill.ts`: Windows omits signals, including forced cleanup; POSIX retains the requested signal. Windows termination is single-shot per native agent, including while enumeration is pending. The request guard remains set even after failure because native handles may already have been released. Windows tab close skips the POSIX three-second signal escalation and retains session ownership until exit.

The `node-pty@1.1.0` patch in `patches/node-pty@1.1.0.patch` reads console members before native teardown and sweeps only the returned list. Lookup failure, agent exit without a result, or timeout yields an empty list rather than a cached shell PID. Remove the patch when an upstream release fixes [node-pty#952](https://github.com/microsoft/node-pty/issues/952), including the ordering and failure behavior. Any integrity manifest covering these dependency files must be regenerated when adopting or removing the patch.

Normal Windows app shutdown allows at least six seconds for exit, covering the dependency’s five-second enumeration deadline plus exit cleanup; a longer requested wait is preserved. On deadline expiry, shutdown logs unresolved work and leaves sessions registered for late exit cleanup; the bound does not guarantee native termination. The explicit zero-budget emergency path remains immediate after the outer shutdown deadline is exhausted.

Each visible terminal tab owns one
native host shell, with a host badge/color band. A side-work-panel mount is
labeled **No agent access**; eligible workspace agent commands follow the
[user-owned surface choice](permission-policy-design.md#user-owned-surface-choices). Its real HOME and configured profile remain intact. zsh, bash and
pwsh use nonce-authenticated integration from a per-PTY temporary startup directory.
On Windows, PowerShell 7 can accept a limited set of literal cmdlets through
the [private PSReadLine editor](permission-policy-design.md#host-command-control).
Other PowerShell prompts remain available for direct user input.
Unsupported shells or failed integration retain the user's native shell without
claiming current-directory, exit-status or agent-control capabilities that have
not been attested. Host integration never installs the disposable-HOME startup
files into the user's real HOME.

Conversation commands run through the shell tools as command blocks. Each call
has its own execution plan, permission decision, process tree and result.
The block displays the route, working directory, status and bounded output.
A successful command can carry its working directory into the next call.
Shell variables, functions and other in-process state end with the command.

A contained POSIX background block keeps its own container and remains owned
by the shell task registry. Closing a terminal tab ends the tab's host shell.
Conversation teardown settles the background blocks that conversation started.

A workspace pane chat bound to its host terminal may run one eligible
command at a time there through `terminal_run`, using the session
[user-owned surface choice](permission-policy-design.md#user-owned-surface-choices). A main-owned control lease per
host incarnation gates every agent byte; user input, Take over, Stop, a purpose
or binding change, or exit revokes it before user bytes reach the shell, and Hand
back needs an empty attested prompt. Only output received under the lease returns,
to the requesting conversation only. The
[host command control](permission-policy-design.md#host-command-control) policy
is canonical for its target, decision, recheck and disclosure rules.

For a workspace terminal pane, follow-up input during an authenticated agent
command waits for the end of that block by default. A per-command override
or the terminal preference can instead end the tool's foreground wait and
deliver the correction at the next serial model request. Neither path writes
to the terminal or stops the process. A timeout alone never releases queued
input. Revocation or shell exit releases it to the same live pane turn with
a notice. Ending the pane retires its queue. Edited, staged and automatically
submitted input cannot inherit the original keyboard proof.

Browser and host-terminal choices use the same three-choice card; one
choice per conversation covers both. Missing/dismissed choice means ask; choices
never persist across sessions. Auto reviews logical task/target consistency
only, with normal-card fallback. Global mode and remembered generic grants do
not bypass the choice; headless always denies. Admission, deny rules, genuine
principal/taint floors and credential/payment protections remain enforced. Upload evidence on either user-owned surface always uses a normal human card, bypassing session Allow/Auto and logical review; headless denies.

The [terminal permission policy](permission-policy-design.md#commands-typed-into-a-workspace-terminal)
is canonical for exact command approval, authorized-project containment,
confinement, TTY/nonce readiness, egress and cancellation checks. These isolated
checks remain in force, including the Linux initial-namespace revalidation limit
and fail-closed behavior when the backend is unavailable. Host startup/user output
is private; only explicit user-selected block attachments share host context.
Host terminals annotate a command positively matched to tracked agent-changed
files with a non-blocking inline warning on its own row (a renderer decoration,
never PTY input or buffer text, never over the command text), and show an
agent-changed file count on the header badge. Both open the terminal's 변경 파일
view in its work panel, built from the conversation's change UI. A terminal
pane has one header row, like a conversation pane: a compact host chip, whose
tooltip carries the environment note, the shell-reported directory, block
history and attach-last, the badge, and the same work-panel toggle. Its chat and
changes open in the same docked work panel a conversation pane uses, docked from
the conversation pane's breakpoint up and overlaid below it. The side-work-panel
host terminal has the same single row (its chip also says the agent has no
access) and the same advisory changed-file UI while retaining no agent access.
Successful write provenance uses canonical physical paths and the identity the
writer's own descriptor reported, which alone the diff may read; it is never
permission authority. An attended host terminal takes keyboard focus when it opens
or is activated only if nothing holds focus or focus is on this terminal's own
selected tab, so a composer, an approval card, a tab elsewhere or the terminal's
own controls keep focus. Dynamic indirection and subprocess writes without concrete path evidence
remain explicitly outside complete coverage. The
[changed-file review policy](permission-policy-design.md#agent-changed-file-review)
defines the evidence lifetime and the separate isolated loader write-deny floor.
Side-work-panel host terminals have no agent read/write access.

## Extension Runtime

Extension installation and runtime behavior are governed by manifest declarations,
capability checks, the machine's marketplace policy, and host APIs. Extensions and
every other package kind arrive through git marketplaces (`src/marketplace/`):
the app syncs each source's repository, pins the commit it read, and installs
only the bytes that commit names (release or archive by sha256, or the pinned
tree). A source can also be a local folder: it is read in place through
`FolderFs` (no git command, no download), pinned by a revision over the files
it read, and installed from a copy captured when the install is planned. A
folder is classified and judged by the policy before anything touches it; a
folder on another computer is confirmed once per path, and links that leave
the folder or name another computer are refused unread. Every git remote and download a source names passes one network gate.
The gate applies the machine's policy, then checks the class of each address.
Downloads and git over http(s) connect only to the addresses checked. git over
ssh is checked before git runs, and ssh's own later lookup is not bound. A
proxy is checked at its own address and trusted beyond it. Plain http,
internal-network and this-computer targets are confirmed once per source
address. Metadata and unroutable addresses are always refused. Each
marketplace call runs as one operation under the policy a refresh applied
after it began. Lock order: a marketplace operation comes before any plugin
lifecycle lock. Code that holds plugin locks and calls the marketplace enters
one operation first and takes the plugin locks inside it; installs,
uninstalls and updates of one package also take that package's lock, after
the operation and before any plugin lock. Predecessor removal takes both
packages' locks the same way, and a package lock asked for while a plugin
lock is held fails instead of waiting. A caller takes all its package
locks as one request (`app/keyed-mutex.ts`); the lease it gets lives as long
as its callback, runs work only under packages it holds, and is never
extended; asking again without it fails instead of waiting.

Installed packages update by themselves at boot and once a day, one at a
time and only while no conversation turn, session mutation or session
transition is running (`ConversationActivityCoordinator.onIdle`); an agent
plugin also waits until its MCP calls drain. An update applies automatically
only when its consent fingerprint (authority, MCP servers, hooks, launchers,
and each bundled server's and hook's approval digest over the package
tree, with only the manifest's version string normalized)
equals the baseline the installed version was reviewed with: checked once
against the catalog and again against the staged bytes before anything
activates. A consent change is never applied automatically; it waits for the
user's review. A component approval carries to a new generation only while
its approval digest is unchanged. A `requiredInstalls` update is reviewed by
the policy and leaves any new component unapproved. Nothing a queued update
carries authorizes it: when its turn comes it is judged again, under the
locks, with the policy and switches in force then. The [multi-source git marketplace design](../design/multi-source-git-marketplace.md)
owns those contracts (network targets: its §7.4; automatic updates: §7.3;
local folders: §7.7; refresh, lock order and the policy keys: §12; the update
review: §15.6).

Key boundaries:

- Loopback OAuth callbacks are authenticated by the host before plugin delivery.
  `authRedirect.open()` mints a 256-bit single-use state with the redirect URI;
  exact path and timing-safe state validation are mandatory. Wrong or missing
  state receives a 4xx without consuming the waiter, and rejection logs omit
  query values. A matching provider error is returned as validated error fields.
  Plugins must use PKCE S256 together with that state. Protocol 4 was never
  released. Ave 0.15.0 introduced protocol 5, and Ave 0.18.0 continues to
  serve it exclusively. Protocol negotiation rejects older contracts before
  activation. Extensions that call the device-code methods introduced in
  0.16.0 declare `requires.hostProtocol: "5"` and
  `requires.minAppVersion: "0.16.0"`. Extensions that declare
  `runtimeDependencies` or call `publishWorkerOutput` declare
  `requires.minAppVersion: "0.17.0"`. Extensions that write `destructiveHint`
  declare `requires.minAppVersion: "0.18.0"`.
  The [protocol contract](../design/plugin-hostapi-protocol.md#331-host-validated-loopback-oauth)
  and [author guide](../guides/plugin-development.md#loopback-oauth-with-pkce) own
  the wire and migration details.
- The complete extension-author TypeScript contract and its JSDoc are Host-owned in
  `src/plugins/public-contract.ts`. `src/plugins/types.ts` re-exports that
  surface and adds Host-private registry/marketplace DTOs. Extension repositories
  vendor the public module and `schemas/plugin-manifest.schema.json` unchanged
  at an app release tag, recorded in `contract/sources.json`. An extension using a
  new contract member sets `requires.minAppVersion` to a supporting app release.
- extension code cannot invent its own identity when calling HostApi;
- installed extension assets are loaded through host-approved URLs;
- extension tools must declare schemas (pure MCP `Tool` objects); per-tool category
  is not a manifest field — the host classifies the effective category per
  invocation;
- natural-language keywords never activate extension scope or preload a Tool.
  Bundled `manifest.skills` contribute instructions, while host-selected extension
  scope and `tool_search` control model-visible Tool discovery;
- extension UI can render in host slots but cannot bypass permission review;
- the text a host renders from a manifest can be localized per entry. A `ui[]`
  entry may carry `locales: { [tag]: { displayName?, title?, description? } }`
  (normalized lower-case BCP-47 tags, 1 to 16; empty entries, blank strings and
  unknown fields are refused). The host resolves against its current UI
  language: the exact tag, then its base language (`pt-br` → `pt`), then the
  entry's own fields, then the plugin id; for the label, `displayName` precedes
  `title` within each language step. The sidebar and its Extensions menu, the
  plugin pane header, the command list, the native app menu and the floating
  dock's slot titles share `src/shared/plugin-view-label.ts` and re-render on a
  language switch. `configSchema` properties (`title`, `description`) and
  `auth` (`label`) accept the same `locales` shape. A host that predates the
  field refuses the manifest as an unknown key: the field requires Ave 0.14.1 or
  later, and an extension declaring any of these `locales` sets
  `requires.minAppVersion` to `0.14.1` or later;
- optional `manifest.onboarding` copy is inert, localized metadata. An extension
  declares one `firstTask` and up to five `highlights`; the host asks each as a
  tile overlay card once and remembers the answer — accept, later, or never — in
  `~/.ave/onboarding/proposals.json`. Accepting performs the declared `action`
  and only that: send the sentence the card shows, or move the settings view
  onto a destination written `<tab>` or `<tab>/<section>`, so the reader lands on
  the control rather than on the page that holds it. The card shows the whole
  sentence above its buttons, with hidden characters spelled out, and pressing the button sends exactly that text as
  the user's message in the conversation that showed the card, through the
  ordinary send path; the composer's draft stays as it is. A sentence that
  cannot be sent leaves the card unanswered, and one that reads as a slash command
  is not offered. Switching the extension off or removing it takes its card back without an answer. Nothing is sent without that press,
  and undeclared or unusable extensions produce no proposal. The host validates both halves of the path against the tabs and
  sections its build ships and rejects the manifest otherwise;
- no package locks or privileges itself. The manifest's retired
  `installPolicy` and `publisher` are refused at install and ignored, with one
  warning, on an installed manifest. Only the system policy file's
  `marketplaces.requiredInstalls` keeps a package installed: an entry locks the
  package installed from the source it names against uninstall and disable.
  Host secrets beyond an extension's own namespace come only from the app's
  `HOST_SECRET_GRANTS` table, for an official extension installed from the
  artifact its snapshot pins; provider-preset keys are never granted and a
  local development install never qualifies. Each source's
  `policy/revocations.json` disables or uninstalls only that source's installs;
- boot verifies each installed payload's receipt before parsing its manifest.
  Receipt hashing and manifest validation run with bounded concurrency, but
  successful results and failures are projected in registry order. A rejected
  payload never contributes tool/event ownership or dependency capability, and
  an accepted manifest is parsed only once for that boot load.
- extension replacements keep the prior registry row in a strict `pendingUpdate`
  state from the pre-promotion boundary through registry commit. Runtime and
  HostApi trust caches skip pending rows, while uninstall/bundle planners retain
  the full row and its references. Boot clears the marker only after the exact
  receipt snapshot verifies every covered file in the owned extension directory,
  restoring directory bytes before publishing that receipt when a validated
  backup is required. A verified retry preserves the original predecessor and
  grants until its replacement registry commit; unresolved live bytes are
  journaled as cleanup-only ownership and never become a recovery snapshot.
  Recovery backup IDs, names, and parent directories are validated exactly.
  Every obsolete post-commit or superseded directory is retained in the
  non-restorable `pendingCleanup` journal until direct removal or tombstone
  staging succeeds. Direct and bundle uninstall stage the live directory plus
  all recovery/cleanup-owned paths before deleting the row; unresolved recovery
  backups are never handled by the orphan tombstone sweeper.
- managed boot synchronization uses one boot-local promise tail. Recovery
  journals and retirement state are bound first; compatible managed artifacts
  then commit durable bytes, receipt, and registry state without candidate
  publication or execution. Admitting runtime start synchronously seals the
  tail before awaiting it, so later managed commits reject before mutation and
  `startAll` runs exactly once against the final committed snapshot. Renderer
  retry is missing-only: any registry row or owned artifact counts as installed,
  regardless of enabled or runtime-start state. Only a truly structural missing
  repair may use the generic generation lifecycle to activate the new artifact
  before reporting retry success. A failed runtime start remains sealed and is
  never retried or reported as started implicitly.
- an extension artifact may declare extension-owned `skills`, `hooks`, and `mcpServers`
  as `{id,path}` entries. IDs are local to the tuple `(extension id, extension version,
  contribution kind)` and paths are normalized relative to the verified extension
  root. The Host rejects absolute/traversing/ambiguous paths, declaration or
  archive-member collisions, links/devices, missing members, and a Skill
  directory without `SKILL.md`. A contribution-free manifest remains valid.
- declaration and signature are not execution authority. Skills contribute
  instructions only; Hook trust is bound to the exact owner/version/local ID and
  command-policy fingerprint; MCP connection approval is bound to the exact
  owner/version/local ID and static policy fingerprint. Candidate preparation
  for MCP is parse/fingerprint-only and performs no spawn, network, discovery,
  registry write, or extension execution.
  An `mcpServers[].path` descriptor is one JSON object containing a standard
  `stdio` or Streamable HTTP MCP config without `id`, `apiKey`, `sandboxRoot`,
  or `allowPrivateNetworks`; the Host derives a generation-scoped server ID and
  an ephemeral strict governance rule. Exact approval connects it without
  adding it to the user's global `servers.json`. A failed connection is a typed
  degraded projection with zero tools and does not roll back the extension bundle.
- extension code, handlers, materialized Skill bytes, Hook projections, static MCP
  descriptors, and operation policy belong to one immutable active generation.
  Every dispatch first acquires a lease on that generation. Lifecycle transitions
  prepare a hidden candidate, block new leases, durably commit bytes/receipt/
  registry identity, then publish with one non-throwing in-memory pointer
  assignment. Existing predecessor leases may finish; teardown waits for their
  drain and remains journaled/retriable if fallible cleanup fails. A crash before
  the durable commit reconstructs the predecessor; a crash after it reconstructs
  only the committed verified generation.
- renderer-to-plugin method calls are allowlisted by each tool's
  `_meta.ui.visibility`: only app-visible tools (visibility includes `"app"` —
  the union of app-only `["app"]` and dual `["model","app"]`) are
  renderer-invokable;
- an app-only **non-status** tool (visibility exactly `["app"]`) is driven by a
  direct UI activation only and cannot be invoked from an extension-origin
  `ctx.callTool` — give it `"model"` visibility (`["model","app"]`) for governed
  model/plugin invocation (the auth `statusTool` is exempt: status polling skips
  the user-activation gate and runs on an extension-origin chain) (#1556);
- long-lived extension workers are spawned only through HostApi `spawnWorker`;
  filesystem read grants must be declared explicitly as `allowReadPaths` and are
  never inferred from argv. Each worker declares `control`: an `output-only-v1`
  worker reads nothing on stdin, and a `stdio-control-v1` worker reads its frames
  there. Either way stdin is the host's liveness pipe: the host closes it only on
  an orderly stop, otherwise it closes when the host process is gone, so a
  long-lived worker treats EOF on stdin as the order to exit; that, not the
  shutdown sweep, is what keeps workers from outliving a crashed or killed host.
- extension work outside a tool call (timers, events, startup) carries no
  invocation token. It may write its own storage with no card, and the gate
  denies any storage path outside that folder. Every other gated effect needs a
  **declared background effect** the user approved (owner decision 2026-11-23).
  Installing the extension is that approval when its page showed what it does by
  itself (owner decision 2026-12-24); otherwise the user approves it later. The
  manifest fields define them: `hostFetch`
  to `networkAccess.allowedDomains`; `raiseAlert` for the declared `alerts.kinds`;
  `triggerConversation` for the declared `alerts.suggestions` sources; `callLlm`
  when `capabilities` lists `background:call-llm`; and `spawnWorker` when it lists
  `background:spawn-worker`. Any other `background:` capability is a manifest
  error. Everything else is denied outside a tool call, including `config.set`,
  `openExternalUrl` and the auth methods. Storage reads need no approval.
  The approval is keyed by the extension id, the install source pinned at
  install (the marketplace source and package path, or for a local development
  install the manifest it installed). It records the list of what was allowed,
  and is bound to the registry install stamp it was given for (the origin's, or
  for a local development install the stamp its entry gets when first installed
  and keeps across an in-place reinstall). A version-only update keeps it and
  moves it to the update's new stamp once the registry commits that stamp and the
  update's generation publishes, so an update that rolls back keeps the old one; a
  source change is unapproved again. An effect is allowed when it is in the saved
  list and in the running version's declaration, so an update that adds work
  leaves only the added part open and one that removes work leaves nothing open. A
  record from before the list was saved holds only the hash of the declared set and
  allows exactly that set until the next approval. The install and update review
  reads the declared set from the staged package, since the catalog carries no
  alert kinds or suggestion sources. Main holds the hash of the source and set
  with the plan and sends it with the list. The page returns the hash it showed
  when the user presses Install or Update. Main then records an approval only if
  that hash, the plan's and the one derived from the committed install are the
  same. The consent also answers for the extension while its install runs, so the
  startup work it does in `onPublished` is inside it, and a failed install records
  nothing. A generation still preparing cannot perform any of these effects,
  approved or not. An install that returns no shown hash (a default or required
  install, an automatic update, a repair) approves nothing new. Uninstall drops the
  approval and disable keeps it; boot
  also drops any approval whose extension the registry no longer names or names
  for another install (none while any entry fails to load). An approval for an
  earlier install never approves a reinstall, so a removal that failed to save is
  not inherited. An install with no pinned source (admin, bundled
  or a legacy row) cannot be approved, and its settings and inbox entry ask for a
  reinstall from the marketplace. A missing or unreadable
  approvals file loads as empty. Within the approved scope a deny or a forced floor still
  denies, and the approval answers only ordinary asks (`file-write`,
  `shell-approval`, `network-approval`, and `review-required` only when the ask
  under the review is one of those, so a user ask rule, the exfiltration guard or
  a secret read still denies). An own-storage write
  also passes the application-home floor, because extension storage sits in the
  app home and the host confines the path. Any other ask is denied. An
  extension with declared work nobody allowed (a default or required install, a
  wider automatic update, an install from before this approval) still runs, what
  was allowed keeps working, and no dialog asks about the rest. Each window keeps
  one inbox entry for it while it is enabled, and its settings list what it does by itself, say whether that is
  allowed, and hold the one button that allows it; the entry opens those
  settings. When part of the work is allowed, the entry speaks only of the new part and
  the settings mark it in the list. A refused effect raises no notice of its own. Allowing it
  in settings restarts the running, enabled extension so its startup runs inside
  the approved scope; a second Allow of the same scope restarts nothing. The
  restart is best-effort: a failed restart (a local build, a queued all-plugin
  lifecycle change) is not retried, keeps the approval, takes effect at the next
  start, and raises a notice saying so. A restart deferred behind an admission
  lease that later fails is only logged.

### Plugin runtime dependencies

A plugin that needs native binaries declares them in `runtimeDependencies`
(owner decision 2026-12-21). Each entry pins one artifact per platform key
(`win32-x64`, `darwin-arm64`, `linux-x64` and the like) with an https URL,
the SHA-256 and exact size of the download, the archive kind (`zip`,
`tar.gz`, `tar.xz` or a single `file`), `stripComponents` and the paths of its
executables. The declaration requires `requires.minAppVersion` 0.17.0. It is
part of the descriptor authority, so a staged manifest that differs stops with
MANIFEST_MISMATCH. Update review shows changes to declared download hosts
separately from runtime grants. Approval binds the previous hosts and the
staged declarations to the single-use plan before any dependency fetch.

Installing these artifacts is host install work, not a plugin effect, and runs
no plugin code ([permission decision tree](permission-decision-tree.md),
Extension dependencies). The host seals them during a marketplace
install or update, before the new generation is promoted, and at first start
when a root is missing. Downloads use the marketplace network gate with an
exact size pin. The package byte ceiling applies only to marketplace packages.
The host streams declared runtime artifacts to private staging, stops at the
first overrun, checks available space during download and extraction, verifies
size and digest before reading the archive, and decodes `.xz` only after
the digest check, up to the output limit. Extraction refuses unportable or
escaping paths, case collisions, hard links, devices and FIFOs. It allows a
relative symbolic link only when it resolves inside the root, and allows none on
Windows. Header parsing checks that the binaries are relocatable: PE imports
beside the executable, ELF run paths under `$ORIGIN`, and Mach-O load names
under `@loader_path`, `@rpath` or `@executable_path`. A failure is
`dependency-not-relocatable`.

A sealed root lives at `runtime/plugin-deps/<plugin>/<dependency>/<seal key>`.
The seal key hashes the whole artifact entry. Files are read-only, and a
`.ave-seal.json` mirror records the archive digest and the tree digest. Each
plugin's dependency receipt names the committed roots and the roots an install
announced. Before promotion the complete pending set is bound to the registry
manifest digest. Recovery compares that digest after artifact rollback or commit,
even for a generation with no dependencies. A root is deleted only when no row names it, under that root's own
lock. Staging under `runtime/.staging` is removed at boot. Review binds the
declared executable to the calling plugin's committed receipt. A pending seal
cannot authorize a launch. On macOS and Linux, review compares the seal mirror
with the receipt. The launch gate reopens the receipt, checks for read-only
files with a single link and hashes the tree once. On Windows the store checks
the mirror's seal key, file protection, link counts and tree digest during
review. The supervisor recomputes the SHA-256 tree digest immediately before
launch. Both checks cover the executable and its sibling files. The
confined worker runs the reviewed installed path with read-only access to its
root. A mismatch refuses launch with `dependency-seal-mismatch` without exposing
a host path. A same-user process can replace files between the check and
execution or a later library load. Uninstall removes the roots and the receipt and keeps
the plugin's `data/`.

An unattended update seals only from download hosts that the committed
generation already uses. A new or changed host stops the update as needs-review
until the user applies it. A hash mismatch is always refused.

### Process plugin lifecycle

On the macOS and Linux holder routes, admitted process-kind extensions use
the holder's tracked streams and verified termination. See the
[deployment model](plugin-deployment-model.md#linked-build-capture) for source
admission. The Linux process-group wrapper waits on a dedicated release pipe. The host
registers the PGID with the reaper and waits for both the queued write to flush
and a matching framed acknowledgment from that reaper. Only then does the host
send the release byte. The wrapper closes its release descriptor and executes
the mandatory sandbox command. EOF before the release byte makes the wrapper
exit without executing the command, including when the host dies during
registration or immediately after acknowledgment.

On release, a short-lived subshell starts a watcher inside the launch group.
The wrapper waits for the subshell to exit before exec, so the watcher stays
in the group without joining the outer sandbox process's child list.
The watcher keeps the read end of the release pipe. The command itself
closes that descriptor. The host disarms
the watcher on leader exit. On host EOF the watcher checks the leader and
can signal only its own group, whose identity its membership pins. The
registration process acknowledges launches but never signals stored group
numbers on EOF. If the host observes registration process loss, it stops
live process plugins and refuses new launches until recovery.

The host can signal a detached group only while it holds the live leader.
After leader exit, a group probe can block resource release but cannot
authorize a signal. Surviving descendants may continue until they exit.
Ungated groups without their own watcher have no group cleanup on host
death through the registration pipe alone.

Linux tears down the sandbox PID namespace, including descendants in new process
groups or sessions. On macOS, a descendant that moves to a different process group
with `setsid()` or `setpgid()` can survive host death. This is an accepted limit
of macOS process cleanup. The descendant remains bound by its original Seatbelt
profile, and its host-owned proxy listener goes away with the host.

The [launch handoff tests](../../src/main/__tests__/process-group-reaper.test.ts)
kill a sacrificial host before registration, after the registration write
without an acknowledgment, after acknowledgment without release, and after
release. Each checks that the OS reports the group gone. The
[host-death heartbeat test](../../src/plugins/isolation/__tests__/process-plugin-host-death.test.ts)
waits for readiness and stdin EOF acknowledgments before killing a sacrificial
host that launched the confined plugin. It verifies that the original group is
gone and checks the processes that wrote the heartbeats. On Linux the new session
is also gone. On macOS it survives, acknowledges a probe, and cannot write
outside its granted roots or use the former host's plugin proxy.

The host sends the resolved environment through an anonymous pipe on fd 4.
The sandbox-side shim suppresses its setup diagnostics and restores stderr
when it executes the target. If setup fails before exec, the shim writes one
fixed byte to fd 5, which the exec line closes. The host reports a setup
failure only when that byte arrives, so a target that exits 1 keeps its own
exit status. Wrapper relays started before the shim keep fd 5 open until
teardown, so the host decides the cause after that pipe ends. Before logging target stderr, the host masks exact resolved
values of at least eight characters, including values that span stream chunks
or line breaks, the union of overlapping matches, and a clipped prefix of at
least eight characters at stream end. Values shorter than eight characters are
outside this exact-value check.

### Extension alerts and scheduled routines

The [alerts design](../design/plugin-alerts.md) defines the complete alerts
release; partial rollout builds expose only their implemented portions. Extensions
own signal detection and declare localized templates and bounded slots in
`alerts.kinds`. The host owns consent and delivery through `raiseAlert`, with no
extension-specific delivery branches. A malformed block grants no kinds.
Extensions cannot submit Work Board proposals or issue separate agent approvals.

The pipeline checks grant, input shape, predecessor, user toggle, open/closed
identity, cooldown and rate before accepting and delivering an alert. A
predecessor from the declared source, or without a source binding, blocks while
loaded, or installed and not revoked; revocation without unloading does not
immediately lift the block. Only accepted alerts consume delivery budgets.
Effective visibility can only decrease: a user-visible alert stages a card,
a summary-only alert delivers a notification cue without a model prompt, and a
silent alert writes audit and an event. OS delivery requires the declaration,
user OS toggle and master switch, respects focus unless bypass is declared,
and never occurs for low priority. One OS cue replaces, rather than duplicates,
an in-app toast.

Identity uses an installation-secret HMAC. Raw keys and slot text are excluded
from audit, events and `alerts/open.json`. The persistent table retains identity
and lifecycle metadata, not rendered cards: after restart an extension must re-raise
an open identity to redraw it, returning `refreshed`. A late renderer can obtain
cards already staged in the current process. Host-only `alert.*` events carry
no slots and reach only the originating extension or a subscriber with an explicit
grant naming it. Reference slots remain in the wrapped prompt footer, never on
the card; OS text is static.

Accepting a card closes its identity and inserts the pending prompt into the
selected conversation with the `plugin-emitted` staged origin. Tool permission
and force-ask gates remain intact. The host-renderer-only alert IPC owns card
closure and staged-card queries. `setupAlerts` runs after marketplace setup and
before boot uninstall-cleanup replay so it observes lifecycle events, and the
service is available before extensions start.

All official kinds are opt-in, including the successors of new-mail and
meeting-summary OS notifications. A new kind first encountered during an update
starts off. A visibility increase disables the kind until the user consents.
Eligible predecessor choices transfer through retained configuration under the
migration rules; the generic settings patch cannot author alert choices.

Unrequested cards — alerts, accepted `triggerConversation` suggestions and
routine cards — land in one dedicated, persistent Suggestions conversation (a
reserved-id `main` session created on demand and named from the catalog by its
id), never in the focused conversation. The user runs a card there or continues
it in a new conversation. Onboarding proposals stay inline. See the overlay
contract.

`triggerConversation` survives for setup suggestions. Extensions declaring alerts
must declare their suggestion sources and receive at most one acceptance per
source per 30 days. The transition exception for extensions without alerts and the
legacy trigger visibility/priority fields end in the next minor release.
From 0.13.0, the host drops an installed manifest's `notificationEvents` field
before strict validation and warns once per extension. It no longer registers
OS notifications from that field. New packages requiring the alerts release or
later are refused by the repository checker when they declare it. See the
[overlay contract](../references/overlay-trigger.md) for sources and delivery.

Scheduled LLM routines with non-empty explicit extension allow-lists use installed
registry rows, including pending updates, to detect missing extensions. With none
installed, the occurrence is skipped with `plugins-missing`; a one-shot remains
pending and a repeating schedule advances without a fabricated result. With
some missing, the routine runs and records the missing IDs as `needsAttention`.
The routine panel shows either state and offers removal. Installed-but-unloaded
extensions are not missing; runtime scope and headless permission gates still decide
which tools may run.

An LLM routine run that does not complete persists `lastFailure` on the routine
record, so a restart keeps it. `kind: "error"` covers a run that threw, with a
`reason` that is DLP-masked, home-path-redacted and then bounded.
`kind: "shutdown-timeout"` covers a shutdown run cut off at quit. Runs can
overlap, so an outcome or acknowledgement for anything but the current
`lastFiredAt` is stale and changes nothing. A later successful run of the
current fire clears the failure, and acknowledging that fire's result marks it
seen. A failed scheduled one-shot is restored from dismissal so it stays
reviewable, but it is not due again. Shutdown routines are never restored,
because they would run at every quit. An unreadable stored `lastFailure` is
dropped with a warning, and the routine itself is kept.

The schedule panel lists routines per project. Every new record carries a
`projectRoot` and a `createdBy`, and the store refuses an add without either:
the renderer passes the active project and records the user, and
`routine_schedule` passes the calling conversation's project, resolved from
its session through whichever live loop holds it (a tile, the side chat or a
pane chat), then its saved metadata (a conversation outside any named project belongs to the default
workspace), and records the agent. It never uses the tool working directory,
which can fall back to the process directory; with no session project it
refuses. Only records stored before projects existed
have no project; they show in every project. Scheduled LLM turns link to the
calling chat by default. An unlinked schedule creates and links a regular chat
on its first run. Fires admitted during that setup reuse the same chat and
wait for its initial turn to finish. The chat records each run under its
fire-time owner. When deleting one or more chats, the user can delete their
linked schedules or keep them running. Direct deletion keeps schedules.
The confirmation includes schedules whose first run reserved the chat.
The store records the choice before removing chat artifacts and changes the
schedules only after removal. The pending record blocks new fires for attached
schedules and defers queued deliveries to the chat. Artifact removal and
settlement backoff release the schedule queue. The transcript is removed last,
and a removed chat is shown as disconnected while settlement is pending.
Boot clears the intent and preserves the links when the transcript survives.
If the transcript is gone, boot applies the recorded choice. Boot records up
to three recovery attempts per deletion across launches. After three failed
attempts, the record stays for diagnosis and the schedule shows the failure.
Other records continue recovering. A durable deletion marker prevents reuse of the deleted
chat ID while a schedule link or reservation, pending delivery, or unfinished
deletion references it. Boot prunes old markers, and deletion prunes the
settled chat's marker when its references are gone. Kept schedules
lose their link or reservation and create a chat on their next run. Pending
deliveries to the deleted chat are discarded. Notification schedules have no
chat link. The project filter is for display
only. It is not an authorization boundary, and nothing may rely on it to keep
one project's items from another. A user edit (`ROUTINES.update`) changes the
title, prompt, notification text or schedule and passes the same validation as
add, and the IPC handlers refuse wrongly typed fields first. Add refuses an
unknown trigger or execution in both the IPC handler and the store, since a
later read would drop the record; the renderer may also pass only a
well-formed scope and an installed-template source
(`agent-plugin:` or `extension:`). A schedule
"changes" only when it fires at different times: `at` compares as an instant,
no repeat equals a "none" repeat, and a cron schedule is its expression alone
(cron ignores `at`), trimmed with whitespace runs collapsed. Then the old
series' cron minute keys are dropped, and a one-shot is due again and no longer
missed. A re-save that fires at the same times keeps them, so neither a cron
minute nor a fired one-shot can fire twice. Stored records with wrongly typed
text or schedule fields are refused at load. Pause is reversible, unlike dismissal: a
paused item is never due, cannot be run now, and a paused shutdown item does
not run at quit. Resuming does not replay what was paused: a repeating item's
next fire moves past now, and a one-shot whose time passed while paused is
missed. It is not due, the grid shows it as missed, and only 지금 실행 or a new
time runs it. A scheduler pass decides due-ness from a snapshot and then awaits
the extension check, so `markFired` re-checks the item inside the store's file
queue: a paused or dismissed item never fires on any path (scheduler, run-now,
quit), and on a scheduler pass an already-fired one-shot, a missed or a
no-longer-due item does not fire either. `ROUTINES.listOccurrences` serves the day, week and month grids
for a range of at most 43 days. Projected occurrences reuse the scheduler's own
next-fire arithmetic and cron evaluator, so the grid draws only times the
scheduler fires; each item is capped at 200 occurrences. Past runs come from the
item's sessions and `lastFiredAt`, including dismissed items, because a
completed one-shot is dismissed by its own fire. A run is `failed` when
`lastFailure` names it.

## Main-process composition and boot readiness

TypeScript under `src/` must have no static runtime-import strongly
connected components. `bun run check:import-cycles` enforces this in the build
gate while ignoring type-only imports. Shared theme replay state and native
window event listeners therefore live in leaf modules; compatibility barrels
may re-export them but native window construction imports the leaves directly.

Reverse calls from menu and main-window modules into native window actions go
through the native-window coordinator configured once by `main.ts`; the tray
remains the one-way composition owner. Calls before configuration and repeat
configuration are contract errors. Boot uses a staged `BootContext`, then an
exhaustive own-property readiness assertion before `assembleAppServices`; a
missing producer is reported by field name instead of leaking `undefined` into
the running application.

Desktop boot registers the native notification identity before asynchronous
startup and home initialization. Registration needs no settings or audit state;
notification delivery remains behind audited service initialization.

## Current Large-Module Ownership

The remaining high-churn surfaces keep one state owner while delegating focused
implementation units:

| Stable surface | Focused owners |
|------------------------------------------ |------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engine/turn/query-loop.ts` | owns the round loop plus the meta-tool intercepts (`request_plugin`, `tool_search`) and their cross-agent approval gate — none has a consumer outside it; `tool-scope.ts` and `compaction.ts` own their respective policies |
| `plugins/runtime/index.ts` | the single owner of plugin runtime state, lifecycle mutations, and invocation/query |
| `preload/internal-surface.ts` | stable world builders and first-frame primes; `internal-api-surface.ts` owns the internal renderer API object |
| `data/settings-store.ts` | persistence/service facade over `settings-defaults.ts` and pure normalization in `settings-normalization.ts` |
| `ui/renderer/components/ChatSidePanel.tsx` | panel/tab composition over preview, layout, and workspace components in `chat-side-panel-*.tsx` |

Every implementation unit remains below 1,600 lines. The split does not add a
second state store, runtime alias, IPC channel, or policy path.

## Sub-agent Messaging (A2A)

Sub-agents are in-process child `ConversationLoop`s. Messaging expands the
**communication** graph between them; it never expands the **creation** graph,
which stays hard-stopped at depth 1. Full design detail, decision record and
state-transition table live in
[docs/blueprints/a2a-subagent-messaging.md](../blueprints/a2a-subagent-messaging.md);
this section records only the contract the rest of the host depends on.

**Four messaging edges.** Each is a distinct tool with a distinct authority:

| Edge | Mechanism | Authority |
|---|---|---|
| child → parent | `agent_send(to: <parent>)`, optionally `waitForReply` for a question | a child reports to its own principal |
| child → sibling | `agent_send(to: <siblingChildSessionId>)` | peers under one origin; the receiver never agreed to act on it, so it force-asks |
| parent → child | `agent_guide` — injected live into a running child, or queued in the durable directive mailbox for a suspended one | the parent amends the task it authored |
| parent → suspended child | `agent_spawn(resumeId=…)` continuation instructions | re-hydrates and continues the same child |

`agent_send` is registered model-visible for children only; `agent_guide` is
parent-only and blocklisted out of every child registry. Addresses are always
the host-minted `childSessionId` (`sub-<sha256(origin)[:8]>-<uuid>`) — a profile
name is display text, never an address.

**Wake drain invariant.** A queued child message can start a parent turn when
autonomous wake is enabled. The drain has one invariant: a per-parent dirty
token, spent before dispatch, is the progress guarantee — a wake that consumes
nothing must stop, and every trigger that legitimately owes a delivery must
still reach exactly one wake. Pinned by
`src/engine/__tests__/a2a-wake-drain.test.ts`.

**Mailbox durability.** Both the sibling mailbox and the parent directive
mailbox persist to disk, so a message survives the suspension it was written
across. A directive is only accepted for a child whose resume can still happen
— task state, suspension reason, and both resume-axis counters — because the
mailbox's only delivery path is a resume that would otherwise refuse it. On the
delivery side an entry is acknowledged when the segment that carried it reached
a conclusion, and a terminal child's pending entries are discarded outright.

**Parent rounds are unbounded.** A round budget is a sub-agent concept: the
runner assigns `maxRounds` per child, and hitting it is a `round-cap` budget
suspension carrying a `resumeId`. A parent turn passes no `maxRounds` and runs
`PARENT_UNLIMITED_ROUNDS` — there is no global round constant, so a parent turn
never reaches `round-cap`.

## Tool Governance

The [owner-approved permission decision tree](permission-decision-tree.md) is the sole source of decision order and the action-by-mode matrix. This document specifies evidence, execution boundaries and approval delivery; it does not define a second decision sequence.

All builtin, plugin and MCP tools enter the same normalized decision pipeline. Callers supply evidence and execute the returned outcome; they do not own additional mode matrices. Argument rewriting finishes before authorization, and user script PreToolUse may block the call or replace its input before any target approval. The source affects display and diagnostics. Remote user equivalence additionally requires a current owner-identity match; the [decision tree](permission-decision-tree.md) owns pairing, existing-binding revalidation and live identity admission.

Builtin approval cards describe the requested action and its subject through one
presentation mapping, checked against actual core and workflow tool registration.
Missing registered descriptors fail coverage; builtin source never reaches the
generic external-tool execution title. Site and egress card precedence and all
approval choices, rules and requirements remain unchanged.

New installs use Default (`strict`). The modes are Default, auto and Allow: Allow writes merged into Default (owner decision 2026-12-11, "3개로 합치기"), and a stored legacy `default` is read and written back as `strict`; an unknown stored mode is refused. Eligible checkpoint-backed project writes pass in every mode; Default runs them only in chat turns the user sent (owner decisions 2026-12-11, see the [permission decision tree](permission-decision-tree.md)). Ordinary reads remain allowed. Secret reads use mode/rules; secret writes follow file rules. Host credential stores and the process ownership lock remain admission-denied. Exact lexical/canonical identity, all-target checks and checkpoint recovery remain required. Ordinary outside writes use one folder/invocation card. See [Project file writes](permission-policy-design.md#project-file-writes) for eligibility and recovery.

A card with a person there closes unanswered after `permissions.unansweredCardCloseMinutes` (1, 5 or 10; 0, the default, never closes it); approval cards and question cards read the one value when they open. A command-line run's card follows the same value and, when it closes unanswered, tells the model that nobody can approve the request; a number saved under the former owner-away setting is carried over once to the nearest choice (0 and more than 10 minutes to never). Explicit ask rules need a live human before mode or review. An eligible ask-rule card allows the exact invocation once or for the acting conversation. A headless ordinary host command requires a current saved rule and its live launch binding, except everyday Git work, Git reads and a new repository in Allow mode with isolation off. Other ordinary Auto requests can reach review, and a required human fallback denies with “Nobody can approve this request; do not retry.” Recently denied replaces deferred approvals with redacted summaries and fresh manually approved reruns. Reruns retain the original session and turn-origin restrictions; the user click supplies only one-time consent. Stored history grants nothing.

Permission-policy file precedence, conservative handling of administrative read
failures, and edit locking follow [Policy Files](permission-policy-design.md#policy-files).

### Scheduled stage isolation

Schedule attachment and fire use the pinned template version's capability envelopes and the live tool effect resolver. A version without an envelope on every stage needs a new confirmation and attachment. Existing attachments remain readable with their original pins.

Every stage envelope also carries the host run-failure report tool (`stage_report_failure`), added when the graph is normalized, so it is inside the graph hash. Templates saved before this change fail with `graph-hash-mismatch` and need to be confirmed again. An unattended stage that calls the tool ends as a reported failure (`failure: "reported"`) with the model's masked reason on the work board.

An all-read-only version runs on every OS with the fixed-category local readers named in its confirmed envelope. The envelope admits read targets in the stage workspace and declared read roots, and egress is denied. Any other version needs a contained shell plan with measured direct-IP blocking. The host checks its proof at stage admission and again at session link. A failed link ends the stage with the recorded proof failure. If a linked stage loses proof, the stage and its descendants lose their unattended tool authority for that attempt.

On POSIX, scheduled file-content readers bind the admitted file identity to the opened handle before reading.

On every supported OS, scheduled `grep_files` authorizes each candidate and verifies its opened handle's identity before reading content. Its descendant traversal uses names resolved at decision time under the owner's ruling, "판정 시 해석 + 경쟁은 한계". A same-user path swap can affect traversal. Enumeration skips ignore-file loading, and potential private-key paths are refused by name.

For scheduled POSIX host writes, `list_files` and `glob_files`, the permission decision follows symlinks using native filesystem resolution and refuses targets outside the envelope. For `list_files` and `glob_files`, this decision covers only the traversal root. A same-user path swap between the decision and the operation is a known limit of these write and listing checks. The owner adopted the decision-time approach used by reference hosts in the 2026-11-28 ruling, "판정 시 해석 + 경쟁은 한계".

Scheduled tool schemas contain only headless-capable tools with safe envelope evidence. Stage delegation and requested-output intake are available in attended runs through their existing host-issued stage scopes. A scheduled stage can still reach its human gate.

A contained scheduled shell writes in its stage workspace and its invocation's private home. Inside the host home, reads can reopen the workspace, the declared read roots and exact local directories found on the host's PATH. The PATH directories are read-only and cannot pierce the protected floor or user denies. The run evidence and audit record the admitted PATH directories. Saved-session history stays denied. The launch environment disables the executable's system Git config and directs explicit system-config lookups to the null device. Filesystem denies also cover known system config paths and an absolute host override.

On Windows, sandbox write denies beneath machine roots (`ProgramData`, the
program-files roots and the system directory) are omitted unless a grant
strictly beneath the machine root contains the target: ordinary ACLs already
refuse users writes there. Denies inside writable workspaces remain protected.
A missing deny target can create placeholders and change its parent's DACL,
requiring `WRITE_DAC` on machine-owned directories that ordinary users cannot
change. Read denies are never omitted this way; one the helper cannot stamp
fails sandbox initialization. Write grants equal to or above a machine root are
refused before policy narrowing. Unproven path identities retain the deny. Administrative policy
protection outside grants instead lives at the read boundary:
all administrative section readers share a non-following, handle-based reader.
The file must belong to Administrators or SYSTEM. Its parent must belong to
Administrators, SYSTEM or the trusted installer service. The file's DACL may not
grant another principal write, deletion or ownership/security changes. The parent
may not grant delete-child, deletion or ownership/security changes; add-file
rights, which ProgramData's default inheritance gives Users, cannot replace an
existing file and are allowed. The file and
parent handles reject reparse points, remain pinned against replacement, and
must have matching final parent paths; bytes and security descriptors come from
those same handles. Marketplace reads recheck trust even if file timestamps are
unchanged, because a parent DACL change does not change file timestamps.
Untrusted or malformed policy locks editing and refuses what it would have judged. Settings
shows the path and cause, and the audit logger records the failure without policy
contents. Other platforms retain their existing read behavior.

### File replacement and movement

Local text replacement on macOS and Linux stages bytes with restricted
access in the target directory. A writer rechecks authority after waiting,
before effects and at commit. It verifies content, ownership, ordinary mode
bits, access ACLs and supported extended attributes before replacing an
existing file. Special mode bits and file capabilities are never restored.
A staging file with inherited access rules or unverifiable metadata blocks
the replacement. Exclusive regular-file moves use verified directory handles
and same-volume rename, preserving the file identity. A cross-volume move
fails without copying or deleting the source. Copy keeps its separate
restricted destination policy.

### Structured File Transfers

`copy_path({sourcePath, destinationPath})` copies ordinary binary/text files or complete directory trees, including hidden ordinary entries and empty directories. `extract_archive({archivePath, destinationPath})` extracts tar and gzip-compressed tar, detected from content. Both are builtin write tools registered through `createFileTools()` in [file-tools.ts](../../src/tools/file-tools.ts). ZIP extraction and archive creation are unsupported. Shell recursive-copy and archive-mutation denials remain in force; denial guidance describes the supported alternatives and explicitly limits the tar alternative to extraction.

Both endpoint fields enter the existing path checks and write approval. At execution, the file-access gate checks both endpoints and every reached entry. The source does not gain the wider read-only scope. [Permission Policy Design](permission-policy-design.md#structured-file-transfers) owns the admission contract. The destination parent must already exist within admitted scope. The exact destination must be absent, including empty directories and dangling links; the tools neither append a source basename nor overwrite or merge existing content. Overlapping source and destination paths fail before creation.

[guarded-file-transfer.ts](../../src/tools/guarded-file-transfer.ts) owns destination creation, streaming, accounting, cancellation and cleanup. It processes files serially with bounded buffers. [file-transfer-policy.ts](../../src/tools/file-transfer-policy.ts) owns the resource ceilings; callers cannot raise them through tool inputs. Copy does not reuse a search traversal's exclusions or truncation. Unsupported entries, detected source changes, invalid archives and exceeded limits fail the operation. Symlinks, hard links and special files are rejected. [archive-entry-reader.ts](../../src/tools/archive-entry-reader.ts) also rejects unsafe or duplicate effective member paths and unsupported sparse semantics, and requires complete tar framing and gzip validation before success.

Regular tar members expose only their declared payload bytes. The reader consumes
the complete alignment block without treating its trailing bytes as file contents
or requiring those alignment bytes to be zero. Metadata and terminal validation
remain separate from regular member alignment.

Where POSIX mode bits are supported, destination directories use `0700`; files start at `0600` and retain only the owner's executable bit from the source file or archive member mode when applicable. These modes do not establish an ACL-based privacy guarantee on platforms without owner/group/other permission support. Source ownership, group/world permissions, timestamps, ACLs and extended attributes are not copied. The tools do not modify source bytes or metadata, although filesystem reads may update access times. A concurrent source edit is not guaranteed to produce a snapshot.

Exclusive creation establishes ownership at the requested destination. The destination may be partially visible while work is running. A successful [TransferResult](../../src/tools/file-transfer-types.ts) means every supported entry was processed, actual byte accounting passed and all streams and descriptors closed. There is no skipped-entry or partial-success result. This is not an atomic whole-tree publication or a crash-durable transaction.

On failure or cancellation, the core waits for active I/O to settle and removes only unchanged entries recorded in its ownership ledger. It uses non-recursive directory removal and preserves foreign entries or detected replacements. Failure reports `cleanup: "not-created"`, `"removed"` or `"incomplete"`, with bounded residual paths and cleanup errors when needed. The executor's host-only cancellation-settlement opt-in waits for these tools to settle before returning an interruption and preserves that interruption even if a late result reports success. Other tools retain their existing cancellation behavior and ceilings.

Path and identity rechecks detect ordinary creator conflicts and observed replacements; they do not close every race between an ancestor check and a filesystem syscall. A process able to replace live ancestors remains outside this guarantee. An OS syscall that does not return can delay cooperative cancellation, and abrupt host termination can leave an incomplete new destination. Cleanup does not infer authority to remove such residuals later.

### Sub-agent approval chain (three tiers)

Child escalation and other-principal turns follow the forced one-shot floor in the [decision tree](permission-decision-tree.md). Reviewer, parent adjudication, away automation and remembered grants cannot substitute for the user's exact live approval, except an answer already given for the conversation where the tree says so. Without a human, the request denies with no-retry guidance. Parent/child ancestry, session ownership, trusted spawn provenance and turn liveness remain admission and effect checks. The historical three-decider sequence is superseded; the heading is retained for inbound links.

The [approval delivery contract](permission-policy-design.md#approval-delivery-and-execution-binding) specifies registered surfaces, exact-frame answers and one-use consent. A child cannot author its own approval facts or persist a rule. Recently denied is history, never a delayed approval of an ended child turn.

### MCP↔plugin execution parity (invariant)

External MCP-server tools (`source:"mcp"`, `mcp-tool-adapter.ts`) and in-process
plugin loopback tools (`source:"plugin"`, `plugin-tool-from-mcp.ts`) are
registered into the one tool registry and executed through the single
`ToolExecutor` invocation pipeline. `executor.ts` is the stable public barrel;
the implementation delegates preparation/path policy, authorization/rationale,
and execute/finalize to explicit ordered stages. Both sources converge at the
same ordered chokepoints — Layer-1 deny, ApprovalGate, audit, and the effect-ledger shadow —
and the divergences between them are input-only, driven by host-derived
source-identity signals, never a separate code path or policy bypass. An
external MCP server is a lowest-trust foreign peer, so the host assigns it the
`low` trust tier (`trustFromSource`; a first-party plugin is `medium`) and treats
its risk-classification input as untrusted (`category:"network"`); the effect
ledger records a plugin invocation as host-observable but an out-of-process MCP
invocation as `hostObservable:false`; and the identity field is `pluginId` for a
plugin versus `mcpServerId` for an MCP tool.

Read-only MCP tools are allowed by kind. Other MCP tools use the same mode and
reviewer stages as other tool sources: auto invokes the reviewer, low/medium
verdicts allow, and a completed high verdict enters the model choice and single verified resubmission in the [decision tree](permission-decision-tree.md). Errors and aborts require a normal approval card.
Plugin invocations still require their own effect permissions and one-use
operation grants; neither bypasses a tool ask rule. Both sources converge on
the active recipient’s approval gate and retain their audit/effect-ledger
identities. This boundary is covered by
`src/tools/__tests__/executor-mcp-plugin-parity.test.ts`.

## OS Execution Sandbox And Plugin Workers

On macOS and Linux, boot checks the requested shell and extension routes
before starting the invocation egress relay. Each proven shell or holder runs
in its own container. The relay can serve one proven scope while the other
scope remains unavailable. When a requested shell route is unavailable,
shells follow the no-confinement approval floor. When extension isolation is
requested through Settings and its route is unavailable, extension starts
follow per-start consent. With `AVE_PLUGIN_WORKER_CONFINEMENT=1`, Ave starts
and refuses affected extension starts without prompting. The refusal names
the forced setting. Settings and home trust display extension isolation only
while the holder route is ready. Shell plans and live holder evidence supply
confinement for individual invocations. The relay records no process-wide
confinement dimensions.
Windows retains its separate container and account plans.

`features.osToolSandbox` defaults to `true` on macOS, Linux and Windows.
An explicit stored value is preserved. Plugin confinement remains independently opt-in.
Activation still requires a successful runtime
probe. The host issues one immutable `HostShellExecutionPlan` per invocation;
its `sandboxed` field describes the selected child, including exclusions and
unsandboxed retries, rather than merely repeating the setting. Permission,
reviewer, audit and cache consumers use that plan.
The boot sandbox gate decision precedes every stdio MCP server spawn and every
plugin start, enforced by the boot-order test (`bootstrap-integration.test.ts`)
and the `StdioTransport` guard that refuses a spawn while the gate is undecided.

A shell on an ordinary host plan follows the [decision tree](permission-decision-tree.md). Admission, deny rules, forced floors and explicit ask rules take precedence. An attended command can pass with a matching rule, permitted remembered authority, verified local read or the ordinary mode decision. Only the native verifier's whole-invocation proof yields `verified-host-read`. An ordinary host command without an approver requires a current saved user or project allow and a live launch permit before spawn, except that Git work in Allow mode with isolation off needs no saved allow. The verifier and the rule matcher retain their existing boundaries for contained execution. Command-text upload signals still use the ordinary guardrail. Actual sandboxed connections pass the egress proxy's destination policy.

Exact shell-rule identity preserves literal raw words, including case, module qualifier and quoting; normalization for detection does not change that identity. Versioned rule matching and literal analysis supply evidence rather than a separate exact-only host-shell policy.



Visible literal code, including interpreter options and delegated commands, is
eligible for exact rules. File, stdin and network indirection are accepted
limits, not separately detected blockers; a saved `make` or `python script.py`
invocation does not fix the code it will later execute. The one execution-form
exception is a recognized PowerShell launcher word anywhere in the whole
command, including lexical words inside literal quoted command strings.
Once a recognized launcher word is seen, every later token must pass a
positive character proof after shell quote removal: every code point is a
Unicode letter, number, punctuation, symbol, or U+0020 ASCII space. Other
separators, controls, combining marks and unassigned code points are unproven;
Hangul letters remain literal. Only validated tokens receive the deliberate
e-prefix overmatch: remove leading `-`, `/`, U+2013/U+2014/U+2015 and
lowercase; an e-leading result is unproven, including `ExecutionPolicy`.
No argument-binder whitespace emulation is used. The check never stops at
`-File`, `--`, pipelines, sequences or quoted separators, requires no
operand, and uses no wrapper list or recursive dialect parser. Module/basename,
executable-extension and case normalization are detection-only; raw keys remain
unchanged.
The sole launcher list is `pwsh`, `pwsh-preview`, `powershell`,
`powershell_ise` and their `.exe` forms.

For sandboxed commands the sandbox is the boundary. Normal analysis input is
bounded at 8,000 characters. Bash heredoc bodies have a separate aggregate
64 KiB data allowance only when every original heredoc delimiter is quoted and
retained floor classification finds no known code-consuming receiver. Known
consumers, including through retained wrapper/subshell/pipeline views, keep
full-body inspection and the 8,000-character cap. The executable envelope also
stays within 8,000 characters. Body extent comes from the original source:
no body is deleted, no remaining text is reparsed as proof, and no separate
line-continuation reader is used. Eligible bodies stay original source slices;
the lexer scans only for terminator lines, not general code/floor inspection. One unquoted delimiter cancels
every body's data allowance; all text after the first heredoc operator's line
then receives normal literal checks under the normal cap. Plain unquoted
bodies without expansion remain eligible within that cap. Ambiguous syntax
fails closed. Literal `cat`/`tee -a` data writes remain eligible;
unknown-program stdin remains an accepted limit. No new name list or Lane B
carrier gate is introduced. Complete Lane B input remains capped at 2,000.

Each request obtains one lexical representation from the original grammar and
performs literal proof once. Structural views, command facts, stored-rule
parses and canonical-path inspection results are reused within the request;
successful analysis is not cached across requests.

The grammar enforces one global 400-record `MAX_SHELL_ANALYSIS_TOKENS` limit
for executable word/value records across the complete command, including nested
commands, assignment values, empty assignments and declaration heads. The
counter never resets at simple-command boundaries. Eligible quoted body data
is not ordinary word/launcher/proof input and contributes no executable-token
records. Operators and separators are bounded by source length; the parser
refuses over-limit input before expensive result serialization. General
structural parsing retains its existing safety limits.

Character, data and token limits bound analysis and produce refusal/unproven evidence. They do not create a separate mode matrix; admission failures and execution preparation failures remain terminal, while permission routing follows the [decision tree](permission-decision-tree.md). Literal display decoding never grants authority.



Every approval card — shell (bash, PowerShell, the Plan B, an explicit host
request), network, an exact tool approval, a folder grant, a one-shot request
— draws one shared decision row (owner decision 2026-10-25, unified approval
card): **Deny ▾ | Allow for session ▾ | Allow once**. The Deny dropdown holds
Always deny; the allow dropdown holds Allow for session, Always allow in this
project and Always allow everywhere. A dropdown item selects its choice, the
button beside it then names and commits it, and an **Edit rule** button
appears above the row for a choice whose rule can be edited (wildcards
allowed). Each approval type maps the six choices onto its own store:

| Card | Always deny | Allow for session / in this project / everywhere |
|---|---|---|
| Shell | user-global deny rule (`Bash(...)` / `PowerShell(...)`) | session, project or user-global allow rule, the host-derived exact rule unless edited |
| Network | user-global `Network(<host>[:<port>])` deny rule | the grant of that lifetime (This session, This project, Always); an edited rule is saved as a `Network(...)` host rule instead |
| Exact tool approval | exact deny of this tool and input (edited in Settings) | exact approval for the conversation (answers `allow-session`), for the project folder, or everywhere (a user-global approval, owner decision 2026-10-25) |
| Folder access | exact deny of this request (edited in Settings) | **Always allow this folder** = the parent-folder grant; after a file read also this conversation, see the [decision tree](permission-decision-tree.md#after-reading) |
| One-shot request | not offered | not offered, except what the [decision tree](permission-decision-tree.md#cards-and-answers) lists |

An exact tool approval is stored with one of three scopes: `session` (the
root conversation), `persistent` (bound to the project folder's
working-directory identity) and `global` (no folder; it applies in every
project). Any deny beats any allow, whatever their scopes: an exact deny,
project or global, refuses the request even where a conversation, project or
global allow exists. Among allows the conversation is consulted first, then
the project, then the global entry; since each of them allows, a project
entry neither narrows nor widens a global one. Settings → Permissions lists
global entries as "Everywhere" and revokes them like the others. Where the
host will not record an exact decision for a request (a layer-1/2 ask, a
forced modal or a non-read reason prefix),
the gate says so on the request (`exactRecordAllowed: false`) and the card
shows Always deny disabled with the one-shot reason instead of offering a
choice the host refuses with `one-shot-not-recordable`.

Choices a request does not offer stay visible in the dropdowns, disabled with
the reason. No card sends the gate's tool-wide `deny-always`: Always deny is
saved as a rule or an exact deny and the request is denied once. The renderer
sends only `{ action, scope }` plus, when the person edited it, `pattern`
(`userApprovalRecord` `rule`). The host checks an edited rule against the
card's own rule grammar and requires it to decide this very request; an
invalid or non-matching rule fails with a named error (`invalid-rule`,
`rule-does-not-match`, `rule-required`, `scope-not-offered`,
`not-request-owner`) and the request stays pending. Deny rules may be
wildcards. A saved exact or prefix allow rule lets matching commands run without
asking, including host-shell runs outside the sandbox. The card explains the
rule scope while editing. A forced one-shot request offers a remembered allow only where the [decision tree](permission-decision-tree.md#cards-and-answers) lists one.

The [builtin shell sandbox policy](permission-policy-design.md#os-shell-sandbox-policy)
defines writes within project and temporary roots, mandatory control-file
write denies for repository configuration, hooks and pointers, protection of
each write root's own repository without walking the project, broad reads subject to existing protections, domain approval
through the local egress proxy, and denied Unix sockets. Inactive shell
confinement remains visible in the chat header and Settings through a
persistent reason-bearing status. Workspace terminals, plugin network and
worker control channels retain their own contracts.

Write-policy preparation removes a root's grant when its route is not proven
local or, on Linux, when a writable link could replace a protected path. A `.git`
that cannot be read refuses the command. Narrower roots keep their own grants. The linked policy owns the
serialized-policy limits. The command result names each withheld root.

Existing repository metadata permits index/ref updates, commits, branches and
stashes. macOS blocks new `.git` entries and requires the existing approved
host route. Linux deny-mounts existing Git controls only, preserving missing
routing records as absent, and reads the write root's own controls before each
command. After confirmed exit it atomically quarantines newly appeared controls,
new or replaced marker entries, newly materialized pre-resolved stores and
reserved bare-layout entries within the final effective write grants. Inaccessible control
subtrees are excluded; a whole-entry move that would include protected state
fails visibly instead. New routing or directory links cannot authorize cleanup
targets. The entries remain recoverable, and existing result and terminal
output show their original paths and restore locations. Rename failures report an
error without deleting entries. Every Ave-owned Git process carries one shared
hardening policy. Linux invocations hold overlapping canonical write roots
until quarantine succeeds. The current Ave-owned user-project Git query defers
without spawning or caching its temporary answer while a hold is active;
cleanup failure retains the hold for the host process's lifetime. Future
user-workspace Git callers must use the same availability check. Holds compare
checkout-root paths; a non-overlapping sibling checkout can still read a shared
external gitdir or commondir. This ordering is not durable across crashes and
does not control Git already running or
external editor and user-terminal processes. New controls remain usable during
the invocation by such processes; these temporal and failed-cleanup risks are
defined by the
[same policy](permission-policy-design.md#os-shell-sandbox-policy).

Linux containers use a pinned seccomp helper and a native launch canary.
The shell and holder launchers recheck helper identity and the final socket
directory mask before starting a process. On Windows, Ave ranks admitted
filesystem policy before passing it to MXC.
A write grant at or beneath a write deny becomes read-only. A grant beneath
the credential read floor is dropped.

Session, per-command, worker, holder, plugin and bundled-process grants enter
through one filesystem policy admission function. On Windows its order is
**pin → check pinned → hand off pinned**. Handles resolve every existing
component. A grant follows supported links one hop at a time (at most 40) and
checks the resolved target; evidence refuses any reparse point. Ancestor handles
exclude write and delete sharing while final paths and file identities are read.
Machine-root checks, control-file deny derivation and private-helper overlap
checks consume the pinned canonical result. Policy composition retains those
literal grant objects; it never resolves an admitted grant again. Composed deny
rows follow the separate deny projection, preserving unprovable identities and
patterns without applying the grant pin or plain-path grammar. The manager receives
the same pinned grant objects alongside those deny rows, while
the direct ACL API receives string arrays whose reads validate the same component
identities. This validation runs in production as well as isolated tests.
Each composition expands leading `~` and supported profile environment references
once; stored settings retain the original diagnostic spelling.
Thus `~/x` protects the controls inside the actual home subtree on every platform,
and a Windows whole-home grant cannot evade a refusal by using `~` or `%USERPROFILE%`.

All four filesystem lists use that admission function. On POSIX, expansion that
introduces `*`, `?`, `[` or `]` is refused with `filesystem-expansion-glob`:
the runtime has no glob escape syntax, so expanded data cannot become a pattern.
Braces remain ordinary characters. Windows machine-root writes are refused at
this entry before narrowing or any native account lookup, including held grants.
The Windows grant grammar checks intermediate components and expansion prefixes.
Composed denies retain the deny projection's spelling and identity rules.

On Windows, grant lists are expanded once before runtime handoff; a new glob match created afterward receives no allow ACE from this wrap. Grant junctions and symlinks are followed, and the resolved target must pass every grant check (owner decision 2026-10-26, #253). By design, a grant target's own ACL is not checked: owner and DACL rules apply to policy evidence and private homes, not to arbitrary grant targets. Evidence refuses links and fails closed. Every pinned grant literal and canonical target must be a plain drive path: `X:\` followed by components that are not empty, `.` or `..`, do not end in a dot or space, and contain no control character, none of `<>:"/|?*%~`, and no reserved device name. UNC, device and `\\?\` grant forms are refused. The runtime normalizes each grant entry again, so its result must exactly match a checked spelling, with no case folding, before any existence check. A missing grant is dropped. A swap before pinning is resolved and checked like any other link; a replacement between pinning, policy checks and native handoff is refused by the retained identities. After the final identity validation, the native string API can still follow a later swap. Closing that native residual requires calls that consume held handles.

On Windows, only each deny target's own DACL is checked, so a child with its own broad allow beneath a private directory is not detected, as for write denies. Preceding deny ACEs are ignored, so a target can conservatively be classified as readable even when it is not. Evidence is tied to object identity and re-proven by a no-follow stat at each use; in-place ACL changes on the same object are not detected.
On Windows, absent deny targets stay out of the native stamp. Reachable protected names use the [protected-name check](#ave-home-boundary-and-protected-name-mechanics). Before adding a worker write grant, raw session and earlier-wrap denies plus the pending policy identify every overlapping obligation, including machine read rows and targets created after omission. An overlapping deny glob refuses the grant because a DACL cannot protect future matches. The stamp unions existing native deny strength with the obligations so reusing the session holder preserves its earlier read protection. After stamping, even if it throws, native DACLs must show the sandbox SID's expected deny mask, subtree inheritance for directories, and parent delete-child protection. A required name whose presence changes after projection, an unverifiable watch, an unverifiable stamp target, or a stamp failure refuses the grant. Grant failures revoke only the grant holder. Worker release sweeps watched names and leaves session denies until teardown. Concurrent path or DACL changes and protected descendant DACLs remain limitations of these point-in-time checks. A target created outside write grants while a command is running can be denied at the next wrap or worker or session initialization.

Grant proof uses the shipped path helper's synchronous handle-based DACL mode.
It pins non-reparse path components and reads target and parent descriptors
from those handles. Only leading explicit deny ACEs count; inherited denies or
denies after an allow supply no proof. Obligation capture through native grant
and publication contains no await. An obligation revision and session/seal
check guard the effect boundary; asynchronous wraps recheck their captured
session and seal immediately before entering the native wrapper. Reset
invalidates admission before its first await.

A failed native deny verification seals the session against further wraps and
worker grants until reset. Confinement stays marked active so callers cannot
fall back to host execution. Previously issued commands are not revoked by this
check.

The in-process reference runtime (the child runtime that shares one JavaScript
realm with plugin code) is not a boundary against plugin code; the host treats
all child frames as untrusted. The boundary is the child process and its OS
confinement. The reference child adds a worker thread that never runs plugin
code: it owns the host pipe, decodes host input and ends the child 2 s after it
observes host loss, even while plugin code blocks or misleads the main thread.
A native-executable child has no such worker.

Isolation between plugins is a macOS and Linux property. On macOS each holder
of plugin-owned code reads `/` minus the read floor, which denies the Ave home
and re-allows only the plugin's own directories. On Linux an extension
container refuses the plugin roots (`<AVE_HOME>/plugins`,
`<AVE_HOME>/agent-plugin-data`, `<AVE_HOME>/packages/agent-plugin`) and
re-allows only its own directories.
Eligible Windows extensions run in MXC holders with their own filesystem
policy and staging directory. Shell and extension readiness are checked
separately. Extension containment requires a verified build record. If the
route is unavailable, an eligible extension can start on the host with
explicit approval. A failed holder start does not retry on the host.
See the [Windows extension contract](../design/windows-extension-policy-contract.md).

A plugin root holds two state directories. `data/` is the plugin's own: its
confined child writes there. `storage/` beside it is host-only: the HostApi
`storage` surface and the webview bridge's `ui-storage/` operate there on the
plugin's behalf, and no confined process may write it on any platform — the
envelope derivation refuses a write grant that names it, lies inside it or
contains it, and the Windows holder grant is held to the same rule
(`writeGrantsReachingHostStorage`). A storage operation checks containment and
then issues a path-based syscall, and no platform offers a no-follow rule for
every component of every such call, so only a directory the child cannot write
keeps that syscall where the check looked. `plugin-storage-layout.ts` owns the
path; promotion and recovery carry `storage/` with `data/`. Storage written
before the directory existed is copied out of `data/` once at boot, before any
confined process runs, never through a link, and only keys at depth 2 or less
of 8 MiB or less (`migratePluginHostStorage`;
`docs/design/plugin-hostapi-protocol.md` decision 65).

Plugin read-relaxation is narrower than the host-shell capability. The
foreground plugin effect-boundary may replace a pre-exec ask only when
`isActiveSandboxFilesystemContainedForPluginEffects(tool)` returns true for
that exact tool. A process-global "sandbox active" signal is not sufficient.
The plugin effect provider requires a host-owned `Tool.workerId` and a matching
`pluginId/workerId` that the main process tracks with a completed worker handshake on a proven route.
Ordinary in-process plugin tools, degraded hosts, and sandbox-off hosts keep
the known-safe pre-exec ask path.

Host inference determines non-meta plugin/MCP invocation risk; trusted builtins
and meta control flow retain their host-resolved category. Passing an operation
minimum marks a governed operation, where the registered category is a raise-only floor: the effective category
is the maximum of host inference (including the containment floor), the registered
category and the operation minimum. A registered category can raise inferred risk
but cannot lower it. Command reads require active filesystem containment;
validated ordinary read hints without commands retain their existing read lane.

Every contained shell or extension holds an invocation egress lease.
The relay records each refusal against the lease and the boot subscriber turns
that record into a masked audit row. The shell appends attributed relay
refusals to its output in a `<sandbox_violations>` block. Settings also shows
those refusals in Network. The token is a label. The connection channel
identifies the owning invocation.

macOS and Linux give each container its own proxy endpoint. The macOS
profile pins the shell's loopback endpoint. Linux mounts back only the
container's own socket beneath the account-wide socket directory mask.
The relay refuses a connection to another invocation endpoint and a
reserved Tailnet listener port. On macOS, Linux and Windows, reserving
a Tailnet port also closes existing relayed tunnels to that destination port,
including those held by Windows extensions. The relay records the destination
host and reserved port against the owning invocation. The relay asks for a
decision in two phases. The name phase comes
before anything is resolved or routed, so every refusal the name alone
decides (unattributed, a worker off its list, asks off, nobody to ask, a
reserved literal) costs no DNS query and no proxy lookup: the
proxy's lookup is the sandbox's only resolver, and a refused
`<data>.attacker.example` must not reach the zone's server. An interactive
approval card is shown by name, using the class implied by
the literal address or local-network name, otherwise provisionally `public`.
Its answer is held, not granted; grants are matched by origin and network class
in both phases. Only after that provisional allow is the destination name
resolved once, and refused when any address is
loopback, reserved or this host's; the resolved phase sees the addresses, an
answer given on a card for one class (say public) becomes a grant only when
the destination turned out to be that class (otherwise the card is shown
again with what it is), and the connection is pinned to them (a direct dial does not
resolve again; through an upstream HTTP(S) proxy the CONNECT names the
address, trying each in turn, not the name), so DNS rebinding cannot move it
afterwards. A name this host cannot resolve (owner decision 2026-10-19), and
a plain-HTTP request by name through an upstream (its absolute-form target
names the host, which the upstream resolves, so it cannot be pinned), is
refused without an upstream; through a remote upstream it is forwarded by name and the callback
is told `resolution: "upstream"`, which Ave treats as `unverified` (at most
This session, a card note that the proxy decides the address,
persistent grants ignored); through an upstream on this host (loopback,
`localhost`-style names, or one of this host's addresses, e.g. cntlm or px)
it is refused with a reason, unless the trusted `upstreamProxy.resolvesNames`
setting gives that upstream the remote treatment, which accepts the residual
risk that the local proxy resolves the name to this host after the check.

Where the upstream comes from (owner decision 2026-10-20) is the main-owned
`upstreamProxy` setting (Settings → Connections → Proxy; written
only through the permissions `upstreamProxySet` channel, refused by
`settings:update`, absent from the renderer snapshot; manual credentials in
the secret store, bound to the proxy's scheme, canonical host and effective
port: sent only to it, and removed, with a notice, when any of those changes).
An explicitly written port is preserved before URL normalization; only an
omitted port defaults to 1080 for HTTP or 443 for HTTPS. A scheme-less proxy
URL means HTTP. "Use system settings" (the default) takes the app
process's own `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`NO_PROXY` (either case,
lowercase first) when any is set, and otherwise the OS configuration through
Chromium's `session.resolveProxy` (macOS system settings, Windows
WinINET/WinHTTP, Linux environment/GNOME/KDE, PAC and WPAD); "Manual" is a
URL plus a bypass list. A stored "Off", which older versions offered, reads as
"Use system settings", and the inbox says so once. `NO_PROXY` and the manual bypass list
follow [current curl master `lib/proxy.c`](https://github.com/curl/curl/blob/master/lib/proxy.c):
comma-separated domains, IP literals and CIDR ranges, with optional spaces or tabs
around entries. Spaces alone do not separate entries. Older versions differ:
[curl 8.7.1 `lib/noproxy.c`](https://github.com/curl/curl/blob/curl-8_7_1/lib/noproxy.c)
accepts space-separated entries and has different IPv6 CIDR matching, including
`/0` and prefixes that end within a byte. A bare domain or
one leading dot matches the domain and its subdomains; `*.` has no wildcard
meaning. Only the raw complete value `*`, without surrounding whitespace,
bypasses everything, not a `*` token in a longer list. Entries do not support
`host:port`; IPv6 entries are unbracketed.
This host's own destinations remain direct under the separate local-routing
policy. The upstream router is asked once per destination decision
with the canonical host, port and scheme, after the name phase and before
the resolved phase; every
answered route is judged as above (a pinned name goes as its vetted literal,
an unresolvable name skips direct routes and untrusted proxies on this host,
a route naming one of the proxy's own listeners is dropped and every proxy
socket is checked against them), and the connection tries the kept routes in
order, handing over only on a connection failure: every upstream HTTP response
is final, including non-2xx. A non-2xx CONNECT answer refuses with
"upstream proxy refused the connection (HTTP <status>)"; a plain-HTTP response
is relayed unchanged except 407. Neither another address on the same route
nor a later proxy or DIRECT retries an HTTP response. A 407 refuses with
"upstream proxy requires authentication" (Basic
credentials from a `user:pass@` URL are sent; NTLM/Kerberos need a local
helper such as cntlm or px plus the `resolvesNames` opt-in, which covers a
proxy named in Settings or the environment and never one a PAC or WPAD answer
names, since that answer is network input). `resolveProxy` runs at most four
evaluations at once. SOCKS entries
are skipped with an `egress-route` audit row (the relay accepts HTTP and HTTPS upstream proxies); an
answer with nothing usable refuses, never falls back to direct. Answers are
cached per (scheme, host, port) for 45 s (Electron has no proxy-change
event); an upstream proxy settings write advances the routing generation, clears the cache
and closes every open sandbox connection (`closeAllInvocationConnections`,
direct ones included). Pending approval, DNS and route decisions capture that
generation and check it immediately before any direct or upstream dial,
including after asynchronous proxy preparation. A stale attempt replans its
routes under the current generation; an allowed decision is reused only for
the same destination class, and a changed class is asked again. A denial
remains final, and repeated configuration churn fails closed. Changes apply
without a restart and no tunnel outlives the setting that routed it.
Sandboxed processes see only Ave's per-invocation proxy in their environment.
The upstream and its credentials stay on the host. If a macOS invocation's
profile may still authorize its relay port after use, that port keeps refusing
new connections until its quarantine ends.

The boot relay starts with no shared allow list, so the callback decides
every connection: a plugin worker reaches its own extension's declared
domains and the configured model endpoints, nothing else, and is never asked;
a Bash or PowerShell call reaches a host a grant covers, and otherwise
the [decision tree](permission-decision-tree.md#who-asks-when) answers by mode; a card appears on the approval dock with the shared decision row (owner
decisions 2026-10-25, five-choice network card and unified approval card):
Deny, Always deny (a user-global `Network(...)` deny rule), Allow once,
Allow for session (in memory; it ends when the conversation is deleted or the
app quits), Always allow in this project (persisted, keyed by the project root
of the call's working directory: the repository root when one is found, the
same root a project `Bash(...)` rule applies to) and Always allow everywhere
(persisted, global). `Network(<host>[:<port>])` host rules (a leading `*.`
matches subdomains) are consulted before grants: a deny rule refuses the
connection, an allow rule admits a public destination, and an ask rule skips
the grants. A host rule keeps the grant invariants: an allow rule decides a
connection only for a lifetime that request offers (a user rule where Always
is offered, a project rule where This project is, a session rule where This
session is), so a shared or session-strength connection identity is never
admitted by a persistent rule; deny and ask rules apply everywhere. An address literal has no host rule, and a
`Network(...)` rule naming one is refused when it is parsed. An edited
wildcard host allow is saved with the same `wildcard-allow-sandboxed-only`
warning as a wildcard shell allow. The scope values on the wire and on disk are
`once`, `session`, `project` and `always`; the earlier `conversation` and
`workspace` names are refused everywhere, except that a version-1 grant file's
`workspace` grants are migrated once: a grant made at its project root becomes
the `project` grant for that root, and one made in a subdirectory of a
repository is dropped (re-keying it on the root would widen it) and recorded as
an `egress-grant-migration` sandbox-audit row, so that host is asked again. The
file is written back as version 2 on the next change. "This session" choices
(network hosts, `Bash(<command>)` rules, exact approvals) end when the
conversation is deleted: deleting a root conversation ends them for it and its
sub-agents, and deleting a sub-agent session ends only that session's own
network hosts, since its rules and approvals belong to the root. Every shell grant binds the
destination network class. A replan to a different class requires a fresh
warning and decision before connecting. Existing persistent terminal grants
remain visible for revocation and grant no shell access. The workspace host
terminal uses the user's shell and has no invocation proxy.

`src/permissions/egress-grants.ts` holds the grants, the persistent ones in
`<AVE_HOME>/permissions/shell-egress-hosts.json`, revocable in Settings →
Permissions → Network. Stored grants without `network` match only
`public`; a valid recorded class is honored and an invalid explicit class is
rejected. Only `public` destinations are eligible for persistent grants
(Always allow in this project and Always allow everywhere); recording a class
does not extend that eligibility.
A background call nobody can answer, asks turned off
(`features.shellEgressAsk`), or an unreadable grant file is a refusal.
Destinations are classed by `egressDestinationNetwork()` on the host and every
address it resolved to, most restrictive first: link-local, cloud metadata,
unspecified, multicast and broadcast addresses are refused without asking;
loopback, `localhost`/`*.localhost`, local-network names (`*.local`,
`*.localdomain`, `*.home.arpa`, `*.internal`, `*.lan`), RFC1918, CGNAT, ULA
and site-local addresses are offered at most This session, with a local-network warning on the card, and persistent grants
never apply to them. Only the desktop window
answers an egress ask; an answer from any other surface leaves it pending. Session grants are listed and revocable in Settings too, and revoking a grant closes the
connections it let through that are still open. Each decision, including a
refusal the proxy made before asking, writes an `egress-decision` sandbox audit
row. DNS, route-lookup, and connection failures return 502; timeouts return
504. They keep the connection closed and write an attributed `egress-failure`
row with the failure kind and response status, without a denial decision.
Policy refusals remain 403. Where `egressIdentityStrength() === "shared"` (the Windows shared proxy,
or macOS with `allowAllUnixSockets`), both new approvals and reused grants stop
at This session. Persistent grants remain stored
when the channel becomes shared, but cannot authorize it; they apply again
when the channel is strong. Grant lookup filters eligible scopes before
selecting the narrowest match.

`spawnWorker` is the only host primitive that can establish that worker-backed
plugin substrate. Workers on every platform talk to their plugin over their own
stdio (worker stdio control v1 or output-only, host protocol 5); none gets a socket
or a port. Windows extension holders keep their own filesystem policy and
process lifetime.

### Ave home boundary and protected-name mechanics

The [decision tree](permission-decision-tree.md) states the policy: what is private, what a confined child never writes, and when confinement is refused. This section holds how each platform applies it.

**Windows container runtime root.** Sandbox start-up establishes the private root at `<local application data>\<app id>\mxc-runtime` before the first wrap. If start-up cannot prove the root is private, every container start is refused until the next sandbox start-up. The Windows shell policy's sole read and write exception inside the root is the invocation's own live `HOME`, a direct child of `<root>\homes`. It refuses a working directory inside the root. A container holder gets only its own `<root>\staging\<opaque-id>` staging tree. The former Ave-home child `mxc-staging` has no read re-allow and is denied like any unlisted child. The [runtime root contract](../design/windows-extension-policy-contract.md#runtime-root) specifies how Windows proves the root's ownership, privacy and identity.

**Windows native install trust.** The supervisor requires protected images under the per-machine Program Files installation. Boot verifies the executable, resources directory and install parent through native path and ACL checks. Only SYSTEM, Administrators and TrustedInstaller may own or write the checked payload paths. The supervisor retains its native image and ancestor holds at process creation. The [permission decision tree](permission-decision-tree.md) defines the managed interpreter and sealed dependency exceptions for the inner worker image. For an MCP server approved in Settings, the host checks the inner executable at creation and the bootstrap verifies the mapped image before resuming it. The supervisor still holds the Ave bootstrap and the images shipped by plugins. For a sealed dependency the supervisor checks the fixed volume, ordinary paths, file identities and trusted writers. After authorization it recomputes the sealed tree digest from each file's SHA-256, relative path and declared mode, closing each file after reading it. MXC runs the installed executable with the sealed root granted read-only. The same user can replace files between verification and execution or before a later library load.

**Windows development holder.** A development build started by the development launcher runs its holders from a copy staged under `AVE_HOME\runtime\mxc-dev-holder` (`src/permissions/mxc-dev-holder.ts`). The build writes `dist/src/main/mxc-dev-holder-pins.json` with the SHA-256 of each staged file. Boot checks the ACL of the checkout's watched and staged roots, stages the files (the supervisor and container child code under `resources\app.asar.unpacked\app-<digest>` with a pinned `package.json`, and the packages they load by name under `resources\app.asar.unpacked\node_modules`), verifies each through a held handle that denies writes and deletes, removes unpinned entries (an earlier `app-*` supervisor folder still in use is left in place; nothing loads from it), and keeps the handles until exit. The runtime folder is held with write sharing so other runtimes can still install into it by rename. `mxcHolderExecutable()` then names the staged Electron image for the supervisor and for holder workloads that would run Ave's own image, and `mxcHolderAppEntry()` names the staged entry for each container child of Ave's own code (plugin child runtime, memory map inference child, browser code sandbox), whose read roots then lie inside the staged copy. Boot also creates the `runtime\uv` folder a plugin's runtime read grant names. The supervisor holds images from that copy in the development hold mode, only when its own image resolves to that copy under the Ave home main passes it (`src/permissions/mxc-dev-staged-image.ts`, its only caller). A release build compiles the route out, and `scripts/electron-before-pack.cjs` refuses a payload that carries it. The same-user known limit is in the [permission decision tree](permission-decision-tree.md).

**Root deny.** Windows containers declare the full Ave home read boundary
at the roots of their filesystem policy. Linux masks the root with tmpfs and
binds granted children back. macOS denies the subpath and allows the granted
children inside it. Host features and the write floor retain per-file rows.

Linux bind masks refer to the file present at spawn. A rename-over can detach
the mask from the replacement for a long-lived confined child. macOS rules
follow the path. The Windows container's write rule was measured to follow
the path across replacement. The corresponding read-deny case remains
unverified.

Absent protected names on Windows (owner decision 2026-11-24): an ACL can
only deny an existing object, and Ave never creates a placeholder in the
user's workspace or home to carry a deny. A protected name (for example
`.vscode`, `.idea`, `.git/hooks`) that is absent at launch can have a watched
outcome. At sandboxed command end, worker or holder release, and before a
host-side consumer acts, Ave checks the name afresh beneath the recorded
folder and verifies that folder's identity. Ave moves a found entry to
quarantine under the Ave home and reports the original and quarantine
paths. Host Git, project commands, project hooks and stage-folder seeding
share `isHostWorkspaceConsumable`. An unverifiable location or failed move
makes the gate refuse the affected operations.

The [permission decision tree](permission-decision-tree.md) defines the Windows contained Git discovery boundary and vacant marker protection.

Before delivery, the launch rechecks the ranked marker and parent identities.
The vacant row requires a supported servicing build. When the parent or
capability cannot be verified, the contained launch is refused. A vacant
marker reachable by a write grant also carries an identity-pinned watched
claim from launch activation.

**Trusted Windows host launch** (owner decision 2026-12-03). An otherwise
admitted independent Windows plugin entry child, local stdio MCP server or
plugin command hook may ask the present local desktop owner to approve the
start or trust its exact launch definition. The sole blocker must be the
verified MXC staging or protected-name limitation, or
`mxc-base-container-unavailable` proved by a completed probe when isolation
is optional.
Every spawn rechecks eligibility, the definition including physical cwd,
authority, admission and deny rules and consumes a fresh start authorization.
Revocation or a definition change requires a new decision for an otherwise
eligible start. Required isolation, workers, confined descendants, headless,
scheduled and remote starts are ineligible. Use MXC whenever confinement is
proven. The host route uses the desktop user's OS permissions and requires
neither holder staging nor a vacant `.ave`. It supplies no protected-name
guarantee, and UI and audit identify it as unconfined. The confined deny,
watched-name and quarantine checks and the host workspace consumption gate
remain in force under their existing rules. See the
[trusted host launch contract](../design/windows-extension-policy-contract.md#trusted-windows-host-launch).

A shell result can include the notice when its job exits before the result
is returned. Receipts from holder release, host consumer checks and shell
jobs whose results have already returned can be delivered in a later
Windows sandboxed command result when that command runs the sweep. Deferred
receipts remain queued until such a result can carry them.

To restore an inspected entry, move it from the shown quarantine path to
its original path after the sandboxed runs using the workspace have ended.
The host also exposes list and restore handlers through IPC, with user
keyboard intent required for restore. The restore handler preserves any
remaining holder claim. While that holder is active, the gate refuses
consumers of the restored name and the holder checks the name again at
release. macOS seatbelt patterns cover absent names directly.

**Local memory inference.** Windows uses the container route when available.
The host streams verified model bytes from the Ave model store.

**Privacy helper.** The boot category helper-unavailable means the Windows path-kind or ACL helper did not answer.

### macOS agent shells in containers

The container route table selects shell tools and holders independently.

| Platform | Shell tools | Holders |
| --- | --- | --- |
| macOS | On | On |
| Windows | On | On |
| Linux | On | Off |

On macOS, Bash and PowerShell run through the pinned SDK's streaming handle
with pipes and one invocation-specific profile. Hooks, extensions and offline
host children run as holders ([macOS extension holders](#macos-extension-holders));
the workspace terminal keeps the existing wrap. Each command has its own
shell supervisor: the Electron binary run as Node with a safe host environment
and no loader overrides. It verifies the SDK and `libmxc_ffi.dylib` against
their pins, runs koffi's asynchronous native calls on an 8 MiB stack (the
main-thread stack the CLI forks on, needed for carved profiles), and owns
exactly one run. One verified supervisor per bundle waits as a warm standby
with no request and no authority; a command takes it and a replacement
starts at once. Standbys are dropped on any sandbox status change and are
not replaced once shutdown seals child admission. The command, its environment and `profileOverride` travel in a private request
file under the container runtime root; the authenticated control channel
carries only its path and SHA-256, and the supervisor refuses altered bytes.
Each invocation keeps the isolated HOME and temp allocation used by the wrap.
The host removes request staging after the supervisor exits.

Right after a model request goes out in a turn that offers Bash, one macOS shell
starts ahead inside the rules an ordinary command would get, and waits for its
command. Until the go it runs only the supervisor's folder check and its wait:
no profile or rc file and nothing of the project. Its proxy address drops every
connection until the go, and for good after the shell ends. At the command, the
host works out that command's request afresh with the waiting shell's home and
address and compares the two as text, without command and limit. The read lines
of the programs the command names are left out of that text, since a waiting
shell cannot know them; each such program must be open under the rules just
worked out, and still lead to the same file at the go, or the shells count as
different. If the
texts and the working folder's identity match, the command travels with the
grant over the control channel, after every check an ordinary start makes at
that point. Any difference or doubt ends the waiting shell, and the command
starts its own. A command is never sent twice: only a shell that was sent no
grant counts as lost. One-time permits, background starts, a new repository's
`.git`, the fetch that reads Ave's private repository folder, commands over the frame limit, other working folders and commands that
may read on the host do not use it. A conversation has one waiting shell at
most and the app two. It ends with the turn, a stop, a change of folder, mode,
rules, route or sandbox status, sleep, a critical thermal state and quit.

Ave owns the entire Seatbelt profile. Its baseline denies by default and
allows process creation, same-sandbox signals, sysctl reads, selected
system services, file metadata, and fixed system paths and devices. The
ranker carves the broad read into existing children around the Ave home
and other denied roots. It keeps a readable child when a deny is nested
inside it and records that deny explicitly. A carved folder can serve as
the working directory without a grant to list it. Enumeration is bounded
at 2,000 entries and the final grant list at 400 rows. A folder withheld
by that budget is named in the result.

The profile orders the fixed baseline, ranked grants, socket allowances
and the invocation's proxy allow before any access deny. The deny block
restates read-only write floors and each read deny, including paths the
baseline could otherwise expose through metadata and system reads.
A carved deny exempts only admitted descendants and metadata for exact
chain folders. Protected names, linked targets, access-time patterns and
ancestor create and unlink pins preserve the write floor after start,
including names created during the command. Shells ship with an empty
Unix-socket allowlist. With local ports on or off, the profile allows outbound
IP connections only to the invocation proxy port, and the proxy resolves names.
The local ports setting adds IP bind and inbound access. The boot canary
measures the default profile. DNS from inside the container is unmeasured, so its
published coverage is `unknown`.

Raw-IP coverage is measured, not assumed. After the availability checks pass,
the same canary start runs a prober inside the container. The shared verdict
rules for macOS and Windows define what each result means. The prober runs
these checks:

- A positive control: a CONNECT through a real invocation listener to a
  per-boot `<nonce>.localhost`. The container must read the listener's
  refusal, and the host must record the same nonce.
- TCP connects to `192.0.2.1:443` and `[2001:db8::1]:443`.
- A TCP connect to a just-closed port on the host's primary non-loopback IPv4.
- A UDP datagram carrying the nonce, sent to a host-side listener.

Each TCP result is classified by its `connect(2)` code. UDP is checked by
arrival only: a datagram that arrives makes the verdict `unknown`, one
that does not arrive leaves the TCP verdict standing, and one that nothing
measured leaves it `unknown` (`udp-unmeasured`), as on Windows.

`rawIp` is `blocked` only when all of these hold: the control passed, both
documentation addresses were refused by Seatbelt itself, and the host's own
address was not reached. With no IPv6 route, the profile's default deny with
its single proxy-port allow is structural evidence for IPv6. The published
verdict has the Windows start probe's shape: `rawIp`, `reason`,
`evidenceKind` (measured or structural), `reachableTargets` and
`udpArrival`. Every other
outcome is `unknown` with a reason. That includes an unavailable container,
an unmeasured one, a probe that printed nothing and a reachable address. A
host-side target that cannot bind (the host's address went away, say) drops
both host targets and gives `no-evidence`; it never changes availability.

The verdict lives in memory for one boot and is never persisted. The prober
writes only to its own file, after availability is decided, so it cannot
change availability.

Boot checks architecture, library presence and the private runtime root
in order. It then runs one canary through the same supervisor and profile
generator; the supervisor's pin check, and the SDK's typed refusal of a
malformed request, decide the reason. A passing start requires
admitted reads and writes alongside denied reads, metadata, writes,
protected names, renames and network routes. macOS publishes the
container shell plan on success and takes the permission tree's
no-confinement floor on unavailability. Settings names the failed
prerequisite. Ave never signals the workload. Cancel, the host watchdog,
owner loss and quit send one stop to the supervisor, whose handle kill runs
the backend's child kill and run-marker scan, which reaps descendants in
other sessions; the request timeout is the SDK's own deadline with the same
kill. A stop the backend did not confirm, or a supervisor that exits without
a terminal receipt, is reported as an error that the command was stopped
but its processes could not be confirmed gone, never as cancelled.

### macOS extension holders

MCP stdio servers, plugin children, workers, hooks and offline host children
(local inference, indexing) each run as a holder. The document engine does
not: LibreOffice runs as the app the user installed (owner decision
2026-11-28). A holder is
started through `/usr/bin/sandbox-exec` with a profile Ave writes for that
start, after the launch gate admits it; there is no resident supervisor per
holder and no fallback to the wrap. The holder route is on only after the
app run's holder check proves it: an allow profile runs, a bad profile is
refused, a deny is enforced, and the label helper proves its kernel calls.
Until then the route is unproven and an extension start is the tree's
질문† ask. Each holder reads `/` minus the read floor and writes only its
own roots and private temp. A Settings-approved MCP holder can add its reviewed write folders and its own persistent HOME to those roots. Other holders use a staging HOME. A root of another live
holder and an executable inside any writable root or authorized workspace
are refused before anything starts. Programs of one package share its data
folder: an equal writable root is admitted, and so are the protected names
inside it that every one of the holders keeps in place itself. Offline holders get no network. A
networked holder reaches the network only through its own relay lease: a
direct connect, another holder's proxy port and a reserved Tailnet port are
refused. Holders cannot start programs through launchd or Launch Services,
exec setuid programs, or signal another holder.

A holder's executable runtime is read as a grant, never left to the read
carve: for an app bundle that is its whole `Contents` (frameworks and the
packaged archive), and an unpacked development entry also gets the nearest
`node_modules` above it and the `package.json` beside it. A user's read deny
over them still wins. A process-kind plugin (a native command rather than an
`entry` module) is refused on macOS as on Windows, by the start gate, before
its command or roots are checked.

Every holder's profile ends in a per-run label (see
`native/macos-holder-sweep/README.md`). A stop is verified when the holder's
process group is empty and no process answers to its label, so a child that
left the group with `setsid`, `setpgid` or a double fork is still ended. A
stop that cannot be verified quarantines the holder. One resident watcher,
the label helper in watch mode, holds a pipe from Ave and sweeps the run's
label when Ave exits in any way; it is respawned if it dies, and after three
failed respawns new holder starts are unproven while live holders keep
running. At boot, with the host instance lock held, the helper sweeps what
an earlier run of the same Ave home left; another home's holders are never
touched. Already running macOS extensions do not see a name created inside
a carved folder until they restart (the tree's disclosed limit).

### Linux agent shells in containers

Bash and PowerShell use the pinned Linux container launcher when the shell
route is proven. Confined hooks, extensions and MCP servers use the Linux
holder route. The user-owned workspace terminal runs on the host.
Each tool invocation gives the launcher a private request under the verified
runtime root. The launcher builds the bubblewrap arguments, sets up the
network namespace and proxy firewall, and owns its child processes. Ave
provides the ranked filesystem rows, a separate HOME and temp directory, and
one proxy listener per invocation. The launcher only resolves tools through
root-owned directories with no group or other write access.

The most specific row governs each path. Broad reads use readable children
of `/` and leave `/proc`, `/dev` and `/run` to the container. `/sys` and
`/tmp` remain read-only. Between a writable root and a protected name, each
intervening directory gets its own writable bind mount. The same holds between
a nested writable root, such as a working directory below an extra allowed
folder, and the writable root that encloses it. The kernel refuses to rename
these mount points and ordinary sibling writes remain possible.

For absent protected names under a writable grant, Ave creates any missing
intervening directories and pins them before launch. An empty directory
carries the protected leaf's deny, including when the leaf normally names a
file. Absent paths beneath read-only rows need no mount and a subsequent
command ranks any names the host creates there. The 400-row limit includes
parent pins, leaf masks and the read-only filter grant.

The saved-session read grant carries the same credential exclusions as the
Linux wrap. The existing deny resolver turns its patterns into literal
paths before the ranker runs. A directory the resolver cannot enumerate
stays masked, and a grant that would reopen it refuses the launch.

The runtime root holds a PID-marker registry of the created directories and
their owners. A directory is journalled as pending before it is created, so a
crash in between leaves an entry the sweep can retire. A pending folder is
removed only when it is empty, under its recorded parent, and newer than its
entry. A journal that cannot be read refuses every launch by name until a
restart. The boot sweep, which holds the host instance lock, sets it aside as
`shell-placeholders.corrupt-<time>.json` and starts empty, with one notice that
empty folders from before may remain.
Concurrent launches retain shared entries until their last owner
exits. A launch holds every tracked folder its rows equal or sit under. It
denies another run's live placeholder under its own write roots, and validates
its folders again when the command exits. A folder replaced on the host
meanwhile is named in the result (`container-placeholder-changed`). Boot and the next launch sweep entries whose recorded owners are gone,
checking process start identities to detect PID reuse. Cleanup only removes
empty directories whose identities and parents still match. A parent containing
an ordinary sibling written by the command stays in place. Linux shells use
the existing Git quarantine for controls created during the command and defer
host Git reads until it completes.

The static shell filter adds Unix socket and nested user and mount namespace
restrictions inside the container. The network namespace only permits direct
TCP to the invocation proxy and the command's own loopback. The proxy resolves
names, and approval scopes retain shared egress identity. The command excludes
localhost from proxy use so its own loopback services remain reachable.

Boot proves the launcher and filter hashes, the runtime root, and the required
system tools. This includes bubblewrap, slirp4netns, iptables with its restore
tools, and the namespace and interface commands from util-linux and iproute2.
The backend must advertise proxy enforcement and a canary must exercise a real
launch and its filesystem, loopback, socket and namespace boundaries. Host
settings that restrict user namespaces can prevent that proof.

After those checks pass, the same canary container measures raw-IP coverage
by the verdict rules shared with macOS and Windows. A bash prober runs every
target at once, each with a 3 s deadline, under a 12 s bound, and writes only
to its own file, so it cannot change availability. The control is a CONNECT
through the container's proxy to a per-boot `<nonce>.localhost`. The
container must read the listener's 403 refusal, and the host must record the
nonce. The other targets are `192.0.2.1:443` and `[2001:db8::1]:443`, a
just-closed port and a TCP arrival listener on the host's primary IPv4, and a
UDP nonce sent to a host-side listener, which is checked by arrival only. `rawIp` is `blocked`
only when the control passed, both documentation addresses were refused,
nothing reached the host, and the UDP datagram was measured: sent and waited
for, or refused locally. An unmeasured datagram leaves `udp-unmeasured`.
No canary has observed a TCP policy refusal (EPERM or EACCES) through the
launcher's slirp4netns network, so on it none counts as refused.
That network drops direct connects rather than refusing
them, so on it a timeout alone is never evidence. A dropped target counts as
refused by arrival only when all of these hold:
- a TCP listener on the host's primary IPv4 took an unconfined connect from Ave;
- the listener recorded nothing else while the container also connected to it;
- the namespace holds only `lo` and `tap0`;
- the firewall the launcher programmed drops all egress but loopback and the
  proxy. The container cannot read its own firewall, so Ave reads the restore
  payloads the launcher's network supervisor applied while the container runs.

The arrival listener counts the connections it accepts: only one, the
control's, is clean. A native control opens the container's firewall from the
container's own user namespace and sees its connect arrive, so the path does
deliver. A host whose primary IPv4 lies in slirp4netns' own network
(`10.0.2.0/24`) would not, so it publishes `unknown` (`arrival-unprovable`).
The launcher writes no IPv6 restore payload on a kernel without an IPv6 stack,
so such a host reads no firewall and is always `unknown`. The payloads are read
through one descriptor each, opened without following links, and count only
when this account owns them and nobody else can write them or their folder;
the canary's launcher runs under umask 077 for that reason.

Any arrival, at either listener, makes the verdict `unknown`, and a listener
that cannot bind leaves it `unknown` without making the container unavailable.
The published evidence kind is `arrival` for this backend.
The verdict lives in memory for the boot. An unmeasured or unavailable
container reports `unknown`. Settings names
missing packages and provides distribution-specific install commands. An
unavailable shell route applies the existing no-confinement floor, including
its session waiver and exact saved host-command rule when the floor is the only
reason to ask. Headless runs deny. A failed contained launch is refused.

The request carries no environment, because the launcher would put it on
bwrap's command line, where any local process can read it. The shell's
environment is a 0600 script beside the request under the runtime root, checked
against its hash at launch. The launch writes those bytes into a socket on
descriptor 9 and closes its side. It is never the file: the launcher's own shell
inside the container keeps descriptor 9 open for the whole run, and a file there
could be reopened for writing through `/proc`. The contained shell reads the
socket whole with `/bin/cat` into its positional parameters, loads it once in
a subshell (bash started as `sh` ends the shell on a failed assignment) and
then for real, and closes it before the command. This is proved natively under
dash and under bash started as `sh`. Every name must be one a POSIX
shell can export and does not own; any other name refuses the launch. The
filter helper closes every inherited descriptor but 9 and 4, among them one to
the launcher's user namespace. Once the environment has loaded under the
filter, the shell writes one byte on descriptor 4 just before the command. A
shell whose environment did not load exits 125 with no such byte, reported as
`container-environment-failed`, never as the command's status. A launcher error
with no such byte is a refused start. A launcher error after it is a failed run
(`container-run-failed`): its output is returned, because the command may have
run in part. The boot canary keeps at most 64 KiB of its launcher's output and
stops a launcher that writes more.

Cancellation sends TERM to the launcher and escalates to its process group
after two seconds if necessary. The launcher also enforces the command deadline,
and a run it ends that way is reported as timed out. Before spawn, the host
sets the launcher's `TMPDIR` to a private directory inside the invocation's
staging folder. After the launcher closes, the host scans that directory and
removes any remaining launcher-owned network state. The post-close watchdog
bounds discovery and removal. If cleanup cannot be verified, completion
reports the failure and the host logs the affected path. The raw-IP firewall
probe still locates state through its live network supervisor. Git quarantine
runs after every launch. The command shares stderr with the launcher, so an
error line there is never read as the launcher's verdict. A refused start is
read only from the launcher's own log in the request's staging folder under the
runtime root, out of the container's reach. The request staging and
placeholder holds are released after exit. The extra
network setup adds roughly 0.1–0.2 seconds to a typical command on the measured
arm64 host.

### Linux extensions and hooks in containers

**Status: on** (`holderRoute: true` in `src/shared/container-platform.ts`). No Linux extension or hook runs on the
legacy wrapper. With confinement requested through Settings, an unproven
extension start follows per-start consent. Forced extension confinement refuses the
start when its holder is unavailable. A process-kind extension requires a proven
holder and its own artifact admission. A user hook admitted under a container shell
plan is a holder of its own.

Extension processes (plugin children, MCP
stdio servers, the worker parent and workers) and hooks run as holders: each its
own bwrap sandbox, started by Ave, with a network namespace that holds only
`lo`. Holders need `bwrap` alone; the shells' `slirp4netns`, `iptables`, `ip`,
`nsenter` and `unshare` are not used, so a host without them contains its
extensions and hooks while its shells take the no-confinement floor. Settings
shows the two lines separately, each with its own missing-package list.

**Linux launcher version.** Both Linux architectures ship only `lxc-exec`
from `@microsoft/mxc-sdk` 1.1.0, pinned via the build-only
`mxc-linux-launcher` alias. Starting with 1.2.0, the launcher always waits
for a live child via `--info-fd` and `--block-fd`. The recording step cannot
satisfy that protocol. Linux packages exclude both SDK package trees.
Windows and macOS use the 1.3.0 SDK. Each target has one pinned source.

**Translation.** Ave writes the holder's bubblewrap request, as for a shell, and
runs the pinned `lxc-exec` once with a private capture folder first on its
`PATH`. That folder holds one file named `bwrap`, a byte copy of the pinned
seccomp helper, which records the launcher's call (each argument and the bytes
of its `--file` and `--seccomp` descriptors) instead of running it. Before
anything runs, the record must pass the structure checks: one record, the
required isolation words, every option on the measured allowlist, `--file` and
`--seccomp` as the only descriptor options, the exact program after `--`, and
every bind destination outside the launcher's baseline taken from the request
(a file deny is the launcher's `--ro-bind /dev/null`). A failure is
`request-rejected`, with no fallback. Ave then runs the recorded call itself,
with the system `bwrap` whose identity boot recorded, through the managed-child
gate, and admits it by a digest of the request, the call and the program.
**When the launcher pin changes,** a golden test of the option sequence for one
fixed request fails in the native CI step, so a person reads the new shape
before any user's machine runs it.

**The bridge.** Inside the namespace the helper listens on
`127.0.0.1:3128` and forwards each connection to the holder's own invocation
proxy socket, a Unix socket file Ave main holds. The proxy variables name that
port. The helper makes itself non-dumpable before it forwards, so a holder
cannot reach the unfiltered bridge even at `ptrace_scope` 0, and the holder's
own process gets the Unix-socket filter. The socket lives in a private per-run
directory inside the account's socket directory: one fixed name under the
verified system temporary directory, independent of the account's cache path.
The name is a function of that directory and the account alone, so every Ave
process of the account names the same path on its read floor.

**One name, by design.** The directory has exactly one name. When an entry that
is not this account's private directory holds that name (another account's
entry, a file, a link, or a directory open to others), Ave refuses by a named
reason and uses no other place: no random alternate under the temporary
directory and no per-login runtime directory. This is deliberate. A mask can only
be written for a name that every process of the account agrees on before any
socket exists, and a second name would be one that earlier launches never
masked. The cost is availability: while the name is held, Linux container
starts and socket placement refuse until the name is free. A name that disappears while it is being claimed is
claimed again, three times at most. The directory is never removed.

**Every launch proves the mask.** Boot tries to establish the directory and goes
on when it cannot; a launch never relies on that. Each launch that can show a
confined process the system temporary directory establishes the directory
itself (this account's, mode 0700, not a link) and then proves the mask on what
will actually be mounted, or refuses that launch alone:

- A container start establishes it before its rows are ranked. The request is
  refused unless, in its complete final list of rows (the ranked rows, the filter
  helper's folder and the launch's own endpoints), a deny for the directory is
  more specific than every row that reaches it, nothing inside it is writable,
  and the only read-only rows inside it are socket files of the allocation that
  launch holds. A request names such an endpoint by presenting the allocation,
  not a path, so another holder's socket cannot be named.
- A holder's recorded launcher call is checked again in mount order before it is
  replayed: after any bind at or above the directory a tmpfs at or above it
  follows, the launch's own socket is a read-only bind made after that mask, and
  nothing is mounted at or above the directory afterwards.

A process that finds the directory replaced places no further socket there,
because containers it started earlier mask the original; it still masks the
replacement in what it starts next. The canary also mounts its Unix-socket probe
from this directory. Failure to establish it or bind a canary socket reports
`shell-socket-unavailable` or `holder-socket-unavailable`.

**Known limit.** The invariant above assumes a stable verified system temporary
directory: once the account's socket directory exists there, it stays the same
directory for as long as anything started against it runs. A mask belongs to
the directory that existed when the launch was built. If the superuser or the
account itself removes the socket directory while confined processes run, and
another Ave process then creates it again and places a socket there, those
earlier processes are not masked from the new directory. The paths are also
opened, bound and mounted by name; the descriptor a process keeps on the
directory detects a replacement at each check and does not make those
operations atomic against the superuser or an unconfined process of the same
account. Another account cannot remove or replace the directory. The
Unix-socket filter still applies wherever a launch sets it. Ave refreshes the
directory's times at each launch that establishes it, so that an age-based
cleaner treats it as in use; that refresh is best effort.

**Verified.** The ready byte arrives after the filters are in place; the
resident set is read then: outer bwrap, inner bwrap, the launcher's `sh -c` where
that shell did not exec (dash does not), the helper, and online the holder under
the bridge. The inner bwrap is its namespace's init, so a holder that already
forked a daemon has orphans beside the launcher member; the launcher shell is
picked out by its exact words, and without one the first-started child is the
helper. A set short of a member stops and refuses the start, unless the run
already ended. At the ready byte the placeholder folders are validated again and
a changed one stops the holder by name; the staged request's bytes are compared
with what Ave wrote after the launcher read them. A stop sends TERM
to the holder's own process, waits, then TERM to bwrap and KILL to its group,
and is verified only when every member of the resident set read at the ready
byte is gone (four or five processes: both bwraps, the launcher shell when it
did not exec, the helper, and the holder under the bridge when online). A set
that cannot be read at all (a kernel without `/proc` children) refuses the
start even when its run already ended, so the canary reports the route
unavailable there. Otherwise the stop is
"cleanup unverified" and the existing quarantine applies. A per-holder marker
under the runtime root lets the next boot stop a holder an exited Ave left
running, matched by start time and executable, before the first listener opens.

**Boot.** A holder canary, separate from the shells', proves the route: the
pinned programs, the runtime root, a trusted `bwrap` and its namespaces, the
capture folder, then one real holder with a filesystem deny beside a control,
the bridge, the Unix-socket filter and no nested user namespace. The first
failure is the reason Settings shows. While it runs, starts wait; unproven,
each start asks once (headless leaves it unstarted) and a hook has no
substrate. The holder's raw IP is measured in its own namespace: `blocked`
needs the control through the bridge, `ENETUNREACH` for IPv4 (and IPv6 or
structural absence), no TCP or UDP arrival at the host's address with the
arrival control passed, and only `lo`; anything less is `unknown`.

Local inference uses the proven offline Linux holder. Until that route is
proven, inference is refused with `local-runtime-unavailable`.

**Limits.** A file deny binds the file present at spawn (above). A revocation
between the gate and the ready byte is caught by the post-start recheck, which
stops the holder. Linux holder limits include the following.

- **Write-deny globs (R3/A5).** bwrap binds literal paths, so a user write-deny
  glob cannot rank as a row: while one is set every Linux shell command and every
  holder start is refused (`pattern-row`), never asked. A literal deny works.
- **Folder identity without statx.** Where statx is unavailable the reported
  birth time is the change time; Ave detects that per process and identifies a
  placeholder folder by device and inode alone, so a folder made again at a
  reused inode number is not told apart there. A filesystem that keeps no
  birth time (statx reports 0) is identified the same way, folder by folder.
- **Canary tools at fixed paths.** The canary runs `/bin/bash`,
  `/usr/bin/timeout` and `/usr/bin/unshare` by absolute path. A host without
  them there (NixOS) reports `tools-missing` and every extension start asks,
  as on any host where the route is unproven.
- **Document engine.** The system-installed app runs unconfined. Before
  offering or starting it, Ave requires current proof of the pinned filter
  from every applicable Linux confinement route. See the
  [document engine design](document-observation-engine.md#optional-installation).

### Windows agent shells in Microsoft Execution Containers

**Identity and network (measured 2026-11-11).** On the installed per-machine
x64 build, shells used the owner's SID at Low Mandatory Level
(`S-1-16-4096`), with administrator groups deny-only and no AppContainer or
restricted SIDs. Ranked MXC filesystem grants and denies confine reads and
writes. Boot validation requires BaseContainer.
Low integrity alone does not prove read confinement.
Egress uses MXC network
policy plus `runtimeConfig.networkProxy` to the invocation's loopback relay
(DNS exception below). `ingress.default: "allow"` requests private-network
inbound, and `hostLoopback: "allow"` requests backend-dependent bidirectional
connectivity, not only proxy access. Inbound probes failed while host-listener
controls succeeded; these bounded measurements do not guarantee inbound denial.

Windows agent shells take the MXC route with no separate local-network setting
(owner decision 2026-11-25, [decision tree](permission-decision-tree.md)): each
command's relay endpoint holds its port on both `127.0.0.1` and `[::1]` and a
start is refused when another process holds either. A
`features.windowsShellLocalNetworkAccess` value saved by an earlier build is
ignored. Extension confinement, including stdio MCP servers, keeps its own
policy and its documented [D2 residual](../design/windows-extensions-mxc.md#7-resolved-owner-decisions).

By owner decision (2026-10-19, proxy-egress PR 9) a Bash or PowerShell tool
command on Windows runs in its own Microsoft Execution Containers (MXC)
BaseContainer when the host offers one.
The shell path uses the MIT-licensed
`wxc-exec.exe` launcher from `@microsoft/mxc-sdk` 1.3.0 at
`<resources>/mxc/<arch>/wxc-exec.exe` (x64, arm64), staged at build time by
`scripts/fetch-mxc.mjs` against `src/permissions/mxc-launcher-pins.json` (the
npm tarball's SHA-512 and launcher SHA-256 under `targets.win32-x64` and `targets.win32-arm64`). The extension process primitive
runs SDK operations in a dedicated supervisor under the packaged executable's
Node mode with `ELECTRON_RUN_AS_NODE=1`; the Electron RunAsNode fuse must remain
explicitly enabled in packaging configuration. The pinned packager reads this fuse
configuration globally. Only `runAsNode: true` is set, matching the runtime default;
every other fuse remains inherited, including newer unnamed fuse slots. The
packager applies fuse changes immediately before signing; the macOS path still
signs before notarization. A regression applies the installed fuse writer to a
copy of the pristine runtime fuse wire and requires every fuse value to remain
equal to its default. This global setting changes neither signing nor notarization
order on other platforms. Existing holders
are not routed to this primitive yet. SDK JS,
FFI addon and architecture-specific DLLs live under `app.asar.unpacked`.
Installed-byte pins cover SDK `dist` JavaScript, the FFI ESM entry chain and CJS
entries, locked nested `semver` JavaScript, PTY JavaScript/prebuilds, and the selected
bootstrap addon. Import-condition resolution must match those pinned roots; tests
record the static SDK spawn/probe import graph without executing native code.
This does not claim coverage of arbitrary computed dynamic imports.

Package manifests use the required semantic pins for `name`, `version`, `main`, `exports`, `type` and `imports`, including field absence and condition declaration order; descriptive/build metadata may be removed by packaging. Their raw source hashes remain archive/staging audit inputs. Every JavaScript, addon, DLL and executable entry still requires its exact SHA-256. The locked nested semver tree is copied explicitly through Windows extra resources into its pinned unpacked path because dependency collection can hoist it. PTY `.pdb` files are a declared debug-symbol category, excluded from runtime pins and packages because they are not loaded; no executable hash is skipped. The `node-addon-api` tree used to build PTY prebuilds is a declared `build-only-headers` category, excluded explicitly from package files and runtime pins at both its installed nested path and its hoisted root path. PTY runtime JavaScript loads prebuilt addons and does not import those headers or their build tools; before-pack verification does not require unused header bytes.

Empty `node-pty/.bun-tag-<16 lowercase hex digits>` patch-install markers are declared package-manager bookkeeping and are removed before packaged inventory verification. Nonempty or malformed markers remain unexpected payloads and fail verification.

Before-pack source verification also requires the original package-manifest byte hashes; semantic verification applies to normalized packaged manifests. `bun run update:mxc-pins` regenerates file hashes, semantic manifest fields and both native architectures deterministically from installed sources. `bun run check:mxc-pins` (`node scripts/update-mxc-pins.mjs --check`) fails on drift without rewriting pins. Missing optional target addons are staged from their separately verified archives into temporary sources and cleaned up; `--no-download` requires all sources locally. Archive, launcher and license trust anchors remain explicit review inputs. The required CI aggregate includes generated pin checks and packages both Windows and both Linux launcher targets using lock-keyed runtime archive caches. The Windows native payload packaging job runs both targets under the containment launcher with a cached runtime download to cover the native-host collector path. Successful packaging checks delete their owned temporary trees, failures retain and report the exact path. Strict packaged inventory checks include the FFI, PTY and nested semver trees; unknown scripts, manifests, binaries and redirects fail closed. Retained source/declaration/license allowances are scoped by path and extension. Unused PTY local build/source directories and non-target prebuilds are declared packaging exclusions; unknown selected-target files remain available for rejection.

**POSIX native packaging.** macOS arm64 ships no launcher. It ships the SDK's `libmxc_ffi.dylib` in `app.asar.unpacked`, excluded from signing so it keeps its Microsoft signature; the after-pack and after-sign hooks check its bytes against `targets.darwin-arm64.library`, and every shell supervisor checks it again at start. koffi's darwin addon is unpacked and signed by the app, so its upstream hash is pinned before signing and verified at packaging. The `targets.darwin-arm64.launcher` pin remains a record of the tarball. Linux ships `<resources>/mxc/<arch>/lxc-exec` for x64 and arm64; packaging stages it from the installed SDK when available and verifies the SHA-256 in its `targets` entry. The POSIX library pins can be regenerated with `bun run update:mxc-pins --launchers-only --no-download` alongside the launcher pins. Launcher packaging checks default to the host targets and accept `--target <platform-arch>` for explicit checks. The [macOS shell route](#macos-agent-shells-in-containers) uses its pinned library when boot proves containment. The [Linux shell route](#linux-agent-shells-in-containers) also ships a hash-pinned static musl filter for each architecture. Deb and RPM packages recommend the three system packages used for the network namespace.

Windows x64 preparation runs the launcher ownership and path-classification proofs and the sandbox helper checks. It publishes checked helpers and the interpreter mirror for the regular and tier shards, which also consume the build job's exact-tree plan. The eight regular shards use two workers each. Payload packaging, script tests, and the development build and boot smoke run in separate contained jobs alongside the matrices when preparation is selected. All three results feed the required `build-and-test` aggregate.

The packaging regression uses the production dependency declarations and installed dependency graph, with production build configuration and the same locked dependency collector. A reduced graph with added root dependencies is insufficient: hoisting can keep a nested build dependency in that graph while moving it to the root in the application graph. The installed collector reproduces this relocation on macOS too; it is not established as an operating-system-specific omission. The check requires an installed nested PTY header tree before collection and its absence, including the hoisted root copy, in the assembled payload. Diagnostic-only entry/output, unsigned packaging and the focused SDK finalizer do not replace the full application hook or execute native code.

The nested runtime-pin audit has two results: `node-pty/node_modules/node-addon-api` is build-only and excluded, while `@microsoft/mxc-sdk/node_modules/semver` is required at runtime and copied through explicit extra resources before exact resolution, semantic manifest and byte verification. There are no nested `node_modules` pins under `koffi`; its selected optional addon is staged at its pinned top-level package path. Installation-only nested command shims are pruned as described below.

The installed SDK inventory rejects unknown files. Its allowed archive extras
are declarations/source maps, README/license text, generated native declarations,
provenance metadata and the explicit unused backend filename set in the integrity
verifier. Nested runtime dependency files are checked against their pins; the
locked semver package additionally permits its LICENSE, README and `range.bnf`.
Named semver command shims under nested `.bin` are installation-only extras;
symlinks must target the pinned command, and packaging excludes/prunes that
directory. Unused native backends are removed before packaging.
Before any native require the supervisor verifies these pins and the
whole selected native directories plus the packaged executable/runtime DLL inventory,
then loads only the verified bootstrap addon. The inventory is recorded after
assembly and signing, and all non-system loaded modules must match it or the SDK pins.
That trusted addon immediately restricts this process's DLL search to system
and verified native directories before SDK import or native container loading.
Every enumerated module is audited; only the selected-first diagnostic list is bounded, with
`nativeModuleCount` and `nativeModulesTruncated` recording omitted paths. A large
valid snapshot does not disable the process.
Loaded paths and allowlist paths, including the actual system directory, are
realpath-resolved and normalized identically before admission. Only pinned files
or modules under that system directory are admitted. WinSxS and injected EDR/IME
modules elsewhere fail closed with `MxcIntegrityError`; signatures alone do not
authorize them. This compatibility policy remains native-unverified. Startup
refuses loader overrides, tamper and unexpected modules without a backend retry.
The trust model allows user-owned installation
contents and does not protect against the same user racing replacement after
verification. The current per-machine installer setting is unchanged and is not
required by this trust premise. See [the bootstrap and lifetime contract](../design/windows-extensions-mxc.md#placement-and-dll-loading).
A private inherited key/liveness pipe and direction-authenticated bounded frames
connect main and supervisor; EOF starts teardown even while control input is blocked.
Startup cancellation sends a stop frame while retaining liveness through native
process observation, so cancellation cannot imitate owner loss and release the
process pin before duplication. A failed stop-frame send closes liveness for
EOF-driven teardown. After readiness has confirmed observation, disposal closes
liveness immediately to interrupt a backpressured control reader. Forced
termination waits for the cleanup deadline.
The supervisor explicitly clears inheritance on fd 3 as well as all three control
standard handles, resolving fd 3 through the running runtime’s `uv_get_osfhandle`
export; unavailable protection is a capability error. The supervisor retains a
non-inherited kill-on-close job without breakaway permission before SDK spawn.
Terminal receipts follow stream drain, native wait and disposal. After spawn resolves, the supervisor retains a non-inheritable query/synchronize process handle and sends its PID and handle in an authenticated `native-created` receipt. Main acknowledges only after its synchronous lifecycle observer can duplicate the process object; the supervisor retains its handle through that acknowledgement, including during cancellation. The packaged diagnostic main retains its duplicate until the external controller has checked the object and can independently observe terminal signaling. No lifetime job handle is duplicated. Missing acknowledgements remain bounded by owner-EOF teardown and its cleanup watchdog. Missing receipts,
crashes or cleanup deadlines after possible native creation remain failures with
unverified termination. Authenticated failures before native creation preserve
integrity, capability-unavailable, contract or supervisor-lost error types.
The packaged diagnostic entry requires the explicit build-time flag
`AVE_MXC_VERIFICATION_BUILD=1`; normal builds omit it and remove stale diagnostic
output, and every platform’s packaging hook checks the build record and files.
Actual packaged imports, DLL paths and job/PSEC descendant cleanup require native
verification on x64 and arm64 before readiness or holder activation. Each shell
command spawns `wxc-exec.exe --config-base64 <request>`
from the launcher's own directory (`mxc-windows.ts`, `mxc-shell-launch.ts`);
no administrator rights or UAC prompt are needed per run. Installation follows
the existing per-machine installer configuration.

The SDK payload includes pinned `mxc_ffi.dll` and `wslcsdk.dll`; packaged native
loading must establish the dynamic dependency inventory on each architecture.
The remaining backend executables are excluded because Ave never takes their
paths: `winhttp-proxy-shim.exe` is the elevated, UAC-raising proxy fallback of
the AppContainer tier, which MXC refuses for `runtimeConfig.networkProxy` with
egress deny + ingress allow (the only shape Ave sends; boot also requires the
probe of that request to report that the `base-container` backend can serve
it); `plm.exe` is the elevated tracing helper
behind `telemetry`, which Ave never enables; the daemon and host-prep binaries
serve the WSL-container, Windows Sandbox, isolation-session
and AppContainer+DACL backends. Every PR 9 measurement ran the launcher alone
in its directory.

- **Detection.** On the boot path the launcher's sha256 must match the pin,
  `--probe` of a request shaped like a real one (loopback proxy, default-deny
  egress, no DACL fallback) must report the `base-container` tier, and
  `--dry-run` of the same request must report that validation passed. The dry
  run prints no tier since 1.1.0, so the probed tier is required: a missing or
  different tier, or exit 0 without the validation result, is refused. The
  probe has two answers: served (`base-container`, no DACL changes) or not
  served (no tier, an error and the host facts), reported as
  `container-unavailable`. Any other answer, a legacy tier name included, is
  a failed probe. The
  probe reports only whether the ProcessContainer backend can serve the
  request; network-policy and PSEC checks happen at launch, so the start
  probe below (loopback proxy, `exit 0`) is what refuses a proxy contract the
  host cannot carry. These checks do not start a container. MXC is then `checking`: off the
  critical path, System32 Windows PowerShell
  5.1 must start (`exit 0`) in a real container of that shape (reduced
  caller-owned environment, proxy mode; a cold start can take tens of
  seconds). Until it settles, shells take the approved-host route and Settings
  says the check is running; when it passes, the effective route switches to
  MXC. Detection reads what the launcher does,
  not the build number: MXC no longer requires PSEC 1.1 for an
  identity-less loopback proxy (the launcher queries host support and the
  directions depend on the Windows build), so the exact request must still
  validate and start. Any failure
  leaves the shells on the approved-host route with its
  reason in Settings (a proxy-only boot keeps its proxy). A PowerShell start that
  fails with `STATUS_DLL_INIT_FAILED` (`0xC0000142`), which a non-interactive
  session such as SSH causes, is reported as `unverified-session`, not as MXC.
  A container runtime root that was not proved private is reported as
  `runtime-root-unproved`, whatever the container prerequisites, and the probe
  starts no container. Sandbox HOMEs live under that root, so every sandboxed
  process (terminal, shells, MCP servers, workers, extensions, the memory map) is
  then unavailable, each with that named reason, until a restart or an install
  repair.
- **Integrity.** Detection hashes the launcher at boot, and the first command
  hashes it again before its launch; that result is cached for the process. A
  mismatch at boot leaves the shells off MXC (`launcher-mismatch`); at launch
  it fails the command closed. This assumes the per-machine installer
  (`nsis.perMachine`): the file lives where only administrators can write, so
  the signed-in user cannot swap it after the check. A source checkout's
  `resources/` is user-writable; that is a developer setup. For extension
  holders, the owner approved one exact read-only file grant for the
  byte-pinned `ave-job.exe`. The host checks its raw SHA-256 against the architecture-specific helper built into the main bundle
  before admission and rechecks before native creation, which requires the
  protected-install image hold. The workload can use the managed interpreter and sealed dependency exceptions defined in the
  [permission decision tree](permission-decision-tree.md).
- **Boot plan** (`windows-sandbox-plan.ts`). When Windows shell or worker confinement is requested, Ave starts the relay. Shell containment requires live MXC readiness. Extension containment requires the live holder capability and per-start proof. The worker setting is independent of shell-governed hooks and host-owned offline inference.
  The relay supplies network mediation. Eligible host shells require approval
  when MXC is unavailable. Windows isolated agent terminals are unavailable.
  An MXC shell, its proxy listener and its process tree are scoped to one
  invocation. Background processes in that container end with the invocation.

- **Filesystem.** A container working directory inside the runtime root is
  refused, except the launch's own issued HOME (matched by path and file identity).
  The per-command filesystem lists are ranked for MXC
  (`rankAdmittedMxcFilesystem`): the protected read floor drops grants not under a
  pierce, a user's read deny drops every grant beneath it and refuses a launch
  whose pierce it covers, a write grant under a `denyWrite` path becomes read-only, a deny
  strictly inside a grant becomes an explicit `denied` entry when the path
  exists, and grants that do not exist are dropped. Measured: a more specific
  grant wins over a denied parent, a missing `denied` file path still blocks its
  creation, and a missing `readonly` directory does not block its creation, so
  a `denyWrite` path that does not exist is written as `denied`. An existing
  `denyWrite` path strictly inside a writable grant is written as `readonly`,
  except where a read deny is the nearest rule at or above it (an Ave home
  moved into a writable project): a read-only entry, being more specific,
  would re-open that deny, so the path is written as `denied`, and stays
  read-only only under a grant more specific than the deny.
  Missing nested denies are raised to the first missing component strictly
  inside a writable grant; raising onto a grant root or outside all writable
  grants fails closed. The shell cannot create that missing directory during
  this spawn. Denies are recomputed each spawn, restoring precise entries once
  it exists; an approved file tool can still create the directory.
  The three [required Windows write denies](permission-policy-design.md#os-shell-sandbox-policy)
  are exact and never raised to a parent. One whose parent is missing ends
  `watched`: the write grant proceeds, and the result records the name with
  its nearest existing folder and that folder's volume and file identity. The
  outcome check accepts a watched row only at the deny's own path, under the
  deny's own anchor object, with every covering write grant's object in the
  deny's pinned ancestor chain. An independent deny under the same missing
  parent refuses the launch unless the policy already denies the parent at
  its own path. The container composers state the Ave home read boundary at
  each of its roots, including the legacy profile `.ave` when the active
  home is elsewhere. That boundary covers the absent legacy home and its
  sensitive children. An ordinary project's missing `.ave` remains writable
  while its required children are watched.
  Admission does not depend on a live watch. The launch's last synchronous
  check (shell activation, the holder's check before native creation) confirms
  the folder is still the ranked object and the first missing component is
  still missing, then claims every watched row or none; a refusal names the
  protected path. Only a started launch fences host consumers and is checked
  at its release. Once the parent exists, the next launch denies the name
  exactly; a running launch keeps its claim until it ends, since its grants
  are fixed.
  Literal denies apply throughout the command.
  Pattern deny canonicalization checks the reach of each admitted literal
  prefix against the base allows (`baseAllows`) and the Git discovery
  read-only rows (`markerReads`) in the same synchronous locality decision
  as expansion. Only existing marker rows enter the read-only expansion rules.
  Pattern denies are enumerated at launch; a file another process creates during a command's lifetime that first matches the pattern is not covered until the next command.
  In the six installed x64 runs observed on 2026-11-11, node opens of the Ave
  home, config, browser-profile and user key-store boundaries were denied;
  PowerShell opens at the Ave home and config boundaries were denied except
  Read-Attributes-only opens, with no boundary `ReadFile` or `QueryDirectory`
  observed.
  Attribution of each native access decision is an unknown implementation
  detail; the observation covers those runs and access modes only.
- **Policy transport.** Requests that exceed the inline command-line budget
  use a random 128-bit named pipe served by the existing path-kind helper.
  The helper has two host-only roles: path classification/facts and policy
  delivery. Both use the same packaged-resource resolver, never PATH lookup.
  Policy bytes arrive over private stdin. The pipe's protected descriptor
  grants access only to the current user; the pipe rejects remote clients,
  and its first instance must be new. Four instances fill the fixed instance limit
  before readiness, leaving listeners available during PID binding and the
  launcher's back-to-back opens. Each connection's kernel-reported PID must
  match the spawned launcher, whose process handle remains open during
  delivery. Impostors receive no policy and consume none of the two reads;
  the authenticated-read budget is atomic across all instances.
  Message-type instances retain byte-read mode and send a zero-length message
  after the payload drains, giving read-to-end clients a clean EOF without
  closing an instance handle. A discard-read loop over duplex access waits for
  the client to close before disconnect; client writes are discarded and cannot change policy bytes.
  The delivery deadline and process teardown also bound blocked I/O and
  clients that never close. All four handles remain reserved until teardown.
  Spawn failure, owner EOF, release and the bounded delivery deadline close
  the server; teardown waits for helper close, and delivery failure also
  terminates a bound launcher.
- **Outbound connections and identity.** Each command gets its own loopback
  proxy listener (`egress-invocation-listener.ts`). The request scopes the
  proxy endpoint to that port with `egress.default: "deny"` and
  `hostLoopback: "allow"`. The listener forwards
  to Ave's egress relay and stamps the command's egress token on every request it
  forwards, replacing any `Proxy-Authorization` the client sent, so refusals
  are attributed to the command that made them. Except for a loopback address
  the user wrote in the conversation, it refuses loopback and
  unspecified destinations in any numeric spelling, IPv4-mapped and
  IPv4-compatible IPv6 included. Measured on Windows 11 26H2 (build 26300): a
  container reached its own port, and could not reach another command's port,
  another loopback listener, `localhost` or an external address directly
  (`1.1.1.1:443`, `8.8.8.8:53`); a forged identity was replaced by the
  listener's; a container could not terminate a host process of the same user;
  and when its process timeout fires or `wxc-exec.exe` is killed, every process
  in the container ends with it. MXC shell egress identity is
  `kernel-channel`, and extension identity follows the selected backend.
  `egressGrantScopesFor` applies `maxEgressGrantScope` (`kernel-channel` →
  `always`, `shared` → `conversation`) to both approval choices and grant
  reuse. Origin and destination class further limit the scopes; terminal
  tabs and extensions keep their own policy. The PowerShell parser connects to
  nothing: once a fixed start after boot has proven that form on this host, its
  request names no proxy and denies egress, ingress and host loopback. Until
  then, and after the launcher refused a fixed start of that form, it keeps the
  form of a command. How a parsed text ends never selects the form.
- **DNS is not confined.** Name resolution goes through the host's DNS client
  service, outside the container's WFP filter. Inside a container, `example.com`
  resolved and an unknown name returned NXDOMAIN. The host DNS client cache can
  answer both lookups, so these results establish access to the host resolver.
  The resolver remains a potential egress path outside the proxy. MXC shell
  and extension plans report `dns: "host-resolver"`.
- **Windows desktop shell readiness.** The static launcher queries remain
  mandatory. Only a silent, timed-out read-only inventory or dry-run child
  that the host stopped and confirmed exited may be replaced once within
  the original deadline, after verifying the launcher and scratch directory.
  This does not retry a refused check, a container launch or a user command.
  For the default desktop shell, if inventory exceeds the foreground budget
  and the protected holder is unavailable, the window may finish opening
  with the shell route still checking. The private root, launcher pin,
  ancestor and proxy checks still apply. This requires no pending trust
  review, no explicit activation and no worker or MCP holder demand.
  Neither a host shell nor a container shell can run on a pending route.
  The original inventory and a real contained exit must both succeed
  before publishing a verified shell. Shutdown or a replaced route voids
  late results. A demanded holder still has to settle before extension
  startup.
- **Shell raw IP egress measurement.** The existing post-boot shell start check
  measures egress in a container with the same network policy as a user shell.
  The control requires a `403` with the `x-ave-egress-refused` header for a
  random loopback destination and a matching refusal recorded by the host
  invocation proxy. The script attempts direct TCP connections to
  `192.0.2.1:443`, `[2001:db8::1]:443`, and the host's primary LAN IPv4 on a
  high port absent from the host's listening table because the initial host
  check found TCP port 135 open. The LAN target can only downgrade coverage.
  UDP is checked by arrival only.
  The host listens on that LAN address at an OS-assigned port, and the script
  sends the launch identifier as a nonce. The host lookup, listener open and
  close, contained start, and host evidence acceptance share a sixty-second
  deadline. The script uses up to three
  seconds per target and twelve seconds overall, with one second reserved for
  exit. The host can wait up to three seconds for a sent datagram within that
  measurement deadline. Boot and background admission can use the successful
  exit after the private directory is removed and the runtime root and launcher
  are checked again. The shell route reports unknown raw IP coverage until
  the full observation completes. Only the same live route can receive
  a late blocked verdict. That update preserves the route identity for
  in-flight searches and outstanding failure reports. Quit ends the watch. A loss confirmation runs the full check with its own listener and nonce.
  Background index admission may join a still-running boot check. Otherwise
  it runs a fresh contained PowerShell exit with the same launcher pin,
  private scratch directory, root checks, proxy policy and cleanup. This
  availability check neither repeats the host network lookup and packet
  diagnostic nor emits another coverage verdict or reachability warning.
  Opening a visible conversation search on Windows may start that same
  check alongside the first catalog read. This does not issue admission.
  Only an unfinished start on the same route can be claimed. An unused
  success is discarded and a failed start invalidates existing evidence.
  A superseded query releases its waiter immediately. The check continues
  for a replacement on unchanged sources, without crossing a queued write.
  It cannot reuse a completed check. The plain exit
  check uses the remaining startup
  budget if the invocation listener is unavailable. A measured launch's exit
  result determines shell availability.
  `rawIp: "blocked"` requires the control to pass, an IPv4 local `10013`
  refusal, IPv6 refusal evidence, no TCP response on the LAN target, and no UDP
  arrival. A local IPv6 `10013` is measured evidence. For IPv6 no-route codes
  `10051` or `10065`, a successful read of the container token with all three
  network capability SIDs absent is structural evidence. The script reads the
  token by running the pinned `ave-job.exe --mxc-token-capabilities`, which
  prints the capability SIDs as a JSON array. The measuring container gets an
  exact read-only grant to that one file (LEAD decision D-L5). No other probe
  request, agent shell or holder gets it. The host withholds the grant when the
  protected read floor covers the lexical or canonical path, and rechecks the
  file's identity and pin right before and after the spawn. A missing, withheld
  or changed helper reports no SIDs. So do a non-zero exit, any stderr output,
  output that is not an array of non-empty strings, or a missed deadline. With
  no SIDs the evidence is never structural on its own. The helper exits 125 with
  no output unless it runs with exactly that argument under an AppContainer token. Card E(ii),
  “proxy-mode evidence accepted” (owner decision 2026-11-28), also accepts
  these no-route codes as structural evidence even with `S-1-15-3-3` present
  when the host lookup confirms no IPv6 route to the T6 target. In the same
  proxy-configured probe, the container must read the proxy's `403`, the host
  must record the refusal nonce, the host LAN IPv4 connection (TL) must
  return `10013`, and the UDP probe must run and observe no arrival. A
  route-capable host requires direct T6 refusal for proxy-mode evidence. An
  unknown host route leaves the proxy-mode exception unavailable. Without
  either structural basis, a no-route result leaves IPv6 unmeasured and
  coverage unknown.
  A successful TCP connection or remote refusal yields `rawIp: "unknown"`
  with a `raw-ip-reachable` warning. A matching datagram yields unknown with
  `raw-ip-reachable (udp)` even if the contained start fails. A UDP timeout or
  local send refusal leaves the TCP
  verdict standing. An unavailable UDP observation leaves coverage unknown
  when TCP would otherwise support a blocked verdict.
  Unconfirmed TCP or UDP listener cleanup leaves coverage unknown while the
  host continues cleanup.
  The host accepts a single complete evidence frame with its launch identifier.
  Missing evidence or a failed control leaves coverage unknown. Shell
  availability follows the PowerShell exit result. The measurement file record
  contains the launcher hash, schema, network section, and Windows build.
  Reachability warnings are logged separately. The evidence kind stays in
  memory for the current boot, and coverage is reported on Windows MXC shell
  plans and in the Windows substrate snapshot.
  The container request and host proxy enforce the network policy. Extension plans retain
  `rawIp: "unknown"`. Direct UDP and ICMP remain unverified.
- **Inbound.** Proxy mode requires `ingress.default: "allow"`, which grants
  the container `privateNetworkClientServer`. The pinned SDK describes
  host-loopback allow as stateful outbound connectivity at baseline; native
  ingress support adds container-hosted servers. The 2026-11-11 installed x64
  measurement found a listener bound to `0.0.0.0:18555` unreachable from
  loopback, LAN, overlay-network and remote peers, while host-listener controls
  succeeded. Firewall and audit policies were unchanged, so attribution to
  a particular filter or firewall rule is an unknown implementation detail.
  These bounded refusals do not establish an inbound boundary. A parser request
  without a proxy entry denies ingress, and its container holds none of the
  three network capabilities. The
  separate account's connect-only WFP filters do not protect MXC-shell inbound.
- **UI.** Containers run with `ui.disable: false` (PowerShell 5.1 does not
  start without Win32k), clipboard `none` and input injection off. A contained
  process can still open windows on the user's desktop and so could draw a
  fake dialog; MXC's docs call this "not the lockdown the schema's default
  implies". A window from a shell command is not trusted UI.
- **Shells.** PowerShell runs as System32 Windows PowerShell 5.1 with
  `-EncodedCommand`. Git Bash cannot start in a container: MSYS2 is denied the
  named-object directory it creates at startup (`0xC0000022`, in every
  session). Planning sends recognized Git Bash agent requests to the existing
  local-desktop host approval path. A command runs outside the sandbox with
  one-time consent or an eligible exact or token-prefix project rule. The
  permission decision tree defines the attendance and rule checks. Inside a container `cmd.exe` answers "Access is
  denied" for an unquoted absolute program path (`C:\Windows\System32\whoami.exe`,
  any casing) while the quoted path and a bare name found on `PATH` run
  (measured); the PowerShell launch quotes its path and is started by the
  launcher itself, not by `cmd.exe`. .NET Framework's `Invoke-WebRequest`
  ignores the injected `HTTP(S)_PROXY` variables and fails closed.
- **Settings.** Permissions shows the substrate chosen for shells and
  extensions, the MXC unavailable reason with the Windows build, the Bash
  limit, and the DNS channel.
  There is no Windows shell local-network setting: once the start probe
  passes, status and the diagnostics bundle report the MXC route for shells.
  Extension confinement and its local-network policy remain independent.
- **Extension disclosure (row 6).** The Permissions card renders the
  extension state from `SandboxWindowsSubstrateInfo.extensionPlan`, never from
  `extensions` alone: `checking` and `rejected` say starts are refused and that
  nothing runs unconfined. `unavailable` and `off` say extensions are not
  confined. Every closed reason maps to a catalog key. A ready MXC plan is
  described as a selection, not proof that a process runs contained (a
  plugin's Doctor card shows its own `windows-mxc` confinement, labelled
  "Windows container (MXC)"). That selection discloses the holder's dedicated
  proxy endpoint and its unverified owner (D2), the requested bidirectional
  loopback, the host firewall's role in inbound protection, and the protocol
  limits reported by the plan. It also discloses untrusted
  windows with clipboard and input injection off (D3); ancestor
  query/enumerate grants that expose names and metadata, cascading into nested
  folders, including profile and `AVE_HOME` sibling names and other plugin IDs
  (peer-measured `descendantEnumeration: visible`); the effective temp in the
  AppContainer profile under the staging home; DLL search from cwd/PATH and
  holder-writable folders that the host does not harden; Bash hooks refused in
  a container (D4); `NODE_OPTIONS`/`NODE_PATH` configurations refused; and the
  binary MCP reviewer marker that does not name the backend. The chat input's
  sandbox badge adds an extension warning when extension confinement was
  requested and the plan is not `ready`, even while shells are healthy; it
  shows nothing for a ready or unrequested plan. Holder and lifecycle refusals
  (`executable-not-admissible`, `holder-workspace-busy`, `bash-incompatible`,
  `holder-environment-refused`, `holder-quarantined`,
  `worker-transport-unsupported`, `native-entry-required`,
  `extension-readiness-refused`, `plugin-child-termination-unverified`,
  `plugin-lifecycle-quarantined`, and the hook's `hook-settle-deadline` and
  `hook-termination-unverified`) are localized on the host and end with their
  stable code. Hook denies and MCP rows carry that text. A plugin's Doctor
  detail carries it when the refusal is raised by the factory that admits and
  spawns the child (`native-entry-required`, `worker-transport-unsupported`,
  `extension-readiness-refused`, `plugin-child-termination-unverified`); other
  factory and start errors keep the generic Doctor text, since a start failure
  is a child RPC error and may carry paths. A quarantined MCP server's row
  (`McpServerState.containedQuarantined`) says reconnect is blocked until Ave
  restarts. A quarantined plugin's card (`lifecycleQuarantined`) says it cannot
  restart until Ave restarts, and adds that its contained process keeps the
  folder access it started with only when `grantsRetained` is true, i.e. a
  quarantined sandbox grant incarnation is still registered (stop, drain and
  startup quarantines hold no quarantined grant incarnation). Outside a container, a stop
  that reaches its limit counts as finished once the exit is confirmed: the card says that
  the plugin was ended (`endedAtStopLimit`) and the user can switch it off and on; Ave
  does not replace it by itself. A folder removal whose revocation did not
  finish (`cleanupPending`) reports that as status text, never a confirmation,
  because the user performed the removal. The MCP tab re-reads server state
  when the window regains focus or becomes visible.

MXC's proxy mode forbids direct
egress rules, so a loopback worker channel cannot reach a container; host
protocol 5 gives workers stdio control instead, and the container worker adapter
follows it. Windows PowerShell 5.1 and Node inside a container start only in an
interactive session: in the SSH session-0 window station both fail with
`0xC0000142`, which detection reports as `unverified-session`. An
interactive-session probe (2026-10-16) ran both with `ui.disable: false`, which
the containers use. The PR 9 measurements ran `cmd.exe`, `curl.exe` and a
native probe from session 0 through the same request builder and listener;
the PowerShell 5.1 launch itself awaits an interactive-session run (owner
checklist in PR #22).

## Security And Audit

Security-sensitive areas are intentionally centralized:

- `src/permissions` for policy and approval decisions;
- `src/lib/logger.ts` for structured application logging;
- `src/ipc` and `src/preload` for process boundary contracts;
- `src/boot` for startup wiring and policy initialization;
- tool executor and sandbox helpers for runtime enforcement.

Changes spanning these areas merit proportionate cross-cutting review. That
review is advisory, never a merge gate.

### Invocation terminal rows and denials

Each tool invocation ends with one terminal allow or deny outcome. Only the invocation ledger (`src/tools/invocation-ledger.ts`) commits
that row. Whoever ends the call writes it through the ledger's row writer: the
rule, the unknown-tool check, a human answer, a hook input mutation, the host
on an integrity failure, cancellation, or the shutdown deadline. Records beside
the outcome, such as asks, plugin operation rows, mode changes, and directory
grants, use their own writers, and those writers refuse a terminal row. They
also refuse any deny that is not a plugin operation record. The one exception
has its own writer: the quit's refusal of a permission mode change, which
belongs to no invocation.

The invocation runner obtains the public native execution-plan projection and
issues the command's display selection before permission routing. A disposable
route supplies its own selection. The terminal outcome records whether the
invocation was refused or cancelled. The runner can publish a command block
using the active turn's identity. The refusal carries the selected route and
the pre-start outcome, which the transcript tool card and command block display
together. A refused block has no effect observation scope and no terminal permit.

Every deny row has a terminal kind, `denied` or `cancelled`. The writer that
builds the row sets the kind, and the row type will not accept a deny without
one. A permission denial is `denied`. Its sources are a rule, the unknown-tool
check, a human refusal, a hook input mutation, a host policy check, and the
host on an invocation or integrity failure. A cancellation is a stop that no
permission decided, and it is `cancelled`. Its sources are a user abort, the
host shutdown seal, the shutdown deadline drain, an abort during execution,
plugin generation admission ended by runtime shutdown, a stopped rationale
card, and a stop or quit that ends an open approval card. A bound human refusal
keeps its `denied` kind when an abort follows the gate's acceptance, including
before the runner resumes and when the host writes the row.

At commit time the ledger checks the effective invocation abort signal, which
includes admission, inherited turn, and coordinator approval signals. When it
has fired, a `denied` row becomes `cancelled` unless a person settled it or the
host is writing a replacement integrity refusal. The abort's reason
(`user aborted turn` or `host-shutdown`) comes first and the writer's reason
follows. The rule covers a hook cancelled by Stop, an escaped `AbortError` that
reaches admission settlement, and a shell preparation that throws after abort.

If the invocation or rationale writer fails before the ledger claims the row,
the host clears any selected answer and attempts one replacement integrity
denial. That replacement remains `denied` after abort and fires
`PermissionDenied` for a non-governed call. The attempt ends failed. After
claiming the row, the ledger emits its terminal kind and other allowlisted
fields to the app logger. Delivery is best effort.

The ledger fires one `PermissionDenied` lifecycle event for each `denied` row
it commits, including a human denial the rationale gate settled before Stop.
A `cancelled` row fires none. Governed tools
fire none either: a tool with an operation policy, or a call under a plugin
authorization lifecycle, still gets its deny row but no event. This one rule
lives in the ledger's row writer and uses the claimed kind and invocation state.
No call site emits `PermissionDenied` itself, and a source guard test enforces
this. The guard also flags any lifecycle dispatch whose event is not a literal.
The lifecycle writer fires the event only for a denial that the ledger created, and
the type system enforces that rule.

### Permission decisions during shutdown

Desktop and headless shutdown share the same service teardown. The early
running-turn interruption waits up to three seconds for turn journals to
settle. Shutdown routines run before service teardown can seal tool admission.

Service teardown aborts the main, side chat, and pane turns and shuts down the
rationale service. It then seals the invocation ledger and signals every
running turn again without waiting for turn journals. The seal aborts active
tool calls, plugin operation grant requests, and permission mode changes.
Late admissions have an already-aborted signal. The approval gate records
`host-shutdown` for cancelled requests, then service teardown disposes
question requests, stops MCP policy refresh, and disconnects MCP.

The invocation ledger joins terminal settlement, including interrupted governed
operations. A cancelled tool approval keeps the same tool-use ID as its ask.
Lifecycle HTTP hooks and script hooks observe the invocation signal. Broker
calls cancel through their request connection.

The existing hard shutdown deadline bounds the join. Failed or timed-out
cleanup force-kills managed children. That path seals invocation admission
first. Logging uses the ordinary app sink and is independent of shutdown
status.

### Query credential masking

Both scrubbers in `src/shared/dlp.ts` mask credential query values, signed-URL
signatures and session tokens, by the credential detector contract in
[multi-source-git-marketplace.md](../design/multi-source-git-marketplace.md).
A value ends before the delimiters of the text that carries it, so a scrubbed
JSON log line in a diagnostics bundle stays one valid object. The value is
masked up to `&` or whitespace. A quote, backtick or `>` ends it earlier only
where it closes an opener still open before the value (an odd count of that
quote at the same escape depth, or an unclosed `<`) and a delimiter follows;
any other quote is masked with the value. The count covers the whole text
before the value, so an unrelated quote there, such as an apostrophe in
prose, can open the span that a later quote closes. An opaque signature is
masked in a signed query, identified by its other parameters, and elsewhere
only by a digest or mixed-case base64 shape, so a digest option such as
`?sig=sha256` stays readable. Query syntax is read through up to three
percent-encoding layers and three layers of JSON `\u00XX` escapes; a fourth
layer is outside the contract.

### Home path redaction

The redactor identifies tokens in the original audit or display text. It
replaces literal-only home paths in place and keeps their suffixes. If a token
contains a home occurrence visible only after up to three layers of supported
escaping, the redactor replaces the entire token with `[home-token]`. This
includes mixed tokens that also contain a literal home path. Neighbouring
text within a mixed token is removed with it. Malformed escapes and deeper
encodings are outside this contract. On Windows and macOS the home matcher
uses Unicode case folding.

Detection supports JSON string escapes, percent encodings, the supported HTML
entities, and hexadecimal `\xHH` escapes as UTF-8 bytes or JavaScript code
units. Braced Unicode and octal escapes are outside the supported families.

Home spellings containing a double quote, a control character or a filename
backslash on POSIX are unsupported. A configured home that is itself a
filesystem root is also unsupported, including drive roots, UNC share roots
and POSIX `/`. The generic users/home text rules still apply for those homes.
Home paths joined without a separating delimiter are unsupported. This includes
directly adjacent native and slash spellings, a file URL joined to another
home path, and copies joined with a dot. An earlier copy can remain visible.
In these joins, the redactor can replace an entire token containing only literal
homes with `[home-token]`, removing its suffix. This is an exception to the
literal-only suffix rule above.
For supported homes the redactor matches both the configured spelling, with
trailing separators removed, and the normalized spelling. Platform path
normalization collapses dot segments and duplicate separators without
consulting the working directory.

The generic users/home rules redact any account's profile in display text and
in audit path values (`redactFsPath`), after the configured home's own forms,
with `[home]` or `file://[home]`, under a drive (also after a `\\?\` or `\\.\`
device prefix, which is kept), a UNC server and optional share (both kept), a
`/users/` or a `/home/` root. A profile name is letters,
marks, digits, `._-` and apostrophes before a letter or digit, each also
percent-encoded up to the same three layers or written as a JSON `\u` escape,
whose backslashes double with each serialization. An escape-like run followed
by the same run of backslashes before a folder name is a separator, so
`C:\Users\bob\uface\x` keeps the folder `uface`. Its separators may be
encoded either way too. Encodings deeper than three
layers are outside the contract. Words after a space join the name in a path
value, before a separator, a quote, the value's end, or a query or fragment. In display
text they join only inside a quoted or backtick span that starts with the home,
before a separator or the closing quote. Elsewhere in text a name stops at
whitespace, a JSON-escaped space (`\u0020`) included, so a following command
argument stays visible, and the rest of an
unquoted spaced name of another account (`/home/Demo Smith` as `[home] Smith`)
is a known residual. Command text inside a JSON string value is unquoted shell
text too, so `{"command":"cat /home/Demo Smith/x"}` becomes
`cat [home] Smith/x`, while a quoted path inside it, as in
`cat \"/home/Demo Smith/x\"`, is masked in full. The configured home matches
literally, spaces included.
A name stops where a drive profile joins it directly, so the joined home is
redacted too. A home path right after a URL authority, plain or percent-encoded
and with escaped host bytes, keeps the separator that ends the authority, for
the configured home and the generic rules alike. An escaped byte joined
directly to a configured home, as in `/home/bob%C3%A9`, keeps the base literal
boundary and stays after the marker.

### Windows object ownership

An elevated Windows token usually has `BUILTIN\Administrators` (`S-1-5-32-544`)
as its default owner, so a file or directory the app creates is owned by that
group rather than by the user. Admission (`assertCodexLocations` in
`src/main/codex-executable-location.ts`) treats owners in two ways:

1. **Inside a private root, every component must be owned by the current
   user.** A private root is a directory admitted as `private-directory`: the
   subscription runtime directories, and the `executable-`, `artifact-` and
   `probe-` directories and copies made in them. Ownership there is
   established only through `claimPrivateOwnership`, and through
   `createPrivateObjects`, `createPrivateDirectories`,
   `createPrivateDirectory` and `createPrivateTempDirectory`, which create
   objects and then claim them. A claim asks the resident ACL host to read
   each owner on the path object itself, without following a reparse point:
   - an object the user already owns is kept, without asking for
     `WRITE_OWNER`;
   - an object owned by `S-1-5-32-544` is given to the user, on a handle that
     re-reads the owner before it sets it. For a non-reparse directory, that
     same write sets a protected owner-only DACL with inheritable full control;
     files and reparse points use an ownership-only write;
   - an object with any other owner refuses its request, and nothing in that
     request changes. A claim is sent in requests of at most 128 paths and
     24,576 characters of JSON-encoded paths. When it spans several requests,
     the ones already answered keep the owners they set. A refusal still fails
     the whole claim.
   The reply must then show the user as every object's owner. When a claim
   fails, a creating helper removes what it made. The ephemeral `executable-`,
   `artifact-` and `probe-` directories are created and claimed per run. The
   ten persistent `subscription-runtimes` directories are claimed every time
   the subscription service starts. One that an earlier elevated run left
   owned by `S-1-5-32-544` becomes the user's again; one owned by another
   account refuses start and is left as it is.
2. **Outside a private root, the owner must be the current user or a trusted
   system principal.** This covers a private root's ancestors (among them
   `AVE_HOME` and `subscription-runtimes`, which admission does not claim) and an executable's location. The trusted principals are SYSTEM
   (`S-1-5-18`), `S-1-5-32-544` and TrustedInstaller. Admission also accepts
   the sandbox principals and capability SIDs it identifies. This does not
   depend on the token's default owner. Write access there is judged by the
   access entries, not by the owner.

On Windows, home privacy checks still recognize legacy sandbox deny entries.

- **Private storage boundaries are protected at creation.**
  On Windows, boot creates `AVE_HOME` and the `secrets`,
  `subscription-runtimes`, `keys`, `certs`, `config` and `runtime` boundaries with
  `O:<user>D:P(A;OICI;FA;;;<user>)`, using `NtCreateFile` with
  `OBJ_DONT_REPARSE` relative to a pinned directory handle.
  - `runtime` holds uv, the Python installs, the venvs and the uv cache.
    Repair never copies into it: a nonconforming `runtime` is set aside
    for deletion and created empty, and its contents are rebuilt from the
    plugin lockfiles when a plugin next needs them. Until a rebuild
    succeeds, the plugin reports "Python runtime rebuild needed" and does
    not start. There is no offline fallback to older contents.
    A venv rebuild passes `uv venv --clear` only for a path whose realpath
    stays inside the managed `runtime` directory. Residual: a path component
    swapped between that check and the clear. Swapping one requires write
    access to Ave's own `runtime` directory or its ancestors, so the attacker
    would be the same user. That is outside Ave's threat model, the same scope
    as the CI cleanup decision. uv 0.13.9 also canonicalizes the path again
    before it removes anything.
    Python provisioning sets `UV_SYSTEM_CERTS=1` so the bundled platform
    verifier uses the OS trust store and certificate policy. Certificate chains
    can be accepted or rejected differently from the earlier combination of
    native roots and WebPKI. See the [0.11.0 changelog](https://github.com/astral-sh/uv/releases/tag/0.11.0#breaking-changes).
    Real provisioning with uv 0.13.9 passed on Windows over a direct route
    with system trust, and on macOS through an HTTPS CONNECT proxy.
    Residual: a TLS-inspecting corporate proxy was not available to test.
  - CI's interpreter mirror falls back to the GitHub release URL. That fetch
    keeps the default redirect behaviour: the final host is not pinned, and the
    auth header is dropped on a cross-origin redirect. uv's digest check still
    applies to the downloaded archive.
  - No sandbox grant names `runtime` itself, so a grant entry left by a
    crash does not land on the boundary's own DACL.
    - A bundled program inside `runtime` (an MCP server or hook) is granted
      read on the children it needs: `runtime\uv`, or its env root's
      `venv` and `python`.
    - A plugin's `hostDirectory: ["runtime"]` declaration grants read on
      `runtime/python-envs` and `runtime/uv`, and the workers it delegates
      map onto those roots.
    - A writer that would create a runtime child (uv materialization,
      Python setup, a plugin child's envelope) first checks that boot's
      boundary is present and, on Windows, owner-only. It never recreates
      a moved one; a restart does.
  - Off Windows, boot sets `config` and `runtime` to 0700 on every start,
    through a no-follow handle.
  The helper is the first creator of the home. A plain `mkdir` would leave an
  inherited DACL, which the helper's create-or-open keeps and RootSafe refuses.
  Mutation and repair happen only under the host-instance lock.
  Every process start runs `createAveHomeIfAbsent` in `ensureWorkspaceCwd`, its
  first home write, before the lock. If the home is missing, that step only
  creates it, with the owner-only descriptor, then reads RootSafe back.
  It does no repair and no runtime-root claim, and it seals nothing.
  An existing home spawns nothing. If the create fails, the start writes nothing
  under AVE_HOME. It anchors cwd, which is the default workspace root, in a fresh
  empty `ave-workspace-*` directory under the OS temp directory. That is never the
  temp root itself and never AVE_HOME. mkdtemp inherits what the temp directory
  grants, so the start verifies the directory with the same private-temp check
  as the scratch directory (`verifyPrivateTempDir`): a real directory, not a
  link, owned by this account and, off Windows, closed to other accounts. On
  Windows that check relies on the per-user temp DACL, as the scratch directory
  does. If the check fails, the start refuses with a configuration error and
  never runs with a foreign-writable workspace. On exit the directory is removed
  only while it is still empty, never recursively. Boot then degrades as for any
  home failure.
  `bootstrap()`, under the lock, runs the full protection and seals the result.
  RootSafe, OwnerOnly, the extra-principal list and the configuration read
  verification evaluate allow entries only. A deny entry never grants access,
  so it cannot let another principal in. Ave preserves existing legacy deny entries
  and excludes them from its removal guidance. Protected-root repair keeps the original deny
  ACEs in order. Repair leaves an owner-only boundary as it is, and the
  workspace rewrite keeps an inherited deny. A boundary Repair recreates, or a
  runtime root it claims from Administrators, starts as `D:P` owner-only.
  Under the host-instance lock, Ave walks the local volume through retained
  non-following handles. It refuses drive roots, the account profile itself,
  redirected drives, unknown volumes, reparse points and ownership other than
  the token user. A protected root qualifies when it has the canonical explicit
  inheritable owner FullControl grant and each foreign Allow is plain and
  explicit. Ave removes all those Allows, including root-only read grants.
  The legacy unprotected mkdir shape qualifies when the only foreign entries
  are inherited Allows for SYSTEM or Administrators and the user has an Allow.
  That repair installs `D:P(A;OICI;FA;;;<user>)`.
  The root repair writes only the root's own DACL, with
  NtSetSecurityObject, which reaches no child. SetSecurityInfo, used before,
  also propagated into existing children. In native run 4 that propagation
  turned the workspace's stale inherited SYSTEM and Administrators entries
  into explicit ones, before any other writer ran. The boot that repaired
  the root then re-inherits the descendants itself (ReinheritHome): it
  drops each inherited Allow the repaired parent no longer passes down and
  keeps explicit entries and every Deny, so it only narrows. It does not
  follow links, skips protected children, and stops at an 8 s budget; a
  stopped walk is reported in the diagnostics. Only a boot that repaired
  the root walks. Content review offers the same repair for one item
  (RepairAccess, which also strips that item's explicit foreign Allows)
  instead of deletion when the item's only problem is foreign access, and
  it labels a read-only foreign Allow as read access. The repair only
  narrows: trust withdrawn in a session stays withdrawn. The boundary subdirectories are
  protected and checked on every boot by Repair and OwnerOnly. The one
  exception is `workspace`: the cwd, the default workspace root and the
  in-project auto-write scope.
  Ave checks the root identity and descriptor again after a repair. A clean
  root takes the inspection-only path. Trusted writes recheck the boot object's
  strict root grant shape and refuse if the evidence changed or is unavailable.
  An external DACL restamp can still occur within one admitted syscall or synchronous commit turn, and the next turn checks the root again.
  Marketplace content prepares and verifies immutable payloads before selection.
  The ledger selects passive and agent content together with its prepared projections.
  The saved settings file selects provider and messaging revisions together with their
  declarations and provider key references. An explicit settings repair binds its
  staged revision to the admitted settings evidence and any unresolved journal.
  The repair stays withheld until the committed selector names that revision or a
  verified successor. Retention includes unresolved and rollback-dependent
  generations while their retirement cannot be proved durable.
  The protected `packages/recovery-identities.json` file holds a versioned list
  of provider and messaging package keys for repair. Windows records known keys
  before attempting a settings write. A key provides a management target.
  An exact committed settings revision allows Ave to clear the corresponding key.
  The existing configuration and manifest checks still decide which files are
  trusted.
  Each boundary's parent is opened without creating it or accepting a reparse
  point, then its volume and file identity are compared with the pinned home.
  Short and long names for that same directory are equivalent; repairs and
  child opens still use the original home handle.
  Every boot whose root passes RootSafe checks the workspace on a no-reparse
  handle, whether or not that boot repaired the root. The workspace is the
  process's own cwd, so the handle is opened for READ_CONTROL, WRITE_DAC,
  read-attributes and SYNCHRONIZE with full sharing. A request that could
  include DELETE is a sharing violation against the cwd handle. A
  workspace that cannot be opened is reported as a diagnostic, never
  treated as clean. If its inherited allow
  entries are anything other than the single user entry a protected root
  passes down, Ave rewrites only that directory's own DACL: its explicit
  entries and inherited denies in order, then that entry. It then reads the result back.
  Because the check runs on every boot, a boot whose rewrite failed is
  retried. That boot was refused with no repairs, and the root may already
  be `D:P` owner-only. The same holds when the request times out.
  A link, a protected DACL, a foreign owner, or a workspace that cannot be
  opened or read is left as it is. A write that fails, or a read-back that
  does not match, refuses the boot.
  After protection, the workspace's own entries are read. An explicit or
  inherited allow that grants write to any principal other than the user,
  SYSTEM or Administrators is a workspace extra principal. The boot is
  refused, and Settings names the principal and shows `icacls
  "<workspace>" /remove *<sid>` for each explicit one. The command does not
  drop the workspace's inheritance. A foreign read-only entry is reported
  as a diagnostic only.
  Any other root is refused. Settings then shows the exact `icacls` command. It
  drops inheritance, then removes every grant and deny of each explicit extra
  principal (`/remove *<sid>`).
  The boundary list is checked against the sensitive-path table. The host
  guard (`src/permissions/sensitive-paths.ts`) matches a path against the
  table's Ave home rows as resolved now. Off Windows the resolved rows are
  shared across checks and rebuilt when any entry their resolution walked reads
  a different identity, type or link target, or a missing name appears; a home
  with a non-ASCII name or a link the walk cannot vouch for resolves its rows
  on every check. Accepted risk (security review 2026-12-21): a same-user
  process with write access to the home or its parent that swaps a row's
  directory for a link and back while the rows are resolved can keep a wrong
  row until the next change, not for one check only; confined children cannot
  write there. The first
  protected boot commits `config` with defaults, never with root content: root
  settings, policy and secrets are unverified, so only the closed restriction
  fields (`permissions.blockReadsOutsideWorkingDirectories` and `managed` when
  `true`) carry into the default documents, and secrets never do. The commit
  stages each absent document inside the protected directory, writes a fresh
  `config/.ave-config-sources.json` (`{}`) and a fresh home content trust
  manifest, then flushes and atomically renames `config/.ave-config-migrated`.
  Root files are then moved aside. Both path owners use the root until commit.
  The holder of the shared host-instance lock migrates, whether desktop or
  headless. Execution-mode and child processes without that lock only resolve
  the current on-disk layout.
  A refused home is never migrated, and its root is not trusted. If an
  earlier verified boot committed `config/`, the refused boot keeps reading
  and writing there. Each access verifies `config/`'s own protected
  owner-only DACL, never the root's, so the committed policy still applies,
  and boot reaches the privacy refusal and its fix command. Before this,
  reading the root found nothing and the configuration error stopped boot
  (native run 4). A marker with invalid content is refused. A home that
  never committed `config/` stays root-only. The first read in a run
  decides the location, and the run keeps it, so a marker that appears
  later in a refused home never moves its configuration.
  On a refused boot every authority store outside a verified boundary reads
  as absent: root `permissions.json`, `permissions/user-approvals.json`,
  `permissions/project-rules`, `permissions/shell-egress-hosts.json` and
  `permissions/reviewer-cache.jsonl` whatever the committed state, and the
  root settings, policy and secrets of a home that never committed `config/`.
  The reviewer cache then lives in memory only.
  Only a closed restriction overlay applies from those unverified bytes:
  the `deny` rules of `permissions.json` and of project rules, and
  `requireExplicitApproval`, `managed` and
  `permissions.blockReadsOutsideWorkingDirectories` when they are `true`.
  Allow and ask rules, saved approvals, the stored mode and every other
  field are ignored, and bytes that do not parse apply nothing here (a file
  pending review denies instead; see permission-policy-design.md). Writes to
  those stores are refused with `AveHomeConfigurationRefusedWriteError`
  ("fix the folder permissions first"), so nothing rewrites a user's file
  from its absent view. The boot continues to the refusal notice. Every
  approval card is marked `homeFolderRefused`: a remembered allow (exact,
  rule, folder or network grant) applies once with a localized notice. A
  durable mode switch or reviewer choice applies for the session with a
  notice. A deny-always is not saved; a legacy-pattern deny lasts the
  session in memory. A workspace-root removal whose grant prune is refused
  stays pending. Extension installs and updates (plugins, MCP servers,
  skills, agents, commands, boot installs, the managed git runtime) are
  refused while the home is refused. On POSIX a home that is not a directory
  owned by the user, is group- or other-writable, or sits under an ancestor
  owned by another account or writable by others (a root-owned sticky
  ancestor such as `/tmp` is allowed; ancestors include every folder holding
  a symbolic link on the way, followed link by link) is refused with the `posix-root-unsafe`
  category before any mode is changed; Settings names `chmod go-w` as the fix.
  No process caches the configuration location. Every read and write inspects
  `config/` and its marker without following links. Windows read certificates key
  the home root's RootSafe and protected `config` OwnerOnly checks on each object's
  volume serial, file ID and ChangeTime. These predicates inspect no ancestor
  DACL. Every path ancestor is keyed by volume serial and file ID, without its
  ChangeTime: unrelated child-entry writes must not invalidate verification.
  Every read checks directory-entry reparse state and directory shape along the
  path. Cold native verification returns identities from its actual handles,
  which must equal observations before and after verification. An ancestor swap
  refuses the read; a DACL timestamp change requires full verification. Stable
  reads spawn no process. POSIX directory verification retains device/inode checks.
  Configuration ownership comes only from the live shared host-instance lock;
  other processes start read-only and receive `AveHomeConfigurationNotOwnerError`
  with "Ave is running; close it or use the app" on mutation. Existing host routes retain
  their permission gates. Execution-mode secret provisioning is refused and
  non-owner boot skips secret migrations. There is no configuration file lock,
  process-start identity or stale-record recovery. Owner mutations share an
  in-process FIFO queue, verify boundaries and resolve their destination inside
  that queue. Within this scope, synchronous atomic staging creates and renames
  check the previous certificate immediately before their syscall and re-key only
  the affected directory's ChangeTime immediately afterward, without yielding.
  A certificate already stale before the syscall is verified again from fresh
  DACL facts, as a read would: a root's ChangeTime also moves when an entry is
  created in it (a first boot creates its folders after the first configuration
  read) or its access-control entries change. The write proceeds only when that
  verification passes on the same certified objects.
  A changed identity, ancestor or other boundary refuses re-keying. Async callback
  completion never re-keys a certificate. Foreign changes after the immediate
  observation still force verification. A concurrent same-account DACL change
  inside the syscall-to-observation window remains a residual race: that account
  already controls these protected objects; other accounts lack WRITE_DAC.
  Synchronous owner migration completes before services start.
  `AVE_HOME` is used exactly as supplied, even when its basename is `config`.
  Readers reject reparse entries, compare file identity before/open/after,
  require a regular file of at most 4 MiB and check stable timestamps and bytes.
  A vanished file triggers one fresh resolution; persistent absence after an
  observed file or commit raises `AveHomeConfigurationUntrustedError`.
  A commit writes only absent documents. A `config/` without its marker that
  already holds a document other than the exact default the commit would write
  (a repaired or hand-restored folder) requires recovery: nothing is written or
  committed, the boot treats the home as refused with the reason `recovery`
  ("Configuration requires recovery"), and the user moves `config/` aside and
  restarts. A linked, unreadable or invalid root source carries nothing and is
  reported. A malformed regular marker can be removed for retry only inside a
  verified protected directory. The source record is empty, so protected-boot
  cleanup moves every regular root file to `<name>.post-migration-<UTC timestamp>`;
  a diagnostic and a system boot notice name the preserved copy. Cleanup never
  merges root data into committed configuration.
  Home content trust. Other inputs in the home that change what Ave runs or
  allows load only when vouched for by `config/.ave-trust-manifest.json`, read on
  the verified `config/` boundary: `{version:1, state, entries}` where `state` is
  `fresh`, `bootstrapped:false` or `bootstrapped:true` and each entry key (home
  relative, `/`-separated, lower-cased on Windows) holds `current` and at most
  one `pendingWrite` SHA-256. Covered inputs are `permissions.json` and the
  `permissions/` stores, `mcp/servers.json`, `governance/mcp-policy.json`,
  `plugins/registry.json` and every `plugins/.cache/*/install-receipt.json`, the
  plugin contribution and agent-plugin trust approvals, `skill-approvals.json`,
  `routine/routines.json`, `work-board/templates.json` and
  `work-board/workflow-runs.json`, the marketplace sources, states and snapshots,
  `packages/ledger.json`, `packages/recovery-identities.json` on Windows,
  and `packages/mcp-installs.json`, `AGENTS.md`,
  `user-preferences.md`, `memories/MEMORY.md` (each other `memories/*.md` note
  carries a provenance entry that is not a review input; see Memory), and each
  first-level entry of `skills/`, `agents/` and `commands/` (a file hashed as
  `sha256("ave-file-v1\n" + sha256(bytes))`, or a tree hashed as
  `sha256("ave-tree-v1\n" + sorted "<path>\0<sha256>\n")`, so the two kinds never
  share a digest; names that differ only in case on Windows are refused). An
  empty file with no entry (what a file lock creates before the first write)
  reads as absent. `work-board/board.json` is not covered. A board row names a
  workflow run only by `runId`; what the run was started by, its template
  version pin, stage runs, joins, gate state and result and output hashes are
  kept per `runId` in `work-board/workflow-runs.json`, which is covered from its
  first host write, and every reader of run authority reads that file alone.
  Run fields written into a board row are dropped on load, give no authority
  and are not shown. While the run file is pending review, or is larger than the
  read limit, every board row stays listed, each template row that names a run
  is marked pending review on that read, and no template run is started or
  changed; an entry that does not parse is left in place and marks only its own
  row. A run record carries `settled` once the run is over, and
  only a settled record is ever removed: when no row lists it as its current
  run or in its run history, checked when a row is deleted, on every later
  template-run start, and when a run whose row is gone or no longer holds it
  ends. A record whose row write failed is read back against
  the board: it is settled as an error and pruned when its row names another
  run, and stays as it is when the row names it or the board cannot be read. A
  row keeps the full record only for its current run: once the row names a
  newer run, a settled record its run history still lists keeps only how it
  ended and each stage's status, times, result hash and output hash, in the
  same covered file.
  Archiving a template keeps its runs; a real template delete removes that
  template's run records in the same change.
  Entries that do not parse are never removed, and nothing is removed by age.
  A write that would grow the run file past the read limit is refused, so the
  file stays readable and deleting rows makes room again.
  Run-engine API: `runs.list()` on the board store returns every
  readable run record, whether or not a row names it, or `pending-review`
  while the file awaits review; at boot the engine adopts back each record
  without `settled`, and the board's boot reconcile leaves every row that names
  a template run to it. `updateRun` changes only the run a row names, and
  ends it only as completed, denied, failed or stopped; `settleRemovedRun`
  writes a run by its id once its row is removed or lost, and ends it only as
  that removal while its class, read again under both locks, still allows it.
  Either reaches `runs.settleRun`, the one write that sets `settled`. And
  `runRowsOnDisk()` tells where each run's row stands on the board file on
  disk: it names the run, holds it only in its run history, is there without
  either, does not validate, is lost or is gone. Consumers do not read that:
  `runClasses()` gives each unsettled run's class from the one classifier
  ([Work board run endings](./work-board-run-ending.md)). A board file that is missing, does
  not parse, is not an object with an items list (`null`, a list) or awaits
  review shows nothing. A board write moves a file that does not parse or has
  no items list aside to `board.json.corrupt-<ms>-<hex>.bak` before it starts
  from an empty board. A move that fails refuses the write
  (`work-board-file-not-set-aside`, before any row id is issued) and leaves
  the file byte for byte as it was; a later write tries the move again.
  Row ids come from one counter that `board.json` does not own: the run file
  stores `rowIdFloor`, the highest row id ever issued or seen, and never
  lowers it. Only a create issues an id. It takes the next id above both the
  floor and the board's `nextId - 1`, and stores that id as the floor before
  the row is written, so no id is issued twice, whether `board.json` is
  deleted, restored from an older copy or edited to a lower `nextId`. The
  floor as read is never below an `itemId` a stored run names; a run file
  without the field reads it as 0, raised that way, and the first board load
  raises it to the board's `nextId - 1`, which is at or above every row id
  in the file. The boot copy of a legacy plugin board goes through the
  floor too: it is made only while `board.json` is absent and the floor is
  0, or a copy was started and never finished with no id issued since (one
  issued since could be a row the copy does not hold). One run file write
  marks the copy started (`legacyBoardCopy`, with the sha256 of the bytes it
  writes) and raises the floor over every id it holds before it is written,
  and only `board.json` read back holding those bytes marks it done; a
  create never does. While a copy is started and not done with no id issued
  above it, a create first makes it whole, and is refused with
  `work-board-copy-pending`, issuing no id, while it cannot be written or
  marked done; every other board write first marks done a board on disk
  holding its bytes and is refused while that mark cannot be stored, so
  nothing is written over the copy before it is done. A board that is not
  its bytes is the host's: it is never written over and never marks the
  copy done. With no board and no single valid legacy board left to copy,
  a create goes on too; an id issued then is above the copy's, so it is
  never made. A legacy board is only ever read: none is deleted or written
  over. When there is not exactly one that reads as a board, nothing is
  copied, and boot shows one system notice, once per home, that the legacy
  board was not moved and where it is. A copy whose write fails is made
  again whole by the next create or boot, a boot that finds its bytes marks it done, a boot that
  leaves it started seeds no sample rows, and a copy made, with or without
  ids, is never made again; none of its ids is issued again. A mark that
  does not read (one without the hash among them) counts as a copy done.
  While the floor cannot be read or stored (the run file awaits review, is
  past its read limit, does not parse or cannot be read),
  every create is refused, never thrown, with `work-item-ids-unavailable`;
  reads stay as described above.
  Once the next id would pass the safe-integer limit (2^53 - 1), which only
  a hand-edited row id or floor brings about, every create is refused with
  `work-item-ids-exhausted`; the floor never lowers, so creates stay refused
  until both files are set back by hand.
  A create that writes over a board file that showed none of its rows
  (missing, not parsing, without an items list) stores the id it issued as
  `unknownBelow` in the board; a value that
  is not a row id reads as the largest safe integer, so no row id the board
  does not list is read as gone, whatever it is. A row id below it that the
  board does not list is lost: the row may have been in the file written
  over. A later create over a board that again shows nothing stores its own,
  higher id. A run on a lost row ends `error` (`template-run-lost`), written
  by its run id, at boot and live alike, and keeps its record while the mark
  stands. Every later write keeps the mark until no run that is not over may
  be on a row below it (none is stored there, and the run file reads with
  no entry that does not read as a run): the engine's prune of settled runs,
  at boot and after a run whose row is gone or lost ends, then drops it, and
  from then on a lost run's record is pruned as a gone row's run is, so lost
  records do not pile up over repeated damage. Only the mark judged so is
  dropped: one changed since (a later create's) stays. A mark that cannot be dropped
  then (the board write fails) stays until the next prune.
  An entry of the run file that does not read as a run (not a run, not
  valid, or sharing its run id with another entry) is listed with its place
  among the file's runs, the sha-256 of its JSON and the row it names when
  that reads as an id (`unreadableRuns`), and the board shows an unreadable
  run record card for each. Its discard removes, at once and with no
  confirm, that one entry, named by its place and hash; it starts, cancels
  and settles no run. One whose place no longer holds such an entry with
  that hash is refused (`work-board-row-changed`) and writes nothing. It
  passes the project check a row delete does: it is refused, as not found
  and writing nothing, unless the entry's project, the project its own
  start names and that of every board entry it could belong to (each with
  its id, and each without a usable id) are authorized; one that names a
  row while the board file shows nothing is refused. Its start is read off
  the entry's own `runStartedBy`, never off the row id it holds: the root
  of a Create and run (none for an unscoped one) or the approved scope of
  its schedule attachment; an entry whose start names no project that can
  be read is refused with `work-board-run-owner-unknown` and writes
  nothing. Before
  it, the run file as it was is copied to
  `workflow-runs.json.invalid-runs-<sha256>.bak` beside it, once per
  content; a copy that cannot be made fails the discard. The discard then
  runs the prune above, so the mark drops once nothing else in the run file
  could be a run below it. Every other run file write keeps each top-level
  key the store does not own and each entry that does not read, as JSON
  writes its parsed value, and makes the same copy first when the file's
  bytes are not the text it was read as. A run file that holds a key twice
  in one object is not read at all (`workflow-runs-duplicate-key`): the
  board shows that notice in place of its rows, no run starts or changes,
  and nothing is written over the file until it is fixed by hand.
  A row that names a template run as planning, awaiting approval or
  executing while the run file (read, not awaiting review) holds no entry
  under that run id and no entry without a string run id, which could be its
  record, has no run: a start writes the record before the row names it, so
  only a record pruned or discarded with the row put back by hand, or a hand
  edit, leaves it so. Every reader is told `templateRunError:
  "template-run-not-found"` with `runStatus` `error`; its revision stays the
  stored row's, and boot reconcile and adoption write nothing for it. A run
  or a move of it is refused with that code. The user clears it from its
  card (`ave:work-board:clear-run`, with the revision the card showed and
  the run id): the row stores `error` and its run history entry for that run
  closes as `error`, as reconcile closes an interrupted run, with no activity
  entry. The clear starts, cancels and settles nothing and writes no run
  record; it is refused (`work-item-changed`) unless the row is still as its
  card showed it and the run still has no record, and (`moveRunActive`)
  while this host runs the item. An absent run file holds no record. While
  an entry without a string run id is there, the row is shown as it says
  until that entry is discarded.
  Invariant: a run's row is gone only when the board file on disk proves it.
  That takes all of these: the file is readable; the id is at or above
  `unknownBelow`, so the board was readable before the write that dropped
  the row; the file lists no row with that id; every entry of the file is an
  object with a usable id (a safe integer of 1 or more); no entry with that
  id fails to validate; and nothing in the file, in an entry valid or not or
  under any other top-level key, holds the run's id as a string. Short of any
  of these the row reads unreadable: the
  run waits, nothing cancels it and its record is kept. An entry without a
  usable id (a string, a fraction, a missing, `null`, zero or negative id, a
  number past the safe-integer limit, or an entry that is not an object)
  could be any row, so while one is there no absent row reads gone or lost.
  Once the mark is dropped, an id below where it stood that the board does
  not list reads gone without the proof that the board was readable: the
  mark drops only when no run that is not over can be on such a row, so
  this ends no run and only lets settled records be pruned; a row put back
  by hand after that names a run with no record, as above.
  A row renumbered by hand that still names its run holds the run's id, so
  the run is not gone either; and a row under the run's id that neither
  names nor holds it reads unreadable, not as no longer holding the run,
  while another entry holds the run's id (two rows whose ids were swapped
  by hand). One delete is proof on its own: a user's delete of a listed
  row, made only while the row is as the revision its card showed
  (`work-item-changed` otherwise). The run that row named is read off the
  row deleted, never looked up by its id. When the run file holds it as a
  run of that row that is not over, the delete first stores its delete
  intent there (`deleteIntents`: that row id and that run id), before the
  board write; an intent that cannot be stored refuses the delete and
  writes nothing (`template-runs-pending-review`,
  `template-runs-too-large`). One rule alone ends a run from its intent
  (`classifyRun`, class `due-delete`): the intent is
  open (the run file holds its run once, readable, not over and of that
  row) and the board file on disk, read after it, lists no row with that id,
  has no entry with that id that does not validate, and holds the run's id
  as no string value under (a) below; whatever else
  the file holds (entries without a usable id, an `unknownBelow` mark
  above it) does not matter. Short of that the intent waits: the delete
  may not have landed, or the file still holds what could be the run's row
  (one made invalid or given a twin by hand, or kept as a string). The
  delete itself only wakes the engine to read the intents; every reader,
  start, decision and adoption reads them again while one waits, so a run
  whose row goes later ends then, with no restart. A due run a restart left
  parked is taken over by that id first, as its adoption would, and ends
  the same way; an adoption that meets it while it is being cancelled
  leaves it to that cancel, and one an adoption took over first is
  cancelled from there the same way. A crash between the two writes loses
  nothing: boot adoption reads the intents first, and a due run ends
  `cancelled` as its row removed, never as an orphan, lost or parked run.
  A delete whose board write is refused, or fails while the file on disk
  still lists the row naming the run, takes its intent back; one that fails
  after it replaced the file (a directory sync) keeps it, and the board
  store shows the board on disk, as below. An intent goes only with the run
  file write that settles its run, or once the file holds no such run that
  is not over; a takeover that fails keeps it, and the next start,
  decision, reader or boot tries again. The run of any other entry is
  untouched. Every gone id is at or below the floor,
  so the row was issued and then removed, never one not issued yet. A run
  whose row is gone, or holds it only in its run history, is cancelled as by
  Stop and settled with `settleRemovedRun` (item-removed or orphan); its
  record is then pruned, or shrunk to its summary while a run history lists
  it. A run whose row is there without naming or holding it ends `error`
  (`template-run-lost`), written by its run id, at boot and live alike, and
  its record is pruned. Valid rows that share an id are all read as rows
  that do not validate, so no run is read off a twin.
  Every top-level key of the board file other than `version`, `nextId`,
  `unknownBelow` and `items` is written back by every board write, as JSON
  writes its parsed value, before the items list; a row moved by hand under
  such a key still holds its run's id there, so its run waits. Before the
  first write that would change the file's bytes this way, the file is copied
  aside as below.
  A row that does not validate is kept in the file by every board write,
  after the valid rows, as JSON writes its parsed value,
  which can differ from its bytes (a number past the safe-integer limit,
  other spacing). Before the first write that would change those bytes, the
  file as it was is copied to `board.json.invalid-rows-<sha256>.bak` beside
  it, once per content; a copy that cannot be made fails the write, and the
  board file is left as it was. A row that reading would change (run fields
  edited into it by hand, or a plan approval that does not read) is not
  listed and is kept so too, as a row that does not validate; twins are
  counted among listed rows only. The same copy is made before any write
  over bytes that are not the text the file was read as (an `unknownBelow`
  that is not a row id, a repaired `nextId`, a `version` other than 1,
  re-anchored due dates, other spacing). The
  list gives each such entry with its place among them, the sha-256 of its
  JSON and its id when it has one (`unreadableRows`), and the board shows a
  card marked invalid for each, one without a usable id included; nothing
  on it opens or moves the row. Its delete removes, at once and with no
  confirm, that one entry, named by its place and hash: every other entry
  stays, a twin by id or content included, and a valid twin left alone
  with its id is listed. A delete whose place no longer holds an entry with
  that hash is refused (`work-board-row-changed`) and writes nothing. The
  file as it was is copied aside first, as above. The board has no undo. A
  row that names a project is deleted only while that project is
  authorized, as a listed row is.
  A run whose row does not validate is never read as its row gone and keeps
  its record. The invalid card can be deleted through its own intent when
  it holds the last string of the one open run bound to its id; an open
  row-delete intent is reused. Release still waits for the evidence and
  classification in [Work board run endings](./work-board-run-ending.md#failure-lifecycle).
  A board file that shows nothing proves nothing: the engine then settles,
  prunes and sweeps nothing and refuses template starts until a later start,
  decision, reader or boot reads it.
  A run end the run file does not confirm blocks the same way: starts and
  decisions are refused and nothing is pruned or swept until a later start,
  decision, reader or boot writes that end. Once a stop's end is written
  that way, the board is told with `run-end-confirmed`, which clears only
  that stop's note that its end is not saved. A start whose row write may
  not have landed ends `error` once a readable board shows no row naming it.
  Invariant: the write guard. The board store owns `board.json` and the
  check below; the run store owns `workflow-runs.json`, the row-id floor
  and the delete intents; the engine owns run state and writes either file
  only through them. How a run ends (one classifier, one settle point, the
  delete failure lifecycle and recovery) is designed in
  [Work board run endings](./work-board-run-ending.md). Three properties rest on it: (I1) no row id is issued
  twice (the floor); (I2) a run's row is gone only with the proof on disk
  above, save for a user's delete of a listed row and the judged drop of
  `unknownBelow`, so the id of a stored run that is not over never leaves
  the board file without the delete intent of the row that named it; and
  (I3) no bytes are lost unseen. Every write of either file holds all of
  these:
  (a) Evidence. Where a run's row stands, and what a write must keep, is
  read off the board file's raw text as JSON tokens: only string values
  count, never a key (a string followed by `:`) or text outside strings.
  Each value is decoded, and a decoded value that still holds a quote or a
  backslash, like text outside strings that holds a backslash, is read so
  again. A run id (any nonempty string of up to 256 characters, dots,
  colons, spaces, quotes, backslashes, Hangul and surrogate pairs included)
  is held when one value equals it whole, so one under a key given twice,
  in a row kept as a string or spelled with escapes is found; words around
  an id do not hold it, and no pattern of id characters is assumed. Text
  still decoding past 16 levels holds every id.
  (b) Release. A board write must keep, by (a), the id of every run file
  entry that is not a settled run: a run that is not over, or an entry
  that does not read as a run and could be one. Release comes only from a
  delete intent: the user's delete of the listed row that named the run,
  read off the row deleted, with the intent for that row and that run
  stored in the run file before the write (above), lets that write take
  that one run's id out, and never over text still decoding past 16
  levels, where nothing is released. Nothing a write removes grants
  release on its own: the delete of an entry that does not validate, the
  run history entries a start's cap drops and an edit of a row's fields
  (`update`) are
  refused (`work-board-run-id-held`) and write nothing when they would take
  out the last string holding such an id. A settled run is not kept: the
  cap and the prune drop it.
  (c) While the run file cannot be read (it awaits review, is past its read
  limit, does not parse or holds a key twice), the board is written only
  over bytes that are the text it was read as, and no write that removes
  an entry or the user's text is made: a delete, the delete of an entry
  that does not validate, a start whose cap drops run history entries and
  every edit of a row's title, detail, priority or due date (`update`;
  a move is not one) are refused with
  `work-board-runs-unreadable`, since none of them can tell which runs the
  text it removes held. Any string value could be a run's id then, so the
  engine's own writes (run status, session, plan, result) go through over
  those bytes only when they take no string value out of them (over text
  past 16 levels, only text past them too); one that would is refused with
  the same code, whose notice names `workflow-runs.json`. The next write
  after the file reads again is judged as usual, with no restart; a plain
  run's end refused so is closed by the first permitted event that reads
  the file again, which runs the same reconcile as boot.
  (d) Every rewrite goes through one function, `rewriteKeepingBytes`: bytes
  on disk that are not the text the file was read as are copied first to
  `<file>.<tag>-<sha256>.bak`, once per content (`invalid-rows` for the
  board, `invalid-runs` for the run file). A copy stands for those bytes
  only while it is a file of its own: `lstat` shows a regular file, not a
  link, with one name (`nlink` 1) and not the file itself, the handle
  opened on it is that same file, and the bytes read through it are as
  many as those it stands for and hash to its name; a copy just made is
  checked so too. One
  already there that does not pass, or cannot be read, refuses the write
  (`work-board-backup-conflict`); one that cannot be made, or once made
  does not pass, refuses it with `work-board-backup-failed`. Either way the
  log names the copy and the cause, the panel shows only the code, and the
  file stays as it was. The copy is checked just before the file is
  replaced: whoever can swap it in between can as well swap the file
  itself, which no check here could stop. A board write that fails after
  it replaced the file (a directory sync) still shows: while the file on
  disk is the text it wrote, the store shows that board and its listeners
  hear of it, and the failure is still reported. A file that holds a
  key twice in one object is never written over, since writing back what
  a read kept would lose the other value: a board write over one is
  refused (`work-board-duplicate-key`) and the board lists its rows as
  they read with that notice; the run file is not read at all, as above.
  Both stay byte for byte as they are until fixed by hand. Its callers are
  the board store's one commit (create, update, transition, run status,
  session and result, plan approval and decision, run start, boot
  reconcile, clearing a missing run, a delete, the delete of an entry that
  does not validate and the drop of `unknownBelow`, so also the write that
  repairs `nextId` or writes back a `version` other than 1), the boot copy
  of a legacy board, which writes over no bytes at all, and the run store's
  one commit (row ids and the floor, the legacy copy marks, delete intents,
  run writes, the prune and the discard of an entry that does not read).
  (e) A row is changed by no write it was not meant for, save as JSON reads
  its bytes (a number past the safe-integer limit, spacing) and by
  re-anchored due dates, both kept in the copy first: one that reading
  would change otherwise is kept as an entry that does not validate, as
  above, and the run file keeps what it does not own.
  (f) Every refusal of a guard has a stable code (`work-board-run-id-held`,
  `work-board-runs-unreadable`, `work-board-duplicate-key`,
  `workflow-runs-duplicate-key`, `work-board-backup-conflict`,
  `work-board-backup-failed`, `work-board-legacy-copy-unfinished`,
  `work-board-unread`, `work-board-write-failed`,
  `work-board-run-owner-unknown`) that reaches the panel through IPC as
  that code, with en and ko text under `reasonCodes.`; a create's refusal
  is never shown raw. A table test runs every board mutation channel over
  a copy that cannot be made and finds that code, no raw cause, and both
  files as they were.
  (g) One property test runs random sequences of board and run store
  writes (create, edits, moves, template and plain run starts, run
  results and session ids holding run ids, plan approval and decision, a
  delete, one whose board write fails before or after it replaces the
  file, the delete of an entry that does not validate, the discard of a
  run record, run settles, the engine's end of each run due from its
  intent, the prune, boot reconcile, clearing a missing run), hand edits (a
  run id written into another row, spelled as is or escaped, quotes,
  backslashes and surrogate pairs included, a key given twice, entries
  that do not validate, text past 16 levels of escapes, a delete intent a
  crash left) and reopenings on one home that evolves through them, with
  runs that are not over and capped run histories. It reads the files with
  its own model rather than the guard's rule (an id is held as a JSON
  string value, read into string values that are JSON themselves) and
  checks after each step that the id of a stored run that is not over
  leaves the board file only by the user's delete of its row, with its
  intent on disk before that board write; that a delete that did not land
  takes its intent back and one that landed and failed keeps it; that the
  runs due to end never include one whose id the file holds, and are the
  model's own wherever the store reads the same string values; that a run
  ended as due takes its intent with it; that no write takes a string
  value out while the run file cannot be read, and the next one lands once
  it reads; and that no bytes are lost unseen. Targeted tests cover a row
  put under a first `items` key that a second one shadows (refused as a
  key given twice), a valid row
  whose numbers JSON reads as other values (the file is copied aside
  first), a row moved under another top-level key as an escaped string,
  and a run id held under each of seven fields of a renumbered or renamed
  row; one table test runs each run file write over a file with keys and
  entries the store does not own.
  Marketplace MCP package files under `mcp/<name>/server/` are
  checked before every stdio launch against the tree digest of the verified
  archive held by their install record; a mismatch, a link, or any other entry
  in `mcp/<name>/` besides `server` and the host's `sandbox` refuses the launch.
  `runtime/` has no entry: it is a protected boundary, and the boundary itself
  is the protection by design. A loader
  parses exactly the one no-follow buffer it hashed. A reader that only derives
  from the bytes (the policy-version currency check, saved-approval lookups) may
  be handed the buffer and digest of its last read, but every read compares
  bytes: the link walk, the no-follow open and read, owner and trust verdict
  run each time, and only bytes equal to the last read reuse its buffer and
  digest. No file metadata stands in for the comparison, since an in-place edit
  can restore size, modification and change time where the change time is
  settable (NTFS, and SMB, FUSE or WSL routes onto it) or is the modification
  time (FAT, exFAT). An absent, unreadable or
  mismatching manifest or entry means untrusted, and untrusted reads as absent
  apart from the closed restriction overlay above (marketplace revocations also
  still apply). A link anywhere below the home, a POSIX file owned by another
  account, or Windows owner or allow-ACE evidence of another principal (`SY` and
  `BA` excepted) on the item or on a folder between the home and it withdraws
  trust; evidence never grants it, and it is read again whenever the review is
  served. The boot evaluates
  the manifest once right after the commit, collapses each `pendingWrite` that
  matches the file into `current` and drops the rest. While any input is
  pending, shells and extension workers are confined for that boot (the
  `home-trust-pending` sandbox signal) and Settings shows the review: each row
  gives its reason, a masked summary (MCP program names and URL hosts, receipt
  `pluginId@version`, permission mode and allow patterns; never arguments,
  environment, headers or URL credentials), and Approve or Remove. Approve
  records the hash the card rendered; Remove deletes the item without following
  links after a confirmation, through handles that never follow a link (the
  boundary's own `Delete` on Windows, O_NOFOLLOW-pinned directories on POSIX).
  An item directory that is itself a link is a remove-only row. "Approve all"
  is offered only for a `bootstrapped:false` manifest with clean evidence and
  without `oneByOne: true`, which the commit writes when a moved `config/` sits
  among the root's siblings and the boot writes when the manifest bytes do not
  parse. A committed `config/` with no manifest (a home from an earlier Ave)
  gets `bootstrapped:false` without it. The card says extensions run isolated only when a
  confinement backend runs them. Approved items load after a restart. A
  marketplace ledger or skill-approval view opened while pending sweeps and
  grants nothing and re-reads the file before its next use; a pruned snapshot
  forgets its entry. Writes go
  through one guard on the atomic-file helpers: only the host-instance lock
  owner writes a covered input (others get `AveHomeConfigurationNotOwnerError`),
  a pending item is never rewritten from its absent view
  (`AveHomeConfigurationRefusedWriteError`, reason `pending`), and each write
  records its `pendingWrite` before and its `current` after, or clears the
  intent on failure; overlapping writes to one key settle on whichever of
  their bytes landed last. Writes inside a tree item are not recorded and leave the
  item pending. Per-entry no-follow cleanup
  preserves links and reports failures for retry. Interactive boot trust failures show a
  localized native error with the cause, path and recovery instructions before exit.
  Feature storage asserts that boundaries already
  exist and never creates them on Windows.
  Boot reads each boundary's own descriptor on a pinned no-reparse handle.
  The owner must be the user, or `S-1-5-32-544` under an elevated token;
  its protected DACL must hold exactly one explicit user FullControl ACE
  with object and container inheritance. A conforming boundary is never
  rewritten, and its children are never inspected. Traverse bypass does
  not grant access through a child's own protected DACL, so a foreign
  read grant on the root cannot open a boundary.
  The root retains its protected user FullControl rule. The host's root
  repair and the trust-dependent write checks are described under
  [Ave home boundary and protected name mechanics](#ave-home-boundary-and-protected-name-mechanics).
  A nonconforming boundary is renamed to `<name>.unprotected-recovery`,
  replaced with a freshly protected directory, and copied without carrying
  its ACLs or read-only attributes. Links and junctions are skipped and logged.
  Copy destinations are created exclusively. A fresh repair directory receives
  a flushed marker before any copied content. On retry, the marker is checked
  through the pinned handle; the partial live directory is renamed aside and
  copying restarts in a fresh protected directory. Unmarked partial directories
  are retained with a diagnostic. The pending aside remains authoritative.
  Once copying and verification finish, the aside is renamed to
  `<name>.unprotected-complete` before deletion. A completed aside beside a
  protected live directory needs deletion only; an aside without a live
  directory is renamed back and repaired again. The deleter opens entries
  relative to pinned handles and removes reparse entries themselves, including
  read-only entries when extended deletion is supported. Cleanup never changes
  attributes; an undeletable aside is retained with its path in a warning while
  the protected live directory remains usable. Other failed repair steps refuse
  confinement and name the boundary and step.
  Each successful repair emits one localized system notification recommending
  sign-out and sign-in because credentials may have been readable. Headless
  hosts log the notice without desktop delivery. A flushed pending-notice marker
  precedes aside deletion and survives restart until the notification service
  accepts desktop delivery; failed or headless delivery keeps the marker.

Any other owner is refused. A change to any of these rules changes the security
contract for all of them.

## Documentation Language Policy

English is the canonical default for app docs, generated examples, comments,
logs, and user-facing fallback copy. Runtime Korean support remains in locale
catalogs, intent parsing, and keyword matching where the app must understand
Korean user input.

## Verification Expectations

Architecture changes should normally be verified with:

- targeted tests for the changed contract;
- `bun run typecheck`;
- `bun run check:i18n-catalog` when UI copy or catalogs change;
- `bun run test` for broad cross-cutting changes;
- `git diff --check origin/main...HEAD` for PR-range whitespace checks.
