# Multi-surface conversation runtime

Status: Implemented foundation — canonical protocol, local adapters, headless one-shot CLI, default-OFF Tailnet observer/controller, P2 owner pairing/share / same-origin Web, P3 paired turn control/bounded image staging, restricted external-platform inbound core, and an opt-in Telegram v1 private-DM adapter
Last updated: 2026-09-06

This document defines how one active main conversation is shared across many
display and command surfaces without creating a second model turn or bypassing
the host permission model.

## Implemented platform core

The canonical event source is now the typed PlatformConversationTimeline, not
the Electron IPC frame shape. Its closed event union separates portable fields
from owner-only detail. Existing Electron IPC and loopback /v1/events remain
compatibility projections; neither is an authoritative second stream.

~~~text
Desktop IPC ─┐                         ┌─ Electron legacy projection
Loopback API ├─ ConversationCommandPort ┼─ PlatformConversationTimeline
future CLI   ┘          |               └─ Local API legacy SSE projection
                         v
                  ConversationLoop
                         |
                         └─ SharedConversationProjectionStore
                              └─ Tailnet observer / future Web, CLI, SNS adapters
~~~

message.send is the first common command. The host, not an HTTP body, mints
its actor/provenance: Loopback input is always surface-user; it cannot claim
user-keyboard, user activation, a persona prompt, or a privileged tool trust
origin. All surfaces still share one turn/mutation lease and the existing local
ApprovalGate.

The runtime owns the bounded shared projection for the entire app lifetime.
That projection is an explicit whitelist: assistant text and generic turn/tool
state are shareable; reasoning, tool arguments/results, execution plans, UI
resources, paths, attachments, memory source text, internal ids, and errors
are never retained there. Its public cursor is dense and projection-local, so
private source events do not leave observable cursor gaps.

## Implemented Tailnet observer/controller and P2 owner sharing

TailnetSurfaceServer is a separate, literal-127.0.0.1 listener. It has no
bearer secret, no /v1 dispatcher, no A2A routes, and no owner-stream adapter.
It is default OFF and starts only when the main-process launch environment contains:

~~~text
AVE_TAILNET_OBSERVER=1
AVE_TAILNET_OBSERVER_AUTHORIZATION=tailnet-identity
# ...or the advanced boundary:
# AVE_TAILNET_OBSERVER_AUTHORIZATION=app-capability:<owned-domain>/cap/ave-conversation
# AVE_TAILNET_OBSERVER_PORT=<listener-port>  # optional; fixed nonzero port
AVE_TAILNET_CONTROLLER=1          # optional; default OFF; requires paired sharing
AVE_TAILNET_PAIRED_SHARING=1      # required for owner pairing/share and Web
AVE_TAILNET_WEB=1                 # optional same-origin browser adapter
AVE_TAILNET_WEB_ORIGIN=https://<machine>.<tailnet>.ts.net
~~~

`AVE_TAILNET_CONTROLLER=1` requires `AVE_TAILNET_PAIRED_SHARING=1`; a controller configuration without paired sharing fails startup with `tailnet-controller-requires-paired-sharing`.

The renderer cannot set these values. The authorization boundary is an explicit
choice with no implicit default: `tailnet-identity` requires the authenticated peer login supplied by Serve to match the local node owner before observe-versus-control share permissions apply, while `app-capability` additionally requires a capability key
matching an owned Tailscale grant and Serve's accepted app-capability key. The
app never changes Tailscale ACLs or configures Serve automatically. The
app-capability boundary requires Tailscale **1.92 or later**, which supports
Serve's forwarded app-capability
headers. P1 roles and capability keys are intentionally ASCII-only; an
unknown/encoded value fails closed rather than being interpreted permissively.

The observer always exposes only:

~~~text
GET /tailnet/v1/status
GET /tailnet/v1/conversation/snapshot
GET /tailnet/v1/conversation/events?scope=<public-uuid>
~~~

Every request requires both Tailscale-User-Login and the exact
Tailscale-App-Capabilities entry containing { "role": "observer" }.
Tagged-device traffic without a human login is rejected. Snapshots and SSE
envelopes deliberately omit persisted conversation, turn, and event ids.
SSE supports Last-Event-ID, requires the public scope when resuming, returns
409 snapshot-required on a gap/scope mismatch, emits resync-required when
the local main conversation changes, and ends after five minutes with
reauthorize-required so a reconnect re-evaluates policy headers.

When `AVE_TAILNET_CONTROLLER=1`, exactly one additional native-client route
is registered:

~~~text
POST /tailnet/v1/commands
{ "id": "client-command-id", "type": "conversation.send", "input": "...", "scope": "<public-uuid>" }
~~~

`id` is a client-generated, 8–128-character ASCII identifier
(`[A-Za-z0-9][A-Za-z0-9._:-]*`). Generate a fresh UUID-like id for each new
logical command and reuse that exact id only when retrying the exact same
command; reusing it with a different input or scope returns `409`.

It requires the same human header plus `{ "role": "controller" }` under the
same configured capability. A controller policy should explicitly grant both
observer and controller roles when that actor needs status/SSE as well. The
server derives a stable opaque actor digest from the Serve login header; it
never accepts an actor, origin, session id, attachment provenance or raw bytes,
persona, user gesture, or approval decision from the body. A command is
accepted as `202` only after reserving the one shared turn lease. A durable,
bounded receipt store
keeps only SHA-256 digests of the actor/id, intent, and private conversation
identity (never the login, command text, or conversation content). A terminal
receipt is retained for 24 hours after settlement by default (4,096 receipts).
An unresolved reservation is never automatically expired: a crash-left,
long-running, or local-approval-waiting command returns `409` outcome-unknown
rather than risk starting a second model turn. An unreadable or
capacity-exhausted store returns `503`. Its result appears through the safe
timeline.

An authenticated controller must match the local node owner's current account and hold a live session-bound pairing/share. Only then does it enter the same tool rules, remembered grants, mode and reviewer as the local user. Missing, mismatched, tagged or unavailable local identity denies admission. Unverifiable local identity suspends stored bindings without persisting a revocation; only a confirmed local-owner change persistently revokes non-matching pairings. A foreign requester mismatch never revokes the owner's own pairing. Identity probes are asynchronous, rate-limited before execution and shared within one request; streaming deltas do not launch them. The [owner decision tree](permission-decision-tree.md) owns this sequence and the independent lifecycle of delegated work.

The host retains the distinct `tailnet-surface` transcript origin and carries controller authority separately. Local and remote intake reject the same mismatched staged envelopes. Ordinary controller input gains user-equivalent intent only after owner identity and session binding pass; attachments, explicit pasted content and genuine other-principal guidance retain their taint. Hooks use the ordinary policy, and controller revocation remains effective at approval and execution boundaries.

Native `/tailnet/v1/*` and the pairing claim remain CLI/adapter contracts. They
reject an `Origin` header or browser Fetch Metadata context (`Sec-Fetch-Site`,
`Sec-Fetch-Dest`, or `Sec-Fetch-User`) before authorization or rate limiting, so
a browser cannot bypass the separate Web session boundary or exhaust its budget.
The bounded P1 JSON schema remains deliberately narrow. It never accepts
body-embedded attachment bytes, conversation/session mutation, settings,
plugins, memory, policy, or approval commands. P3 adds narrowly scoped paired
control rather than widening the P1 controller into a general remote API.

### P2 local owner pairing and scoped sharing

When `AVE_TAILNET_PAIRED_SHARING=1`, the Desktop Settings **Open this computer on a phone**
page is the local-owner control plane. The owner can issue a one-time invitation,
activate a claimed pairing, share only the current main conversation with control,
and revoke either share or pairing. The guide offers no watch-only share; one saved earlier keeps
watching until the owner shares the conversation again. The owner's press starts and ends pairing
in the running app, without a restart. The owner chooses how long
a share lasts, also until they turn it off; nothing ends it after a fixed time. A claimed invitation is
pending only: it grants no observer or controller access until the owner
activates it and creates a scoped share. Claiming, activation and share creation require the peer actor to match the current locally verified owner; identity lookup failure refuses the operation.

