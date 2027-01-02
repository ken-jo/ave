# Claude Code subscription runtime

The main process launches the official `claude` CLI the user installed. Ave
finds it itself — each fully qualified PATH entry, then `~/.local/bin` (the
native installer's launcher), `/opt/homebrew/bin`, `/usr/local/bin` and
`/usr/bin`; on Windows PATH, the native install directory and the roaming
package-manager prefix. The user never picks the file. Filesystem checks
identify runnable candidates without executing them. The first runnable
candidate decides; an untrusted one stops discovery before any probe.

Location admission, no-follow file opens and hashing reuse the shared executable trust implementation. Every path component and
symlink owner must be the current account or root. Group/world mutation is
rejected except for sticky root-owned directories and the bounded cask layout
below. Windows uses owner/DACL checks. macOS also inspects extended access
rules. Linux uses owner and POSIX mode bits, including the effective ACL mask;
it does not separately enumerate extended ACL entries.

The Codex CLI follows the same Homebrew rule. The default cask prefixes are `/opt/homebrew` and `/usr/local` on macOS, and
`/home/linuxbrew/.linuxbrew` on Linux. A `<prefix>/bin/claude` launcher may
resolve into that same prefix's
`Caskroom/claude-code/<version>/claude` or
`Caskroom/claude-code@latest/<version>/claude`; discovery also accepts the
versioned payload directly. Directory components in this layout may be
group-writable, including the default `0775` `bin` directory.
World-writable directories, mutable executable files and foreign owners remain
rejected; macOS also rejects unsafe extended ACL entries. On Linux, named
ACL writers admitted by the mask on these exact mutable directories share
the same mutation authority as group writers. Such writers can deny service
or replace a source with another valid signed release, including an older
one at or above the supported minimum (see below). They cannot admit
arbitrary executable bytes: a new or changed file must pass publisher
verification. Custom prefixes and other locations retain the shared strict
rule; they do not cause selection of a later candidate.

Only standalone native installations are supported. Script launchers, command
shims and npm-managed installations fail with
`subscription-runtime-native-required` before qualification, authentication or
conversation spawn. The settings guidance offers manual migration with
`claude install` or the official native installer, followed by removal of the
npm-managed copy and another availability check. Ave does not run migration
commands or select a later executable after rejecting the first runnable one.

Ave starts the installed native executable where it is; it makes no copy of its
own. Copies that earlier Ave versions left in the runtime home are removed after
a passed check, app bundle copies on macOS included, except one that another Ave
process still uses. There is no interpreter, package snapshot, module loader or
launcher argument prefix.

A file gets its full check when Ave sees it for the first time after an app
start: location, native executable format, publisher, then the version and
sign-in command probes. Nothing of the file runs before its publisher is
verified. The result stays in memory only, together with the launcher path, the
real path behind every link, and that file's size and modification time.
Simultaneous callers share one check. Before every start Ave resolves the
launcher again and compares these four values. If one differs, the full check
runs again and the message goes on; a failed check refuses the start with the
error of that check. A file that changes during its own check is checked once
more. Only two failures are remembered while the file stays the same: an
incompatible CLI and a version below the supported minimum. Every other failure,
such as a rejected publisher, an unsafe folder or missing release metadata, is
checked again at the next status read or start. The publisher check on Windows
and macOS holds the file open, so an updater cannot rename it during that time,
once per new file.

The comparison does not notice bytes replaced with the same size and
modification time, a replacement between the comparison and the start, a folder
that becomes writable for other accounts later, a certificate revoked later, or
a change to other files of a macOS app bundle. The next full check does. Someone
who can do the first two can already write to the user's own installation.

Publisher verification uses the platform's trust mechanism:

- macOS uses `/usr/bin/codesign` with strict integrity verification and an
  Apple-anchored Developer ID requirement. It pins
  `com.anthropic.claude-code`, team `Q6L2SF6YDW` and the certificate subject
  `Developer ID Application: Anthropic PBC (Q6L2SF6YDW)`.
- Windows uses system PowerShell's Authenticode verification and requires
  `Valid` status, an exact signer-certificate simple name and decoded
  organization of `Anthropic, PBC`, and the code-signing extended key usage.
  Module autoloading is disabled; the signature cmdlet is imported only from
  the system engine's exact module path, excluding user module shadows.
  Both the signature verifier and the shared ACL host locate system
  PowerShell through the packaged helper's `GetSystemDirectoryW` query.
  Inherited `SystemRoot`, `WINDIR` and `PATH` cannot select either verifier;
  a failed query stops admission without an environment-derived fallback.
- Linux checks the release manifest's detached signature against the pinned
  release-key fingerprint `31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE`, then
  compares the platform checksum with the installed file. A release version used
  to locate metadata is untrusted data; matching that version alone admits
  nothing. Signature verification uses a private keyring in Ave's
  runtime temporary folder rather than the user's keyring. Verification requires `/usr/bin/gpg` and HTTPS
  access to `https://downloads.claude.ai` for every full check, with no offline
  metadata cache: each one fetches the key, manifest and detached signature
  again. The requests go through the host network
  stack, so the system proxy and trust store apply, behind a fixed allowlist
  (`GET /keys/claude-code.asc` and
  `GET /claude-code-releases/<version>/manifest.json[.sig]` on that origin
  only, no redirects, no credentials). This is host-owned egress: plugin
  `hostFetch` allowlists do not govern it and need no entry. The native
  install's versioned source path supplies the version. For
  `/usr/bin/claude` or `/usr/local/bin/claude`, system package metadata may
  locate it (`dpkg-query`, `rpm`, or `apk info --who-owns`, whose
  `<path> [symlink target ]is owned by claude-code-<version>-r<N>` line is
  parsed); that metadata never replaces the signed checksum check. A custom
  path without a version fails explicitly.

Unavailable verification tools, unsigned or mismatched signatures, and
checksum failures stop discovery with `subscription-runtime-unauthenticated`.
The UI offers reinstall and publisher verification guidance. When the Linux
release metadata cannot be fetched (offline, blocked by a firewall or proxy,
or an HTTP error), discovery stops with
`subscription-runtime-release-metadata-unavailable`: nothing about the binary
was decided, and the message names `downloads.claude.ai`, asks the user to
allow HTTPS access to it (directly or through the system proxy) and check
again, and states there is no offline bypass. In every case Ave does not probe
the rejected binary or try another candidate or authentication route.

The supported minimum is `CLAUDE_CODE_CLI_MINIMUM_VERSION` (2.1.89) in
`src/shared/claude-code-subscription.ts`, also the descriptor's
`minimumVersion` shown in settings. It is the first release whose Linux
manifest carries Anthropic's detached signature, so the first one Ave can
authenticate on every platform, and it accepts every flag Ave passes (the
newest, `--bare`, arrived in 2.1.81). On Linux the located version is checked
before any metadata request; on macOS and Windows the authenticated binary's
own `--bare --version` answer is checked before any other probe. An older
release fails with `subscription-runtime-version-unsupported` and update
guidance. Any signed release at or above the minimum is accepted, including
one older than the previously admitted install: Anthropic publishes no
revocation list, its `stable` channel deliberately trails `latest`, so pinning
to the newest release would refuse supported stable installs. A writer who can
swap the installed release can therefore choose among signed releases at or
above the minimum, never below it and never unsigned bytes.

The macOS check authenticates the embedded signature of the installed file. For
the main executable of an app bundle, `codesign` verifies the whole bundle
around it. It does not assert a fresh offline notarization or revocation
verdict.

The runtime folders are checked before every start. The check and the start of
the executable are not atomic, and there is no unconditional exact-binary
guarantee: a same-UID or root attacker is outside the current-user/root trust
boundary. The operating system's native library loader is also outside this
proof.

Discovery runs only `--bare --version` and `auth --help` in a fresh empty private
probe home, with stdin ignored. These local checks need no authentication or
model request; help is not treated as a complete flag inventory. Verification
combines that check with the account's local `auth status`. It sends no prompt and consumes no subscription model usage. A signed-out
verification creates no transport proof. Failed identity qualification is
`claude-code-runtime-incompatible`, shown as update guidance; this
verdict stands until the file changes, and probes that cannot run are retried. An
update or reinstall gets a fresh full check and keeps the confirmed sign-in.
A message reads `auth status` once; its further rounds after tool results use that
answer, unless the sign-in changed in Ave meanwhile. Authentication
commands use a separate application-owned `CLAUDE_CONFIG_DIR`; Ave
does not read OAuth tokens, reuse API keys, or forward auth output to the renderer.
The status projection accepts the CLI's `claude.ai` first-party authentication
with subscription metadata. Missing or contradictory metadata remains unavailable.
Discovery, browser login, cancellation, logout, and verification use the
existing subscription service and UI contracts. Settings lists Anthropic once:
its card asks for "Claude subscription" or "API key" first, and shows the
official install methods for the current operating system with "Check again"
while no usable CLI is found. Each fixed command can be copied, or run in a new
host terminal tab by the user's own press: the renderer names the command by
runtime and table index, stages its text for that tab's first prompt and submits
it through the terminal's normal input. A shell that does not announce its prompt
gets it as type-ahead. No other text can be submitted this way. Native
image attachments are not supported by this transport.

Model settings use `catalogChatModelIds("claude")`, the active catalog shared
with the API-key route; there is no separate subscription model list or alias
table. Explicit IDs pass unchanged through the documented `--model` flag. An
unlisted ID fails with `subscription-model-not-supported` whenever the service
opens a model session, including a saved selection after restart, without
substituting a model or authentication route. The runtime descriptor explicitly
offers the CLI default: an absent persisted `model` omits `--model`.
The installed runtime still decides account availability; a rejected request
fails the turn rather than retrying with another model.

The sign-in choices, model chooser, selected settings model and current composer
disclose the selected authentication route's billing: the user's own subscription
or the configured API key. Local routes without required API keys carry no
API-key billing claim.
The host drops every inherited `ANTHROPIC_*` and `CLAUDE_*` variable before
spawn; its own `CLAUDE_CONFIG_DIR` points to the isolated runtime home. Login
uses only `auth login` with that same folder. Credential files and account tokens
remain owned by the CLI, outside the host's settings and secret stores.
Inherited proxy variables are dropped as well. At each start the host resolves
its own route for the subscription's hosts and passes that one address as
`HTTPS_PROXY`, with loopback and directly reachable hosts in `NO_PROXY`; the
same applies to the Codex, Kimi and Grok runtimes. The address never carries a
password, the proxy sees an encrypted tunnel, and inherited certificate
variables stay blocked. A proxy with a password, a SOCKS proxy, or different
proxies for one subscription's hosts stops the start with its own error. A
running process keeps its proxy until it is started again.
While a proxy is entered in Settings, these runtimes get Ave's own door instead
(see "Provider network route" in the architecture document), so a password works.

On macOS the CLI keeps its sign-in in the login keychain, and the system finds
that keychain only below the account's own home. With an isolated `HOME` there is
no default keychain, and macOS shows the user windows about a missing one. Account
commands and conversations on macOS therefore get the `HOME` and `USER` of the
account database, not inherited values. `CLAUDE_CONFIG_DIR`, the `XDG_*` folders
and the temporary folder stay in Ave's folder, so settings, instructions, hooks,
plugins and sessions of the user's own CLI take no part. The CLI names its keychain
item after `CLAUDE_CONFIG_DIR`, so it is separate from the user's own sign-in. A
sign-in that an earlier version of Ave left in the CLI's file is still used. The
keychain item outlives Ave: sign out in Ave before removing the app. Probes
of an unqualified binary keep an empty isolated home, and so do Windows and Linux,
where the CLI keeps its sign-in in a file.

Every isolated invocation also receives the documented `DISABLE_UPDATES=1`
environment setting, which the official runtime uses to disable automatic
and manual self-updates. This is a runtime behavior setting, not filesystem
confinement. The user updates the installation externally; Ave checks the new file
before the next start.
No updater flag is injected into the CLI arguments.

`SubscriptionLlmProvider` sends the complete controlled conversation envelope for
each Ave model round. A print invocation receives that envelope on stdin and runs
with `--no-session-persistence`. No native session is resumed: Ave owns history,
tool results, compaction, and the next model round. Session ids in the output are
validated within the invocation rather than persisted as a second history owner.

The CLI puts its chat cache marker behind a message it adds last, so a growing
chat sent as one text is never reused. The envelope is therefore cut into a head,
one block per model round and a tail with the settings that change per round;
joined, the blocks are the same text. They go in as one user message through
`--input-format stream-json`, with Ave's own marker on the last chat block. The
service allows four markers and refuses a longer lifetime behind a shorter one,
so the marker takes the lifetime the CLI's last answered request was written
with. Until an answer showed one, after a start or a change of account, it is one
hour, which the CLI asks for within a plan's usage: a chat from before a restart is
then still reused, and where the CLI asks for five minutes the first request is
refused once. When a marked request is refused, or the CLI mixes lifetimes, the
single text is sent as before and a log line says so. CLIs before 2.1.300 report a refusal only
as an unspecified service failure, so that is repeated once too. A refusal counts
against the marker only when the single text is then answered; after two in a row
Ave stops marking until it restarts or the account changes.

The CLI disables built-in tools with `--tools ""`. The separately configured MCP
bridge receives exact named approvals; `--allowedTools` is not an exclusive tool
catalog. Strict MCP configuration and the validated `system/init` catalog limit
the expected tools to this bridge. Tool deferral and account-connected remote MCP
servers are disabled. Only an authenticated bridge invocation becomes
an Ave tool call. A stdout tool announcement cannot execute a host tool or finish
the round. The CLI's `EndConversation` control is allowed when present because the
CLI retains it while MCP tools exist; it is never exposed as an Ave tool call.
The bridge does not answer an accepted call. An answer would let the CLI start
another model request with the whole conversation before Ave has ended it. The call
stays open until the CLI ends or the bridge stops.

User and project settings sources, slash commands, Chrome integration, and hooks
are disabled for the invocation. The runtime uses an isolated working directory.
These controls are not an OS sandbox: administrator-managed CLI policies still
apply and may require hooks that the CLI will not let a caller override. Unexpected
catalog entries, plugins, or hook records fail the host stream; the CLI's own
built-in plugins are the exception below. Detecting a hook
record is not proof that a managed hook did not run. `--bare` is unsuitable here
because it excludes subscription OAuth authentication. Administratively managed
installations need their own compatible policy; Ave does not bypass that policy.

The CLI also reports plugins that are part of its own signed program. The options
that stop installed plugins do not stop those, so the invocation settings disable
the ones documented to add instructions, tools or a side agent or to send
analytics, and a conversation stops when one of them still reports itself. Other
entries are accepted only with the CLI's built-in path and source. An installed
plugin reports its directory, also when it uses a built-in name.

A release can add system records at any time. A system record is metadata and is
ignored unless its class reports activity that Ave did not start: hooks, native
tasks and agents, local commands, plugin installs, native permission decisions, or
an answer continued on another model. Other unknown records, and an answer before
the session starts or from another session, stop the conversation.

The CLI continues an answer that reached the output limit or was refused once. It
records its own prompt for that as a user record marked `isSynthetic`. Ave ignores
the text of that record outside an agent and keeps every part of the answer.

Ave asks for partial messages (`--include-partial-messages`, part of the CLI since
1.0.109) and shows the text of the main answer while it is written. Partial
records give text only: tools, refusals and errors come from the complete records.
A complete record adds the text that was not shown yet. When the service fails in
the middle of an answer, the CLI repeats the request, or continues after the last
block it had finished. The unfinished block is gone then, so Ave takes its text
back (`text_replaced`) and goes on with the text that the complete records hold.
Thinking is not shown.

A stopped conversation writes one fixed reason code to the log, without CLI text.
Only failures that another attempt can change are retried. A refused record, a
rejected sign-in or request, a reached usage limit, a declined or too long request
and an unavailable or changed model end the turn at once with a text that says why.

The shared `JsonLineReader` frames stdout. The transport additionally bounds
stdout/stderr bytes, validates UTF-8, and checks the native result. Partial records
count only with their text, because their frames are many times larger. A successful text round requires a consistent session, a successful
structured result, and successful process/stdio completion. Malformed or truncated
output, a failed result, unknown execution events, and extra records after the
result fail explicitly. Raw stderr is drained without retention or UI projection.

The first real user turn performs the print protocol and isolation checks that
require a model response. Every invocation validates its actual initialization
and bridge catalog, successful result and process completion. A nonzero startup
exit with a recognized argument-parser rejection before protocol initialization,
or a rejected initialization catalog, uses the existing runtime-incompatible
error and update guidance. Other startup/provider failures remain operation errors.
Only fixed diagnostic match state is retained from stderr, never its raw text.
Failures revoke the subscription service's verification proof; another session
must verify again.
[The subscription service](../../src/main/subscription-runtime-service.ts) owns
that revocation and checks its safety epoch on each tracked session call.
User cancellation stays cancellation.

One managed child owns each invocation. POSIX children receive an owned process
group so cancellation includes the CLI's MCP descendants. Generator completion,
setup failures, and resumed cancellation paths clean the temporary MCP
configuration in the iterator's finally block. A consumer must finish or return
the iterator for that cleanup to complete: stopping a paused iterator alone does
not advance it. Those files use the feature namespace's private atomic writer and
are never used as an auth store. Login termination currently clears its local
handle before a best-effort kill; a kill failure is not surfaced by that path.

The external protocol is documented in the official [CLI reference](https://code.claude.com/docs/en/cli-reference),
[programmatic usage guide](https://code.claude.com/docs/en/headless), and
[tools reference](https://code.claude.com/docs/en/tools-reference).
The [MCP guide](https://code.claude.com/docs/en/mcp) defines the tool-discovery controls.
The [setup guide](https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing)
defines release signatures, and the
[notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
describes the offline ticket limits for standalone executables.