The durable pairing store retains only a code digest, opaque HMAC actor id,
private conversation digest, opaque IDs, expiration, and revoke epochs. It never
retains a raw Tailnet login, invitation code, or persisted conversation ID. The
HMAC secret itself uses main-process OS encrypted storage. The native pairing
redemption route is deliberately separate:

~~~text
POST /tailnet/v2/pairing/claim
{ "code": "ave-pair-v1.<one-time-code>" }
~~~

It needs the distinct `{ "role": "pairing" }` capability under the
app-capability boundary and rejects browser Origin or Fetch Metadata context
before a capability bucket is consumed; claiming it does not expose a
conversation. A browser redeems through the Web boundary instead, below.

### Same-origin Tailnet Web

Set `AVE_TAILNET_WEB=1` only together with paired sharing and one canonical
HTTPS `*.ts.net` origin (no credentials, port, path, query, or fragment).
The listener never derives that origin from `Host` or forwarding headers. It
serves no CORS response and provides only:

~~~text
GET  /
GET  /tailnet/v2/web
GET  /tailnet/v2/web/snapshot
GET  /tailnet/v2/web/events?scope=<public-uuid>
POST /tailnet/v2/web/commands
POST /tailnet/v2/web/work-decisions
POST /tailnet/v2/web/logout
POST /tailnet/v2/web/pairing/claim
POST /tailnet/v3/web/attachments
~~~

The tailnet root is the same document: the `*.ts.net` name is the whole address
a person is handed, so it must not answer with a 404 they cannot interpret.

Work reviews and approval cards appear in the snapshot for a current paired
share with control while this computer accepts remote commands. With `tailnet-identity`, which the guided setup writes, that
share is enough; with `app-capability` the grant must also carry the
`work-decision` role. The review carries the desktop projection
and the binding for the decision POST. The client sends the snapshot scope and
a submission UUID with that binding. The host rechecks the binding and the
controller's authority before committing. Template confirmation, Create and run,
and schedule attachment are dismissed on the client. Plan, stage, join and
requested-output reviews support server-recorded rejection. A phone page must
review the current output hash before approving an output-bearing gate. The
host acknowledges the committed gate and its output reservations before any
execution card receives an answer. A push review shows the bound remote, URL,
ref and commit. The approved push still checks its binding and the run and
controller authority at launch.

Plugin and server outputs use the ordinary one-time execution approval on the
eligible desktop and every current paired owner controller that has opened
Work reviews. This applies regardless of which surface approved the gate. The
card shows the resolved owner, known destination facts and the full prepared
arguments. On the phone an encoded file reads as its size, type and name; the
full arguments open below it. If any required value cannot be displayed losslessly, both surfaces
refuse the output. An execution card cannot answer native-only secondary asks.
An app-control card (a listed risky change requested from outside the app,
such as a delete) is also answerable from any current paired
owner controller page whatever its conversation scope (owner decision
2026-12-10 (app-control remote scope)). It is offered only while the desktop
card is shown, with Allow once and Deny only, and the host re-checks the target
before the change.
The approval cards of the conversation a page shows, its helpers' included,
are listed there too and answered as in the window (owner decision 2027-01-02).
There is one gate and one pending card: the page gets a second drawing of it,
and its answer passes the same saving and the same checks. The choices reach at
most to the end of the conversation. A start or a command without isolation is
answered there as in the window and says so; trust in a Windows program's
definition is offered where the window offers it. What changes the mode or the rules, installs an
extension or pairs a device is allowed at the computer only, also when a file
tool, or a command that Ave can read, would do it by writing Ave's own folder,
`.mcp.json` or `.agents`. So is a write whose target the command leaves open (a
variable, the home sign, a brace, a substitution), except a plain file pattern in
a folder written out. Every word of a git command counts as such a target,
except in everyday work (add, commit, push, fetch) and in reads, which name no
file that git writes.
The page can refuse it, so that the agent goes on another way. The same holds for what an MCP server asks for during a turn. A page that may only
send messages is given no cards. On a host without a window the person who sent
the turn is there while their page may answer: the turn asks at each call, and
an open card closes as refused when that authority ends.
The assistant's questions follow the same rule: one pending question, drawn in
the window and on the page, and passed over once neither could answer it.
The phone listing needs a readable work board: when the board cannot be read,
the snapshot fails as before and the desktop card is the required answer place.

The host verifies private Serve, pairing and controller authority before
offering cards. An answer handle belongs to the exact pending request and the
page's cookie and CSRF binding. The first valid answer consumes the request.
Other surfaces close their copy and show the answering surface, which is also
audited. A new request or a fresh page cannot reuse another page's handle.
The winning surface, the originating authority for a remote gate, and the run
must still be current when the exact invocation reaches the handler.

The phone can explicitly retry an output when its recorded outcome proves the
handler was never entered. Each retry reserves the original arguments and uses
a new execution card. If an external effect could have succeeded before a tool
returned an error, the host refuses the retry until it can establish the outcome.
A failed push still needs a new request and gate approval. The host does not
replay pending execution after restart.

The document requires an authorized observer identity plus an active P2 observe
share. Without that share it serves the invitation-code page rather than raw
JSON, backed by a share-less cookie and CSRF pair that can only be presented to
`POST /tailnet/v2/web/pairing/claim` — a second path to pairing behind the full
same-origin Web boundary, not a relaxation of the native route's browser
refusal. It accepts only a top-level browser document navigation with Fetch
Metadata (`Sec-Fetch-Site` `none` or `same-origin`, `Sec-Fetch-Mode: navigate`,
and `Sec-Fetch-Dest: document`), so cross-site and iframe loads cannot consume
session slots. It issues a bounded, in-memory `__Host-` cookie
(`Secure; HttpOnly; SameSite=Strict`) plus one page-local CSRF token. Raw cookie
and CSRF values are never persisted; only domain-separated digests and the
opaque P2 binding are kept in memory. One browser cookie can back several tabs:
each document receives a separate valid page CSRF so opening or refreshing a tab
does not invalidate the others. The document is `no-store`, nonce-CSP,
anti-frame, same-origin-only HTML; it renders shared text with `textContent`.

Every Web API request requires exact same-origin Fetch Metadata plus Origin (or
same-origin Referer), the CSRF token, a fresh Tailscale role, the current main
conversation, and a fresh P2 authorization whose opaque actor and exact
pairing/share binding match the session. `commands` additionally requires both
a controller role and a P2 control share, then rechecks all of those values
after parsing the body and immediately before the existing idempotent command
broker. Pairing/share changes invoke an exact binding guard on each stream, so
unrelated pairing or invitation mutations do not terminate other browser tabs.
A stale binding emits `reauthorize-required`; its next request is rejected and
revokes that session. Explicit logout or session invalidation immediately sends
`reauthorize-required` to the corresponding Web SSE. Session expiry also bounds
the stream. A healthy Web stream reaching its normal transport lifetime emits
`reconnect-required`, which causes a fresh snapshot and authorization check;
the page serializes event-driven snapshot refreshes to at most one per second.
Browser control therefore reuses the same `tailnet-surface` provenance, receipt
store, turn lease, and owner-identity permission policy as native control.

### P3 paired turn control and bounded image staging

P3 is available only to an active P2 **control** share. It does not add a
second controller identity or allow the client to name a local conversation.
For a paired `conversation.send`, the host may return an opaque public turn
handle. The handle is deterministic for the exact durable command receipt, so
an idempotent retry receives the same value, but it contains no actor,
conversation, pairing, share, or receipt identifier. It is never included in
the observer snapshot, shared event projection, or a legacy IPC/SSE frame.

The existing native and Web command routes accept the narrow paired command:

~~~text
{ "id": "client-command-id", "type": "turn.cancel-own", "turnId": "<opaque-public-turn-handle>", "scope": "<public-uuid>" }
~~~

`turn.cancel-own` is not a global abort. The host binds the handle to the exact
opaque actor plus pairing id/epoch, share id/epoch, scope, and current active
turn registration before it exposes the handle. A handle from another actor,
another share, a revoked/reissued binding, a completed turn, or a prior
process returns the same non-oracle `turn-not-found` outcome. It never reveals
whether that turn existed, and it cannot cancel another surface turn. The
active registration is intentionally process-local: durable receipts make send
retries safe, but do not resurrect a cancellable model turn after restart.

P3 image input uses a separate raw-binary staging route, never JSON or a data
URL in `conversation.send`:

~~~text
POST /tailnet/v3/attachments
POST /tailnet/v3/web/attachments
~~~

The native route retains the native-client anti-browser checks and requires the
same paired control authorization. The Web counterpart additionally retains its
same-origin session, Fetch Metadata, Origin, and CSRF checks. Both require the
current public scope in a request header, accept only host-approved image MIME
types and validated image bytes, and return an opaque attachment id. The later
`conversation.send` supplies only those ids. Generic file upload, arbitrary
MIME types, remote filesystem paths, and URL fetches are not part of this
contract.

Staged image bytes live only in a bounded in-memory store, keyed to the exact
paired binding, with a short expiry, per-binding quota, process-wide quota, and
one-time reservation/consume semantics. A failed submission releases its
reservation; a revoked or stale binding makes staging unusable. Raw image bytes
and their data URLs are never written to the command receipt, safe projection,
timeline, or bridge delivery record. Once an accepted turn consumes an image,
the ordinary local conversation history may retain it under the same local
history policy as a desktop image input; staging itself is not a persistence
mechanism.

The P2 store can retain more than one durable pairing/share grant, but the host
still owns one `ConversationLoop` and one global active-turn lease. Multiple
grants therefore do **not** create parallel remote sessions, independent model
loops, or a remote session-selection API. A message from a paired page that
arrives while a turn runs waits in the conversation's list with the messages
typed at the computer. It starts a turn of its own, with the authority of the
share that sent it, and is refused if that share has ended by then. Where no
window holds such a list, and for a message with an image, the command is
refused. This is an explicit current-runtime limit rather than a claim that
durable shares are independent actors.

Native observer/controller/pairing, Web document loads, and Web commands share
a bounded in-memory mutation budget (120 requests per 60 seconds by default),
keyed only by an opaque login digest and capped to 128 tracked identities. Web
snapshot and event reads use a separate 1,280-per-minute budget: it covers the
16 bounded SSE surfaces refreshing snapshots once per second plus setup and
reconnect margin, while retaining a hard per-login ceiling. Neither bucket logs
or retains the Tailscale login itself.

A Tailnet deployment owner may configure a matching, non-Funnel Serve target,
for example:

~~~text
tailscale serve --accept-app-caps=<owned-domain>/cap/ave-conversation http://127.0.0.1:<listener-port>
~~~

When the observer is enabled, the listener uses `AVE_TAILNET_OBSERVER_PORT`
when set, then the saved port, then 46173. Boot reads the observer
configuration and binds the resolved port. Settings and guided setup save
an explicit port. With no saved port, the draft is 46173 if the saved file
has `enabled: true` or `AVE_TAILNET_OBSERVER=1` is set. Otherwise, the draft
is 28173. A portless file with `enabled: true` still drafts 46173 when
`AVE_TAILNET_OBSERVER=0` keeps the listener off.

For a supervised deployment, pin `AVE_TAILNET_OBSERVER_PORT` to the same port
as the supervisor's route. On Windows, if 46173 is excluded, set
`AVE_TAILNET_OBSERVER_PORT` to an available port and point Serve at that port.

This command is intentionally not executed by Ave. Do not leave a persistent
Serve target pointing at the fixed port after the app exits: another local
process could later bind that port and receive forwarded identity/capability
headers. Couple Serve enable/disable to an external supervisor or use a
dedicated OS service account. The listener also bounds sockets and requests,
rejects GET bodies, drops slow SSE clients, and forces bounded renewal: native
clients reauthorize while the Web adapter receives an explicit reconnect event.

Processes launched by the user under the desktop account are trusted to reach
loopback. The sharing headers are trusted on that local hop. See the
[agent network boundary](#tailnet-only-remote-sharing-model-and-controller-follow-up).

### Pairing two of the owner's computers

Reachable only once the owner set up the Tailscale connection; without it there
is no listener. A pairing proves which computer asks. It lets that computer
be opened from there (below), and permits no handed-over work and no folder for it.

```text
POST /tailnet/v4/peers/request     { publicKey, nodeId }  no key; one at a time, five in five minutes
POST /tailnet/v4/peers/confirm     { id, nonce }
POST /tailnet/v4/peers/status      { id }
POST /tailnet/v4/peers/withdraw    { id }
POST /tailnet/v4/peers/self        Authorization: Bearer <key>
POST /tailnet/v4/peers/open        Authorization: Bearer <key>
POST /tailnet/v4/peers/leave       Authorization: Bearer <key>
```

Every request passes the listener's owner-account and native-client checks. The
two sides exchange X25519 public keys; the receiving side commits to its random
value before it sees the asking side's, then both show six digits over the keys,
the random values and both Tailscale node ids. A computer in between with keys of
its own, and one that only passes everything on, therefore give different digits.
This is the numeric comparison of Bluetooth pairing. The key is derived on both
sides and is not sent while pairing. Later requests carry it, over the HTTPS of
the node whose stable id was compared.

The receiving side keeps a digest and the account in
`tailnet-sharing/own-computers.json`; the asking side keeps the key in the host
secret store. Each request is checked after its body arrived, so an ended key is
refused on an open connection too. A pairing ends when either side cuts it off,
after 30 days without use, or when the computer changes its Tailscale account.

### Opening another of the owner's computers

A paired computer may open this one as a work environment once the person allowed
it here on a card that says so; the pairing record keeps that, and `open` asks
here when it is missing (`needs-consent`). It then answers with a
ticket: random, kept as a digest, valid once and for 60 seconds. The browser view
goes to `/environment/enter?ticket=…`, gets a session cookie (`__Host-`, HttpOnly,
SameSite=Strict) and is sent on to `/environment/`. The pairing key never enters a
page.

Every request below `/environment/` needs the owner account, the session, and the
page's own origin; a POST also needs the page token, and is checked again once its
body arrived. A GET changes nothing. A newer session
of the same computer replaces the older one. The environment itself outlives a
lost connection. It ends with the pairing and when sharing is switched off, which
also ends its session and running answers. Without something to answer the
requests, or an address of this computer, `open` says `unavailable`.

#### The screen of an opened computer

`/environment/` is Ave's own screen: the built renderer and the unchanged preload,
with a stand-in for the part of Electron the preload uses
(`src/remote-environment-page.ts`). Its calls go up as POSTs, answers and events
come down one stream. Both pass a hidden window of the opened computer
(`src/main/remote-environment-window.ts`), so handlers see an ordinary window.

- **Whom it acts for.** The window is registered with a remote user, and a message
  in its conversations needs that user's authority, bound to the conversation.
  Without it `handleChatSend` refuses. The authority ends with the pairing and asks
  Tailscale for the account again before an effect. A claimed keystroke counts for
  nothing (`captureKeyboardSurface`).
- **What it may ask.** `src/shared/remote-environment-access.ts` lists the calls and
  events; any other name is refused before it reaches the window. Settings start as
  the defaults, and only the named ones are this computer's own. The page numbers
  its calls and sends one request at a time; a call whose answer was lost goes
  again with its number and is carried out once, and so is a message sent twice
  under one `sendRequestId`.
- **What it is not.** Never the primary window or the one in use, and not in
  `getMainWindows()`.
- **Cards and questions.** The window owns those of its conversations, so they show
  on the opening computer only, and an answer is recorded as `paired-computer`. A
  person there gets the same cards, the same choices and the same silence as at the
  desk (owner decision 2026-12-24). Only what changes rules stays at the
  opened computer (`cardFor` in the gate): a card saves only the rule it offers, and
  none that lets a command run without isolation. What is allowed for the
  conversation without isolation, and for all of the person's own tabs and terminal,
  is held by the connection (`holdersFor` in the permission manager). It serves turns
  sent over it, and turns started at the desk while it lasts, and ends with it. What an
  MCP server asks for during a turn shows there too. A request that belongs to no
  conversation, such as a change of the permission mode, asks at the opened computer.
  The tile that waits for such a card says so (`waitsAtThisComputer` in `src/permissions/approval-gate.ts`);
  changes of rules, extensions and pairing are not among the calls.
- **Terminals.** The window owns the shells opened in it: the opened computer's own
  windows neither show nor reach them, and its own are not shown there. What the person
  types goes over the numbered calls, so it arrives in order and once; while the line is
  known to be down nothing is taken. Output has its own pace
  (`src/main/remote-terminal-output.ts`): at most 256 KiB is ahead of what the page
  confirmed, pieces of several shells take turns, and a shell that prints faster is held
  like at a slow terminal. Without a page a shell runs on and the last 1 MiB is kept.
  A page that loads again asks for its terminals and gets what they show.
- **Only a person uses the view.** On the opening computer it is a window of its own
  (`src/main/remote-environment-view.ts`) without a preload, with its own store, that
  only a click in the connection page opens. It is no browser tab, so the browser tools
  cannot name it: they act on guests in `browser-tab-registry.ts`, and that takes only a
  `<webview>` of a window of this app. Keep it out of there: whoever can type into
  the view runs commands on the other computer without a card.
- **One screen at a time.** Opening a conversation there that is open here moves it: the
  tile's loop, running turn, waiting messages and cards change their place
  (`moveToTile` in `src/ipc/domains/chat.ts`), and the old window's card is taken down.
  The tile that lost it, and whoever opens it from the list here, is told which computer
  has it and can bring it back, also with that computer away. The conversation of the
  primary window's first tile is the one other transports share; when another takes its
  tile it waits without one and returns with the next conversation begun there. Until
  then the first tile shows a conversation that is not the shared one, also after this
  computer brought one from there into it.
  A message that waits in the queue moves too, and is sent for whoever has the
  conversation then: moved here, it is this computer's queued message, and cutting the
  other computer off does not remove it; moved there, it is the remote user's. A
  message that was still on its way there when this computer took the conversation is
  refused and goes back into the input box there.
- **A window that loads again.** Its conversations keep their tiles and their running
  answers; the page asks for its tiles by the same ids. One that it does not show any
  more ends after 30 seconds. Waiting messages end with the page.
- **Connection lost.** The window, its turns and up to 8 MiB of the stream stay; the
  page goes on where it was, or loads again. After ten minutes without a page the
  window closes if no conversation and no running shell is left in it. Cut off, it closes at once, which
  stops its turns and terminals; a turn begun there stops also after its conversation
  moved to this computer.

- **The laptop's window.** A strip that this Ave draws names the opened computer, above
  a view that holds only the other computer's page: the page cannot cover or change the
  strip, and it stays while the page loads, breaks or has ended. No agent tool reaches
  the view: it has no preload and is no browser tab.
  Its session goes to the opened computer without a proxy and loads nothing from elsewhere.
- **What the screen leaves out.** Pages, folders, plans, memory, search and settings of
  the opened computer, and the conversation beside a terminal. Commands for them are
  not listed; a shortcut or a link that leads there says that this is possible only at
  the opened computer. A refused call reads as the same sentence.
- **The clipboard.** The page may write to the clipboard of the computer in front and
  never read it. Text is pasted by the person's own paste; pictures and files are not.
- **The opened computer says so.** The title band and the row of the connection name who
  works here and what is open: a conversation, terminals. After the view closed they name
  what is left of it, a turn that still runs and open terminals, and go when nothing is.
  Both end the connection.

### Jobs from another of the owner's computers

Being paired permits nothing. The owner permits a computer to hand over work on
the receiving computer, for chosen folders; `tailnet-sharing/work-permissions.json`
keeps who, which folders and the way it travels. The permission ends when the
owner ends it or when the pairing it travels over ends.

A permitted computer hands over text the owner wrote; it runs in one of these
folders as a background conversation of its own. The format is A2A 1.0, one agent per
folder at `/a2a/<folder id>` (its card needs the key too): `SendMessage`,
`GetTask`, `ListTasks`, `CancelTask`. Answers stay under 60 KiB; a longer result is
shortened and stays whole in the job's conversation.

`ComputerWay` (`src/main/own-computer-way.ts`) is all that jobs know about the
way between two computers: an address for the card, a request to a paired
computer, and proven requests from one. Tailscale Serve is the only way now.

A job is on disk before it starts and is found again by its `messageId`, so a
repeated request starts nothing twice. Two run at a time. After a restart waiting
jobs start; one that was running is reported as failed and never repeated.

The run carries an `own-computer` authority bound to its own session and valid
only while the permission covers its folder and the job runs; every action checks it again. The
permission tree judges it as the remote user in the default mode, whatever mode
this computer is set to. Questions go to the window used last here; without a
window, or without an answer in time, they are refused and listed in the result.
The card names the computer. A job belongs to the permission it came in under:
ending that, or the pairing, stops it, and a new permission for the same computer
does not carry it on.

A job runs on the model in Settings of the computer that runs it. The choice of model
by task leaves it alone, so its text never goes to a judge service, whether or not
somebody is there. The safety filter treats it like a scheduled run: a filter model on
this computer checks its results, a service gets none of them.

A job reaches its folder and nothing else here, also when a person is there to
ask: `PermissionManager` refuses every call whose real target lies outside, after
links and `..` are resolved. Its shell runs only in the container, which closes
the home folder, other projects, temporary folders and added disks and leaves the
system's own files and the tools on `PATH`; where there is no container, a job has
no shell. A job never reads more than an ordinary conversation's shell in the same
folder: on Windows that one cannot start programs installed inside the home
folder, so neither can a job. Elsewhere the `PATH` folders inside the home folder
stay readable, with the `lib/node_modules` beside one; a program there that links
to any other place in the home folder does not start. The container closes the
content of files: a program that lists open files or running processes still names some elsewhere. What Ave itself reads for
the job keeps to the folder too: the project instructions and their `@` imports
come from the folder alone, also when a repository lies around it. Tools that read by rules of their own are not offered: extensions, MCP
servers, skills, stored memory, conversations, the browser, terminals, settings,
schedules and further agents.

A job's turn keeps a code checkpoint of its own, like a chat turn, and only the
permitted folder counts as its project. Writes there that can be put back
therefore follow the tree's ordinary row, and the person can undo them on this
computer. Once the job has read a file, the tree's other-principal floor asks
about every later write as it does in a chat turn, so without a person there it
is refused.

### Work handed over from a conversation

The sending computer asks each paired one at `/a2a/` which folders it may work in
(`GET`), and gives the permission up there (`POST {"leave": true}`); one that is
off is told at the next contact. While a computer takes work, the message box
offers it beside this one. Only the text the owner wrote goes there, never a file,
the conversation or memory, and nothing is stored in the conversation.
`tailnet-sharing/given-work.json` keeps each job before it is sent, with the id
that makes a repeated request harmless, so it is found again after a restart. The
conversation shows it as a card with its step, its result and a way to stop it.
The result is text of the other computer: it reaches a model here only when the
person puts it into the message box, where it is marked as pasted text.

Settings › Connections has one list for everything this computer is connected to,
in both directions, with the work it does for others, and three tabs that only
add and set up: remote, A2A and other connections.

## Telegram private-DM adapter

Telegram is independently default OFF. The owner connects it from the desktop
(`Settings → Connections → Other`): the bot token is stored in the
encrypted secret store, updates arrive over an outbound long poll
(`getUpdates`) owned by this process, and pairing is a one-time code the owner
DMs to their own bot. The adapter opens no listener and no public endpoint,
never registers a Telegram webhook, and has no Marketplace/Oracle deployment
dependency. (The earlier environment-configured webhook deployment mode — env
credentials, loopback listener, owner-operated HTTPS terminator — was removed;
polling is the only ingress.)

The provider edge accepts only a private text `message` from a non-bot sender
whose chat and sender identifiers match exactly. It rejects groups, media,
callbacks, replies/forwards, web-app payloads, edits, slash commands, and
every remote session/approval/cancel claim. Authenticity comes from TLS to the
Bot API plus the bot token on the host's own outbound poll — the bytes are
host-fetched, never attacker-presented — and an isolated seven-day durable
receipt store keyed by opaque host digests supplies the replay fence.

Pairing's source of truth is the redeemed pairing code: it binds one Telegram
account digest, and the owner's share binds that digest to one conversation.
A revoke, re-share, pause, disconnect, or re-pair replaces the binding; a
message that arrives while the shared conversation is not on screen is refused
with a control notice, never run in the background. A bot cannot initiate a
chat, so the paired owner must send a normal text message before the host
attaches that route to the bounded safe projection. Outbound delivery uses
plain Bot API `sendMessage` only and consumes no raw timeline content. It
compacts only safe queued projection messages, paces each DM to one launch per
second, and also paces the bot globally to one launch per 34 ms (about 29 per
second, below Telegram's approximate free 30-per-second guidance). Revocation
fences queued and not-yet-launched deliveries, but cannot recall a request
already handed to the Telegram Bot API. The bridge guard fences entry to
`ConversationLoop.runTurn`, but cannot cancel or recall a provider/model turn
already executing inside it. The host retains `platform-bridge` provenance and
local one-shot approval for every tool invocation.

See [Telegram bridge](../guides/telegram-bridge.md) for the owner connection
and pairing steps.

## Deliberately deferred

P3 does not enable arbitrary remote files, cross-restart turn cancellation,
remote conversation/session selection, or independent concurrent
`ConversationLoop` instances. Telegram group/media/callback support, dynamic
owner pairing controls, route sharing across session changes, a durable outbound
outbox, and every other provider (including Discord) remain deferred. A concrete
provider adapter must supply the provider's applicable raw-body
signature/secret/replay verification and explicit account/channel pairing before
it can invoke the core; it must never reuse `user-keyboard`, `/v1`, A2A, or a
human Tailnet controller authority.
## Local compatibility adapters

The Electron main-process composition creates one `ConversationSurfaceRuntime`
with a typed platform timeline, then injects compatibility adapters into
Electron IPC and the optional loopback Local API.

```text
                          ConversationSurfaceRuntime
                     +--------------------------------+
commands ----------> | one turn / mutation lease       | --> ConversationLoop
                     | process-wide stream correlation |
events <------------ | ordered typed platform timeline |
                     +---------------+----------------+
                                     |
          +--------------------------+--------------------------+
          |                                                     |
 Electron IPC projection                                  loopback SSE projection
 primary chat window (explicit future adapters)           existing /v1/events shape
```

The runtime owns a single active main-conversation lease. Electron send,
loopback API send, parent wake, edit/resend, continue, retry, session changes,
and manual compaction therefore cannot interleave state changes in the mutable
`ConversationLoop`. A competing command fails with the established
`streaming-active` outcome before it changes history or temporary provider
settings.

The primary Electron chat window is projected from the same typed timeline through the
existing safe `WebContents` send path. Additional Electron surfaces must attach
an explicit adapter with their own projection; raw conversation frames are
never broadcast to every app window. Local API SSE is another compatibility
adapter over that timeline. Existing renderer IPC and `/v1/events` clients keep
their legacy `(channel, payload)` shape; canonical envelope metadata is not
injected into legacy payloads.

### Current guarantees and limits

- The typed platform timeline uses private per-session ordered cursors, bounded
  in-memory replay, and isolated synchronous listener delivery.
- Legacy IPC/SSE frames are deliberately **live-only**. They can contain raw
  tool/UI data and are neither durable nor reconnect-safe.
- A legacy payload that cannot be structured-cloned is dropped by its adapter;
  it cannot abort a model turn.
- Side-chat remains a separate namespace and is not mixed into the main-chat
  runtime.
- The current `ConversationLoop` is a singleton, so this slice represents one
  active main conversation, not independent per-session parallel actors. This
  remains true even when several durable P2 shares exist.

Implementation anchors:

- `src/engine/conversation-surface-runtime.ts`
- `src/engine/conversation-event-hub.ts`
- `src/engine/conversation-activity-coordinator.ts`
- `src/ipc/domains/chat.ts`
- `src/main/local-api-server.ts`

## Headless one-shot CLI

The main process accepts one-shot execution and secret-write actions, plus
optional execution-boundary flags. Each action boots the ordinary host service
graph and performs exactly one action. Both actions quit by default. Neither
opens a workspace, and neither is a second conversation runtime: `--exec` runs the same
`runStreamedTurn` producer the desktop window runs and reads the same closed
event union, with a sink that serialises instead of projecting to a renderer.

```text
ave --exec="<prompt>"              prompt inline; `--exec` or `--exec=-` reads stdin
     [--exec-cwd=<dir>]             session project root (default: the directory
                                    the process was launched from; a relative
                                    path resolves against it). Must be the
                                    default workspace or a directory listed in
                                    permissions.additionalDirectories of
                                    ~/.ave/config/settings.json — or, with the
                                    workload-broker flags, exactly the guest
                                    cwd — the run refuses (exit 64) rather than
                                    re-rooting elsewhere
     [--exec-approve=default|allow] permission mode for the run (default: default)
     [--exec-output=stream-json|json]  (default: stream-json)
     [--exec-max-rounds=<n>]        round budget for the turn
     [--exec-operator-attestation=<absolute-path>]
                                    verify Linux launcher isolation evidence
                                    before host services start
     [--exec-workload-broker=<absolute-socket-path>
      --exec-workload-capability=<absolute-file-path>]
                                    bind this turn to one host-brokered Linux
                                    workload; the two flags are inseparable
     [--exec-keep-alive]            retain a successful streamed session until
                                    SIGTERM or SIGINT from its caller
ave --set-secret=<key>             secret VALUE is read from stdin, never argv
```

`stream-json` writes every platform conversation event to **stdout** as one
`JSON.stringify(event)` per line; `json` writes no per-event
line and one final line carrying the turn result. Because a reader parses every
stdout line, the process logger moves its console destination to stderr for the
whole run — decided from argv inside `src/lib/logger.ts`, which is the only
place that can decide it, since the logger is built when it is first imported.

`--exec-keep-alive` requires a streamed turn. After the turn returns a successful
exit status, the CLI exports buffered completed trace spans, then adds
`{"kind":"exec.completed","exitCode":0}` to stdout
and retains the host and its session-owned background services. This record is
a CLI lifecycle message, not part of the conversation event union or proof of
process exit. No further model turn runs. The caller owns cancellation and
eventual termination; SIGTERM or SIGINT releases the request through normal
shutdown and descendant cleanup. Unsuccessful turns exit without retention.

`--exec-operator-attestation` requires an `--exec` turn and cannot be combined
with `--set-secret`. It is a fail-closed Linux-only boot input. The
[permission policy](permission-policy-design.md#headless-operator-container-attestation)
owns its signature, trust-root, process-fact, capability, and revalidation
contract. A builtin shell invocation reacquires that exact process capability
and consumes a one-shot execution grant for the disposable route. This changes
only guest-internal path admission that would otherwise require an unavailable
UI; it does not relax structural shell checks or normal tool authorization.

The workload-broker flags select a different route. The controller remains a
host process and connects through an owner-only Unix socket to a host broker
bound to one exact Docker `main` identity. Both absolute paths are required;
the pair requires `--exec` and cannot be combined with `--set-secret` or
`--exec-operator-attestation`. The capability file is an owner-owned mode
`0400` regular file in a real, owner-owned mode `0700` directory; the socket is
mode `0600` in an owner-owned mode `0700` directory. Before host services start,
Ave pins and rechecks the capability directory and file identities across the
bounded read, verifies expiry and workload identity, checks the socket, completes
an exact handshake, and requires `--exec-cwd` to equal the capability's guest cwd.
While the broker is bound, `src/main/project-root-authorization.ts` answers every
"which project" question — the CLI pre-check, the session authorizer, the
project list, and the loop's fallback default project — with that one guest cwd,
matched byte-for-byte and never canonicalized against the controller host, where
it need not exist. After session
initialization the run re-checks the root the session actually bound to and exits
`1` rather than continuing from the host default workspace.

In this mode the host-native controller, encrypted provider secret, broker
credential, receipts and controller logs remain outside `main`; `main` receives
no host bind, Docker socket or controller environment. Builtin Bash and
canonical file operations route only through the broker. The route deliberately
does not reinterpret a guest path as a host path or run the host Bash structural
parser: the bound workload has no host mounts, devices or secrets to expose.
The ordinary permission decision, reviewer, audit and deadline layers still
run. PowerShell is unsupported on this Linux broker route and fails closed.
See the [host-native workload broker policy](permission-policy-design.md#host-native-workload-broker).

Exit codes are `0` completed, `1` the turn failed or the secret could not be
stored, `2` the turn ended asking for input, `64` a malformed command line,
`75` another Ave process holds the single-instance lock (retry once it has quit; that
case quits before `whenReady`, so it exits hard with its code and runs no
cleanup), and `77` nothing could run at all: every tool call was refused, at least one
because nobody could approve it. A finished turn exits `0` with its refusals
listed on stderr. The branch ends with `app.quit()`, not `app.exit()`, so the
`before-quit` shutdown cleanup flushes the session transcript and audit rows
the run produced; the code itself is applied by a `will-quit` handler through
`app.exit()`, because Electron's `quit()` exits 0 whatever `process.exitCode`
holds. A cleanup that hits its timeout exits hard with the same chosen code.

An unattended run has nobody to ask. Bootstrap therefore marks its conversation
loops with an unavailable approval surface, and the native main loop keeps the
ordinary main-chat tool, plugin, MCP, and egress scope intact. For each turn it
runs, exec-mode mints a host-issued unattended turn authority
(`UnattendedTurnAuthority` in `src/shared/authorization-required.ts`) and hands
it to `runStreamedTurn`; `runTurn` refuses a lookalike the host did not mint, and
the query loop projects the authority onto that turn's tool permission context as
the unattended policy lane. An ask on that lane is settled by the routine
contract — reviewer routing for mutating builtin calls, a deferred-queue hold for
a path outside the granted set, a fail-closed denial for explicit host execution —
as a structured tool error the model sees, and the turn continues; the owner's
own allow rules and "Allow always" grants still apply first, because the turn
is their gesture rather than a background routine's. The authority is per turn,
spent by the turn that carries it, and never parsed from chat input, so a
retained session's later turns, which arrive through the Local API or a Tailnet
surface, can neither inherit nor replay it. Routine loops remain in their existing `headless` policy lane, including its
fail-closed and deferred-review behavior; approval availability does not turn
that scope flag into foreground authority.

A turn without that authority — an attached client's turn on a retained session,
or a child agent — gets the same denial when nobody can answer: the model reads
the cause and the turn goes on. A sub-agent started by a windowless owner stays
inline until its result is known.

`stream-json` is the local owner's detailed live timeline and can include
owner-only user text, assistant text, and tool input under `ownerDetail`.
Shared or remote surfaces use the shared event projection instead of
serializing the owner stream.

`--exec-approve=allow` still sets the permission manager's allow mode without
removing any Layer 0 check. Allow mode does not cover the Layer-1
allowed-directory request, so a path outside the already-granted set is held in
the deferred queue and denied for the turn. A harness must pre-grant the
directories its tasks work in through the workspace grant document rather than
expecting allow mode to reach them. The pending-approval
observer remains a fail-closed backstop for approval producers outside the tool
invocation path; it never widens a verdict. `--set-secret` writes through the app's own secret store so a
container never has to produce the platform's ciphertext itself; the store's key
validation and its refusal to store a secret it cannot encrypt are surfaced as
exit codes rather than worked around.

`--set-secret` and `--exec` may be combined in one launch, in which case the
secret is applied first and the prompt must be inline — both flags read the
whole of stdin, so only one of them can have it.

A headless boot opens **no discretionary service connection**. `bootstrap()`
takes the launch mode as an argument and derives every one of these from that
single fact: the marketplace catalog is not synced at boot, the admission
registry is not warmed, the release check is not started, neither the
plugin-update nor the announcement poll is scheduled, and neither telemetry
uploader is constructed. What is left is the turn's own egress — the model
provider it talks to and whatever the tools it calls reach.

Two things a headless run must **not** skip. The signed whitelist and
revocation documents are the plugin trust chain, and skipping either would
remove a control rather than save a request: the whitelist fails closed and
gates plugin secret reads, so a headless-only host would lock itself out of its
own secrets once the cached document aged out; the revocation list fails open,
so the same host would silently lose the plugin kill switch. Both are refreshed
on every launch. Admission is the one signed document that is safe to skip — it
is consulted at install, and the install path re-checks freshness itself, so
warming it at boot only ever saved the first install of a session a cold fetch.

Crash reporting splits along the same line: local minidumps are still collected
into the Ave-owned dump directory, and only their upload is discretionary.
Plugin loading is untouched — the run still loads whatever the registry
snapshot on disk holds, and what is dropped is the network refresh in front of
it. An interactive launch keeps every one of them.

One thing a headless **turn** does differently, rather than skipping. The
`appearance.language` setting names the language the app's surfaces are drawn
in, and a one-shot turn draws none — but the system prompt is assembled through
the same message catalog, so under a non-English setting the model was handed a
prompt written in the machine's language and answered in it whatever language
the request on stdin was written in. A headless turn therefore pins the default
locale at boot, and its prompt carries an explicit rule to answer in the
language of the request in place of the `Locale:` line an interactive prompt
carries. An interactive launch is unchanged: there the setting really is a
statement about the person reading the answer.

This is the one place the two headless flags part company. `--set-secret` is
headless by the same test the log destination uses, but it runs no model and
builds no prompt, so it keeps the persisted language for its own diagnostics —
`execTurnRequested` asks the narrower question, `execModeRequested` the broader
one.

Implementation anchors:

- `src/main/exec-mode.ts`
- `src/main.ts`
- `src/boot.ts` (`BootLaunch`)
- `src/boot/services.ts` (`applyBootLocale`)
- `src/shared/authorization-required.ts`
- `src/ipc/handlers/chat-stream.ts`

## Telemetry

A run can be made observable as OpenTelemetry spans so an outcome is
attributable to the branch the loop took to reach it. It is off unless
`AVE_TELEMETRY` names a sink, and off costs nothing: no provider is
registered and the OTel SDK is never evaluated, because
`src/engine/telemetry/tracing.ts` reaches it through dynamic import.

```text
AVE_TELEMETRY=off              (also: unset, empty)   no provider, no-op tracer
AVE_TELEMETRY=otlp:<url>       http(s) OTLP/HTTP trace collector
AVE_TELEMETRY=file:<path>      one JSON object per finished span, appended
```

A malformed spec is logged and leaves tracing off; it never stops the app.
Spans are batched, and the flush runs on `before-quit`, which the `--exec`
branch reaches because it ends with `app.quit()`.

Three layers produce the trace:

| Span or event | Produced by | Carries |
| --- | --- | --- |
| `invoke_agent` / `step` / `chat` | `@ai-sdk/otel`, registered globally | GenAI semantic conventions, model, usage |
| `ave.turn` | `runTurn` | `ave.session_id`, `ave.turn_id`, `ave.input_origin`, `ave.turn.stop_reason`, `ave.turn.tool_count`, `ave.turn.duration_ms`, `gen_ai.usage.*`, `ave.usage.fresh_input_tokens`, `ave.decision.<kind>` counts |
| `execute_tool <name>` | `runTurn`, child of the turn span | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `ave.tool.group_id`, `ave.tool.source`, `ave.tool.category`, `ave.tool.plugin_id`, `ave.tool.is_error`, `ave.tool.result_chars`, `ave.tool.duration_ms` |
| `ave.decision` event | `queryLoop`, on the turn span | `ave.decision.kind`, `ave.decision.branch`, `ave.decision.reason`, `ave.decision.data.*` |
| `ave.compact.preflight` / `ave.compact.applied` events | `runTurn` | trigger source and token estimates |
| `ave.guidance.staged` / `ave.provider.fallback` events | `runTurn` | disposition and character count / provider names |

The AI SDK spans nest under `ave.turn` because registering the Node provider
also installs the AsyncLocalStorage context manager.

The decision kinds are `tool_batch`, `tool_schema.drop`, `length.continuation`,
`reasoning_only.continuation`, `tool_search`, `plugin.expansion`,
`progress.nudge`, `image.placeholder`, `compact.auto` and `early_exit`. Each names
a branch the loop chose on its own — a budget it hit, a recovery it took, an
exit it made — and never a provider call.

**Privacy rule.** No prompt text, tool input, or tool output ever enters a
span. The session transcript already holds those and stays on the user's
machine; a span is written to a file or posted to a collector that may not be
theirs. `streamText` is called with `telemetry.recordInputs: false` and
`telemetry.recordOutputs: false` for the same reason. What spans carry is
shapes, counts and host-controlled identifiers.

The same decisions leave the host by two more routes that do not need a
tracing backend: `loop.decision` is a platform conversation event, so
`--exec --exec-output=stream-json` writes one line per decision, and
`TurnSummary.decisionCounts` carries the per-kind totals into the persisted
transcript and the `usage.reported` event.

Implementation anchors:

- `src/engine/telemetry/tracing.ts`
- `src/engine/turn/run-turn.ts`
- `src/engine/turn/query-loop.ts`
- `src/boot.ts`, `src/boot/steps/conversation-wiring.ts`, `src/boot/steps/post-boot.ts`

## Adapter rule

A surface is an adapter, never a second conversation runtime. Electron, local
web, CLI, remote web, Discord, and Telegram must all translate their native
input/output at the edge and use the same host-owned command, approval, audit,
and workspace checks.

The platform timeline is intentionally transport-neutral. It does not authenticate
callers, decide authorization, or redact output. Remote adapters must supply a
host-derived actor context and a safe projection; they must not claim a
privileged local actor by choosing an IPC field or payload value.

Future reconnect support is `safe snapshot + events after cursor`. If the
runtime reports a replay gap or the host restarted, the adapter sends a fresh
safe snapshot instead of treating raw event replay as complete.

## Tailnet-only remote sharing model and controller follow-up

Tailscale can provide the remote-surface network and device/user identity
boundary when the app has no separate account login. It is not a substitute for
application capabilities or tool approval.

The existing loopback `/v1` API and A2A listeners must remain loopback-only and
must **not** be exposed through Tailscale Serve or Funnel. The implemented native
controller uses this distinct service:

```text
Tailnet browser or CLI
        |
Tailscale grants / explicit group policy
        |
Tailscale Serve or Service
        |
127.0.0.1-only TailnetSurfaceServer
        |
identity verification -> actor/capability mapping -> safe event projector
        |
ConversationSurfaceRuntime
```

The backend listens only on loopback. Tailscale Serve is the only supported
network ingress that supplies identity/app-capability headers; use
deny-by-default grants and explicit groups, not `autogroup:member` or broad
wildcard access. Processes the user launches under the same account are
trusted. The listener accepts identity headers on its local hop without a
per-request signature.

Agent network isolation blocks direct access to the host listener. The macOS
profile limits TCP egress to the invocation's proxy and denies the active
listener port. Linux uses a separate network namespace. Windows containers use
default-deny egress and an invocation-specific proxy endpoint. For Windows
workers using a port-range loopback permit, port selection, configuration and
listener startup refuse ports within the effective permit range. The host
egress proxies refuse the live listener's port before applying agent allowlists
or resolving the destination. Host-mediated plugin fetches enforce the same port restriction
at admission and handoff, including when the manifest allows loopback. The
direct restriction requires OS isolation to be active.

| Group | Capabilities |
| --- | --- |
| `group:ave-observers` | read a redacted snapshot and redacted event projection |
| `group:ave-controllers` | observer access plus narrow native `conversation.send` |
| no Tailnet group alone | pairing, policy administration, secret read, plugin publish, unattended tool approval |

Remote `conversation.send` never grants a tool capability by itself. The host requires a current owner-identity match and bound authority, then applies the [permission decision tree](permission-decision-tree.md), audit and workspace checks. Transcript attribution remains `tailnet-surface`; only the verified host-owned intent and permission evidence receive user-equivalent treatment.

The remote projector defaults to excluding raw tool arguments/results, local
paths, attachment bytes, memory source text, reasoning/private metadata,
capability tokens, IPC names, and internal error stacks. The implemented
Tailnet Web adapter has strict Origin/no-CORS, CSRF, and P2 session boundaries;
any later browser adapter must reuse the same command idempotency, rate-limit,
and slow-subscriber constraints rather than weakening that boundary.

P3 provides a provider-neutral **outbound** bridge boundary: a future adapter
may consume only the bounded safe projection and deliver a normalized safe
message through a bounded channel-specific transport. It is not a raw timeline
fan-out. Discord and Telegram are not Tailnet clients; no provider credential,
webhook listener, or automatic delivery is enabled merely by enabling Tailnet
sharing.

P3 also provides a default-OFF, provider-neutral **restricted inbound core**.
The host calls it only after a provider-specific verifier has authenticated the
raw request and checked its timestamp/replay contract. The core then accepts an
exact, bounded text-only envelope; resolves only a host-owned actor digest plus
an explicitly paired bridge/route binding; reserves a durable de-duplication
receipt; enforces a bounded per-actor rate budget; rechecks the host revocation
guard; and submits only `message.send` through the common command port. It does
not accept attachments, slash commands, session selection, cancellation,
approval resolution, provider identity strings, or a client-selected origin.
The command port forces `platform-bridge` provenance and carries the binding to
each effect boundary. Every tool call is a local, one-shot ApprovalGate decision
even when the local permission mode would otherwise allow it. A stale/revoked
binding therefore fails before admission and immediately before any tool effect.

The core has no network listener and cannot be reached until a separately
configured provider adapter supplies verification and pairing. This separation
keeps provider credentials and channel identifiers outside the common runtime,

## Further controller expansion prerequisites

P3 adds paired `turn.cancel-own`, bounded image staging, and a text-only
restricted inbound core. Do not add arbitrary provider listeners, upload,
remote session mutation, parallel session actors, broader controller authority,
or richer provider-originated input until all of the following
exist:

1. Explicit per-surface ownership, quota, share-specific revocation, and
   cross-process recovery semantics for the new operation.
2. Direct-header spoofing and authorization coverage for every added role,
   transport, and provider callback.
3. A provider-specific verifier and explicit account/channel pairing feeding
   the restricted `platform-bridge` authority; it must never inherit a human
   Tailnet controller role.

Official deployment references: [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve),
[access control](https://tailscale.com/docs/features/access-control), and
[grants syntax](https://tailscale.com/docs/reference/syntax/grants).

## Details of the decision tree

These paragraphs came from the [permission decision tree](permission-decision-tree.md) on 2026-12-25 and explain how its rules are carried out. The tree decides; a change here that alters who is asked, or what is denied, needs an owner decision too.

### Owner identity and accounts

**Owner identity (owner decision 2026-11-02):** only the owner's own account may pair, activate a share or enter a bound turn. For the tailnet transport, the canonical owner is the local node's untagged authenticated user: status `Self.UserID` selects `User[id].LoginName`. The peer's authenticated WhoIs-derived login must match it; peer input cannot supply the owner anchor. Missing local identity, tagged nodes, lookup failure and mismatches deny with named visible errors. Each HTTP admission and owner activation/refresh takes one fresh asynchronous local-status observation, after the applicable request rate limit. Request evidence passes through the HTTP identity gate and authorization without duplicate probes. How LIVE and the admission check H are realized for a bound controller: before each controller-bound tool effect and approval response, including internal skill and hook cards, await a fresh asynchronous local-status probe and compare the owner with the binding. A check is satisfied only by a probe that started at or after the check asked: a check arriving while a probe is already running waits for, and shares, the next probe, and a completed result is never reused for a later check. No TTL owner cache grants admission or effects. A transition to unavailable advances the revocation generation, so recovery never rehabilitates old evidence. At each asynchronous pre-effect boundary, await the fresh probe after permission and preparation waits. Check the current binding, session and revocation state before the handler, nested host effect, process spawn or atomic grant commit; any later asynchronous wait must be followed by another revocation-state check before use. Pending card persistence uses the same check as the answer itself; it cannot record a remembered allow before detecting an invalid owner. These live checks apply equally to mode, rule and remembered allows and do not depend on an open event stream. Lookup failure refuses the current action. Compare canonical logins exactly, without aliases or peer-supplied normalization. A confirmed changed local login invalidates and persistently revokes old non-matching bindings. An unavailable observation only suspends access in memory and surfaces an unavailable snapshot; it never persists an identity revocation. A requesting peer mismatch cannot revoke the owner's pairings.

**Explicit account registration (owner decision 2026-11-02):** the messaging connection's Settings page requires the desktop owner's own numeric user ID before pairing. Registration/change uses the sender-validated desktop IPC and a verified local keyboard gesture; remote messages cannot set this anchor. Verified private-message `sender.id` must match that registered ID to complete pairing and send. This explicit desktop registration is the owner assertion; the provider cannot prove that a remote human is the desktop owner. Missing registration denies. Changing the anchor revokes prior codes, pairings and conversation approvals; a code alone grants nothing.

**Existing bindings (owner decision 2026-11-02):** revalidate saved tailnet pairings/shares against the current host owner identity, and saved messaging bindings against the registered owner ID. For tailnet bindings, unverifiable local identity means nonpersisted suspension; a confirmed different local owner means persistent revocation. Recovery with the same owner permits a new freshly observed request to use the preserved pairing, while old request evidence stays invalid. Only a revoked/unrecognized binding needs pairing and conversation approval again. Messaging bindings still require explicit registered-owner revalidation. Show suspension in Settings, and do not count retained terminal/revoked rows as a current mismatch. The same owner match remains part of live guards after an asynchronous approval.

### Streams and command acceptance

**Streaming identity checks:** assistant text deltas and replay events do not probe identity. Each event checks the active share’s expiresAt with a clock comparison. Store-change subscriptions invalidate affected streams synchronously; the existing 15-second scope-check interval performs asynchronous identity refresh and rechecks revocation before retaining the stream. A native account change without a store notification may therefore be detected on the next interval plus probe completion, rather than on the next delta; this is periodic detection, not a real-time guarantee. This keeps native process startup and waits off the main thread and per-delta path.

**Command acceptance:** validate owner and share authority before submitting a command. Once accepted, the HTTP response remains an accepted result. If the authority is already lost when that response is built, its `turn` carries `denied: true` with `remote-controller-authority-suspended` (identity unavailable, or recovered to the same owner) or `remote-controller-authority-revoked` (a confirmed different owner, or a share or pairing that is no longer current). There is no separate turn-denial event. A denial before the turn starts records `{ok:false}` only in the host-side command completion, which settles the idempotency receipt; the bound UI receives no shared event for it. A denial at a later effect boundary of a running turn ends that tool call as an error result, which the shared projection carries only as `tool.state: failed`, without a reason or code. When the host observes the revocation or suspension, the bound event stream ends with `reauthorize-required`, so a client may miss events after that. Revocation prevents subsequent effects and cannot retroactively make an accepted command appear unsubmitted.

**Identity residual risk:** identical `LoginName` strings can exist across distinct tailnets, while forwarded Serve identity headers carry no `UserID`. Login equality therefore does not prove a globally unique cross-tailnet account identity; this remains a limit of the current matching evidence.

### Remote intake and work decisions

**Remote intake and paste parity (owner decision 2026-11-02):** remote input cannot turn a staged, app-message or plugin envelope into raw user intent. The same origin/envelope mismatch is rejected before a turn, request anchor, native quote or terminal eligibility is created. Explicit attachments and recognized pasted-text wrappers retain file-content taint. The paired browser transport supplies image attachments; the provider bridge accepts text only. Neither carries a distinct pasted-text flag, so unmarked remote text is treated like typed text, without a size-based paste heuristic.

**Remote work approvals (owner decision 2026-11-16):** every work approval can be decided remotely: plan approvals, stage gates, join-conflict gates, template confirmation, `Create and run`, schedule attachment and requested-output approval. Remote decisions are accepted only through the existing [Tailnet surface](#tailnet-only-remote-sharing-model-and-controller-follow-up). That means Tailscale Serve ingress to the loopback-only `TailnetSurfaceServer`, a current owner-identity match from the Serve identity headers, a paired, bound session, and the controller role. LAN, Funnel, public links and any other ingress are refused, fail-closed. A remote decision binds to exactly the same object hash as a local one and is audited with origin `tailnet-surface`. The identity shown is the Serve login; Serve supplies no device name. Without the Tailnet configured, work approvals stay local-desktop only. With `tailnet-identity` the control share of the owner's own account is enough to see and answer the cards, allow and refuse (owner decision 2027-01-02, asked whether a phone paired by the setup guide may answer approval cards without a separate permission: “ㅇㅇ설정안내대로구현해”). A person who chose `app-capability` keeps its requirement: the grant must carry `controller` and `work-decision`.

## Verification

- `src/engine/__tests__/conversation-event-hub.test.ts`
- `src/engine/__tests__/conversation-activity-coordinator.test.ts`
- `src/api/__tests__/local-api.test.ts`
- `src/ipc/domains/__tests__/chat-verbatim.test.ts`
- `src/engine/__tests__/conversation-platform-protocol.test.ts`
- `src/engine/__tests__/shared-conversation-projection.test.ts`
- `src/api/__tests__/platform-conversation-legacy-adapter.test.ts`
- `src/main/__tests__/conversation-command-port.test.ts`
- `src/engine/__tests__/conversation-turn-registry.test.ts`
- `src/api/__tests__/tailnet-surface-server.test.ts`
- `src/api/__tests__/tailnet-attachment-staging-store.test.ts`
- `src/api/__tests__/tailnet-web-session-store.test.ts`
- `src/main/__tests__/tailnet-sharing-owner-service.test.ts`
- `src/ipc/domains/__tests__/tailnet-sharing.test.ts`
- `src/ui/renderer/tabs/__tests__/TailnetAccessContent.test.tsx`
- `src/main/__tests__/tailnet-surface-server.test.ts`
- `src/api/__tests__/tailnet-controller-receipt-store.test.ts`
- `src/permissions/__tests__/permission-manager.test.ts`
- `src/tools/__tests__/executor.test.ts`
