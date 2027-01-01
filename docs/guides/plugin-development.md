# Extension Development Guide

This guide describes how to build Ave extensions against the current host
runtime.

## Extension Model

An Ave extension is an installable package with a manifest, optional UI bundle,
optional tools, optional settings schema, and declared host capabilities. The
host owns installation, policy, loading, UI containment, and tool execution.

Extensions should add workflow capability without assuming direct filesystem,
network, or process access. Those operations must be declared and routed through
host APIs or tool execution.

## Manifest Basics

Every extension package needs a `plugin.json` manifest. The Host owns the canonical
shape in `schemas/plugin-manifest.schema.json` and the complete TypeScript/JSDoc
authoring contract in `src/plugins/public-contract.ts`. Copy the public types
from an Ave release tag into `contract/`. The current protocol-5 schema is at
`schemas/plugin-host-protocol/5/protocol.schema.json`. Declare
`extensions["ai.agent-connector.ave"].requires.hostProtocol: "5"` and set
`requires.minAppVersion` to the earliest app release that has all the features
your extension uses.

Ave 0.15.0 introduced protocol 5, host-validated loopback OAuth state and declared
worker control modes. Ave 0.16.0 adds device-code authorization to protocol 5. Extensions using `authDeviceCode.authorize`, `authDeviceCode.fetch`
or `authDeviceCode.clear` should vendor the contract from `v0.16.0` and declare
`minAppVersion: "0.16.0"` in the manifest and marketplace package descriptor.
Ave 0.17.0 adds `runtimeDependencies` and
`publishWorkerOutput`. Extensions using either should vendor the contract from
`v0.17.0` and declare `minAppVersion: "0.17.0"` in both places.
Ave 0.18.0 continues to serve protocol 5 and adds the `destructiveHint` annotation
and the `worker-not-launchable` error. Extensions that write `destructiveHint`
should vendor the contract from `v0.18.0` and declare `minAppVersion: "0.18.0"` in
both places, because earlier versions refuse the manifest. Extensions that use
nothing new keep their own minimum.
The [device authorization design](../design/oauth-device-code-dpop-30.md)
describes the configuration and credential handling.

Official extensions live in the official marketplace monorepo
`ken-jo/agent-marketplace` under `plugins/<name>/source/` (hello-world,
local-indexer, meeting); their `src/hostPlugin.ts` files are the
current HostApi usage references. A new extension starts from
`templates/extension/` in that repository. The former per-plugin
repositories and the plugin template repository are archived.

The manifest should include:

- stable extension id;
- display name and version;
- exactly one way to produce its process, `entry` or `process` (below), and
  optional UI declarations;
- pure MCP `Tool[]` objects with colocated input schemas;
- required capabilities;
- settings schema if configurable;
- `requires.minAppVersion`, which a marketplace install requires.

Every extension, JavaScript or `process`, declares `requires.hostProtocol`
(a positive integer written as a string). The host refuses an absent or unserved
version with `incompatible-host-protocol` before activation. A declared minimum
app version cannot make a protocol-3 host serve protocol 5. The extension declares
its actual minimum app version independently of protocol negotiation.

`tools[]` is the only callable surface. The retired `uiTool`, `uiTools`,
`uiAction`, `uiActions`, top-level `operationGovernance`, and top-level
`appAllowed` shapes are rejected. App/model visibility belongs on each Tool at
`_meta.ui.visibility`; operation restrictions belong on the same Tool at
`_meta["ai.agent-connector.ave/operationPolicy"]`.

Manifest-governed operations do not dispatch PreToolUse, PostToolUse,
PostToolUseFailure, or PermissionDenied extension hooks. Their external state
boundary is the Host-owned operation policy, stable account serialization
scope, final audit, and read/write receipt flow; arbitrary hook commands cannot
participate in that proof.

`keywords[]` is retired and schema-rejected. Model guidance belongs in
extension-owned instruction bundles declared by `manifest.skills`; callable
behavior remains in typed `tools[]`. Skills can guide the model to the relevant
Tool, while the Host's bounded tool catalog and `tool_search` control schema
exposure. The Host does not dispatch or silently preload Tools from keywords.

### `entry` or `process`

An extension declares exactly one of two keys under `extensions["ai.agent-connector.ave"]`.
A manifest with both, or with neither, is rejected.

```jsonc
"entry": "dist/hostPlugin.js"                        // a JS module the host's own runtime loads
"process": {                                         // a program that speaks the extension protocol itself
  "command": "./bin/plugin",
  "args": ["--stdio", "${PLUGIN_ROOT}/vendor"],
  "env": { "PLUGIN_LOG_LEVEL": "info", "PLUGIN_STATE_DIR": "${PLUGIN_DATA}/state" }
}
```

A `process` extension is a program in any language. It reads and writes the
JSON-RPC channel that `schemas/plugin-host-protocol/5/protocol.schema.json`
describes on its own stdin and stdout, starting with `ai.agent-connector.ave/instance/construct`,
whose `entryPath` is the resolved absolute path of `command`. Its rules:

- `command` is a path inside the package, written `./…` or `${PLUGIN_ROOT}/…`,
  naming a regular file. A bare program name (`python`, `node`) is rejected,
  because an extension gets no `PATH` search; so are an absolute path, `..`
  and `=`. Ship the interpreter's launcher in the package, or a script with a
  shebang.
- `args` and `env` values may use two placeholders. `${PLUGIN_ROOT}/…` must
  name a file or directory the package contains, and must not leave the
  package through a symlink. `${PLUGIN_DATA}` and `${PLUGIN_DATA}/…` stay inside
  the extension's data directory, whose leaf may not exist yet, and may not
  pass through a symlink there, even one that points inside it. The data
  directory's parents are host paths and are resolved, links included, but the
  data directory itself must be the real directory Ave created: the extension
  cannot remove or rename it, and one replaced by a link is refused.
  Any other `${…}` is rejected, and so is an argument that looks like a path
  but uses neither placeholder: name it through one of them. Any other `env`
  value is passed to the program as an opaque literal.
- `env` names may not be ones the host reserves, in any letter case:
  `PLUGIN_ROOT` and `PLUGIN_DATA`, which the host sets to the real paths of the
  package and the data directory; loader and interpreter variables such as
  `PATH`, `HOME`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`,
  `BASH_ENV`, `PYTHONPATH`; and launcher, proxy and trust-store prefixes such as
  `NODE_`, `PYTHON`, `UV_`, `PIP_`, `HTTPS_PROXY` and `SSL_CERT_`. Set such a
  variable from your own launcher inside the process instead. The program
  starts from the host's minimal environment, not the user's.
- For Ave 0.15.0 and later, declare `requires.hostProtocol: "5"` and the
  earliest app version providing the features you use. Process entry was
  introduced in 0.13.0, and protocol 5 first shipped with Ave 0.15.0.

Three refusals apply to a `process` extension, each with what to do:

- `process-entry-requires-pinned-artifact`: the extension is installed and run
  only from a marketplace release or archive pinned by its sha256 hash. A
  direct or local development install of one is refused at install, and so is
  a marketplace version that would come from the package's git tree. An
  installed copy without that pin is refused when it starts: remove it, then
  install it from a marketplace that pins its release.
- `MANIFEST_MISMATCH` at a marketplace install: the package's
  `ave-package.json` does not publish the extension the way a `process` entry
  requires. Its `platforms` must be listed without `win32`, its `artifact` must
  pin a `release` or an `archive` by `sha256` and declare no `tree`, and its
  `minAppVersion` must be `0.15.0` or newer for protocol 5 (above the
  `process` floor of `0.13.0`). The message names the field; the
  marketplace's owner fixes it.
- `process-entry-unconfined`: the program runs only inside the OS Tool Sandbox
  on macOS or Linux. With extension confinement off, the host refuses to
  start the program. Windows currently refuses `process` entries.

## HostApi Boundaries

Extension code receives a host bridge. It must use that bridge for operations such
as:

- reading declared preferences;
- opening approved auth windows;
- calling host methods;
- requesting tool execution;
- subscribing to allowed events;
- attaching declared MCP Apps views to host surfaces.

The caller extension identity is bound by the host factory. Extensions must not pass
or spoof another extension id.

A JavaScript extension reaches the bridge through the `PluginHostApi` object it is
handed. Underneath, each member is a JSON-RPC `ai.agent-connector.ave/host/*` request on the
extension's own stdio, and `schemas/plugin-host-protocol/5/protocol.schema.json`
(protocol `5`, the current build contract) describes every method, notification
and error code of that channel. The file is generated from the host's own sources
at each app release, so it describes what the host actually serves. To validate a frame, compile a method's `params`,
`result`, `errors` or `events` sub-schema (for example
`#/$defs/methods/ave~1host~1storage~1read/params`), not the method entry, which
groups them under names that are not JSON Schema keywords; with Ajv, set
`allowUnionTypes: true`, because a field that takes more than one type (a
request id, a nullable value) is a type array. JavaScript `entry` plugins use the
reference runtime. Admitted `process` plugins speak the same protocol over their
executable’s stdio.

Authors implementing their own transport use the JSON schema directly. The host
does not maintain a generated TypeScript protocol client.

The JavaScript reference runtime exposes `process.stdin` as a read-only event
view. Use `on` or `once` to observe `data` (a copy of each received chunk) or
`end` (host input closed), and `off` to remove a listener. Use `end` for brief
local cleanup. The view has no writable side or file descriptor. The reference
runtime reserves its protocol stream for the host bridge. Direct fd 0 access is
unsupported. It is inert on ordinary reference launches. The native container
provides its host pipe on fd 0, so use the event view there as well.

### Loopback OAuth with PKCE

**Available in Ave 0.15.0 with protocol 5.** The example below targets that
contract. Declare `requires.hostProtocol: "5"` and
`requires.minAppVersion: "0.15.0"`. Protocol-3 packages cannot activate in Ave
0.15.0; older protocol-3 hosts cannot activate protocol-5 packages.

The host owns the redirect listener and its state. `authRedirect.open()` returns
`{ handle, redirectUri, state }`; send that state unchanged, alongside a fresh
PKCE `S256` challenge. Do not mint or encode another state in its place. Public
clients must use PKCE ([RFC 9700 §2.1.1](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1.1));
use the host state as well to prevent
[PKCE downgrade (§4.8)](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.8).
Keep the verifier in the plugin's memory for this attempt and send it only to the
token endpoint when exchanging the validated code.

```ts
import { createHash, randomBytes } from "node:crypto";

const { handle, redirectUri, state } = await api.authRedirect.open();
try {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  // authorizationUrl already contains the provider's client_id, scope and response_type=code.
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("code_challenge", challenge);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  await api.openExternalUrl(authorizationUrl.href);
  const callback = await api.authRedirect.wait({ handle });
  if (callback.error !== undefined || !callback.code) throw new Error("Authorization failed");
  // Exchange callback.code through api.hostFetch with redirect_uri and code_verifier=verifier.
} finally {
  await api.authRedirect.close({ handle });
}
```

The host accepts only its exact path and a single matching state, compared in
constant time using fixed-size digests. Wrong or missing state gets a 4xx without
settling the waiter. The first valid callback consumes the state; replays fail.
`wait()` returns validated parameters, including provider `error` fields, or
rejects on timeout or close. An error response must be handled before any code
exchange. A later `wait()` reads the same validated result, never a new callback.

For the loopback OAuth contract introduced in `v0.15.0`, re-vendor the public
types, manifest schema, protocol schema and worker control schema from an
appropriate app tag. Declare `hostProtocol: "5"` and the feature’s minimum app
version in the manifest and package descriptor, and update each
OAuth library adapter to use the host's state. If a library owns state, use its
supported state option, or exchange the host-validated code directly with the
same attempt's PKCE verifier; never disable host validation.
Protocol-3 packages fail before activation on the protocol-5 build and require
an updated package; released protocol-3 hosts continue to require the old contract.

### Delegated workers

**Available in Ave 0.15.0 with protocol 5.** A worker
started with `api.spawnWorker` talks to its plugin over its own stdin, stdout and
stderr; there is no socket, port or `udsArgName`. Declare one `control` mode:

- `"output-only-v1"` for a command whose stdout is text you read with `onStdout`.
- `"stdio-control-v1"` for a long-lived worker you send requests to. Its stdout
  carries only newline-delimited JSON-RPC 2.0 frames, so it must log to stderr.
  Answer the host's `$/ai.agent-connector.ave/hello` first, exit on stdin EOF or `$/ai.agent-connector.ave/shutdown`,
  and stay within the 16 MiB frame limit and 64 outstanding requests per direction.
  The frame schema is `schemas/worker-stdio-control/1/worker-control.schema.json`
  (`docs/design/plugin-hostapi-protocol.md` §3.3.2).

```ts
const worker = await api.spawnWorker({
  workerId: "indexer",
  command: pythonPath,
  args: ["-u", "worker.py"],
  control: "stdio-control-v1",
  // The host creates ~/.ave/plugins/<id>/workers/indexer/ for this worker and names it in AVE_WORKER_STATE_DIR.
  stateDirectory: true,
});
// The worker has no network of its own: it asks the plugin, which fetches under its own declarations.
worker.onRequest(async (method, params) => {
  if (method !== "egress_fetch") throw new Error(`unknown worker request ${method}`);
  const response = await api.hostFetch((params as { url: string }).url);
  return { status: response.status, body: await response.text() };
});
worker.onExit(({ reason }) => {
  // "exited", "stopped", "control-violation" or "output-overflow". Pending calls
  // already rejected with worker-incarnation-ended; nothing is replayed. Start a
  // new worker if you still need one.
});
const status = await worker.request("index_status", { scope: "all" });
```

For a string `command`, use an absolute path or a program name on `PATH`.
A confined worker can also set `command` to `{ dependency: "encoder", executable: "split" }`.
Declare `encoder` in `runtimeDependencies` and map the key `split` to its relative executable
path in the platform artifact. On macOS, Linux and Windows the host records the
tree digest at install and resolves the command from your plugin's committed
receipt. The confined worker gets read-only access to that sealed root. Immediately
before launch the host rechecks the SHA-256 digest of the entire tree,
including the executable and sibling files, then runs the reviewed path.
A mismatch returns `dependency-seal-mismatch` without exposing a host path. Tell the user to reinstall the extension.
Reinstall the plugin to recover. A missing seal or unknown key fails the call.
The host never searches for a substitute program or retries outside confinement.

To collect a finished output, request `stateDirectory: true` and have the worker write a single
regular file directly there. After the worker closes it, call
`await api.publishWorkerOutput("segments/part.bin", "indexer", "part.bin")`.
This publishes up to 64 MiB into the existing `data/segments/` directory by atomic replacement.
The host copies from the verified file handle and leaves the source in worker state.
The worker retains read-only access to data and writes only to its state directory.
Use the protocol capability list to check availability.

`spawnWorker` resolves only after the hello. A worker that writes anything else
first, answers wrongly or never answers is stopped and the call rejects with
`worker-control-failed`. Reusing the `workerId` of a worker that is still running or
stopping rejects with `worker-already-running`. A worker whose `env` names a variable
the host keeps for the launch (`PATH` everywhere, `SYSTEMROOT`, `WINDIR` and `SYSTEMDRIVE` on Windows) cannot start,
and in a container neither can one that asks for its plugin's `data/` as a write root, for anything inside it, or
for a folder above one of the plugin's own paths: the call rejects with `worker-not-launchable`, before the user is asked. Its message is written for the user, and a
retry changes nothing. A worker's state directory is a sibling of your `data/`
directory: your plugin process cannot write it, and a worker that kept its state in
`data/` must rebuild it in the state directory.

On Windows, a worker or local tool server whose read is waiting on standard input can block while it loads some
native libraries: a C runtime call on descriptor 0 waits for that read, so the first answer comes only when another
request arrives. Before loading anything, duplicate descriptor 0, read requests from the copy, and point descriptor 0
at the null device.

## UI Extensions

Extension UI is a served MCP Apps HTML resource. Declare a `ui://` resource,
serve it through `readUiResource`, and use the standard View SDK for tool calls,
messages, sizing, links and host context. See
[Authoring an MCP App](./mcp-app-authoring.md) for the resource and security
contract, app-only long polling, clipboard permissions and staged messages.

The retired `embedded-module` and `embedded-page` kinds are rejected with an
explicit manifest error. There is no module mount function or `avePlugin`
view bridge and no compatibility path for previously released plugin UIs.
Republish the plugin against the protocol-5 contract for Ave 0.15.0 before
loading it, with `requires.minAppVersion: "0.15.0"`.

### Panel Width

The host gives the panel the full width of the main pane and does not cap it,
so the extension owns its own measure. The rules — cap with `max-width` and never
a fixed `width`, the 448px floor, the width tiers, and wide content scrolling
inside its own container — live in [`DESIGN.md`](../DESIGN.md) under
*Extension surfaces* and *Responsive behavior*. That document is the source of
truth; this guide does not restate the numbers.

Sidebar and floating placements use the same MCP Apps view contract as in-chat
cards. Placement is host-owned; it does not grant a second privileged bridge.
Read theme variables from MCP Apps host context rather than subscribing to a
private theme event.

## Tool Extensions

Extension tools are normalized into the host tool registry. A tool definition must
provide:

- name;
- description;
- input schema;
- `_meta.ui.visibility` when the SEP-1865 dual-surface default is not intended;
- `_meta["ai.agent-connector.ave/pathFields"]` where file access is possible;
- execution handler;
- required capabilities.

Write `handlers` as a plain object whose tools are its own function properties.
The host binds only own keys, so a handler inherited through a prototype — a
class instance's method, say — counts as missing, and its tool stays disabled.

The Host classifies risk for each invocation. An extension cannot assign its own
permission category or lower a Host verdict. Tools are executed only after
permission resolution; the extension runtime does not own the approval gate.

## Settings

Extensions may expose a settings schema. The renderer displays settings through the
host settings UI and persists values through host storage. Secret values should
use secret fields and should not be copied into logs, audit output, or docs.

## Marketplace And Installation

Extensions are published through git marketplaces
([Publishing To A Git Marketplace](./marketplace-publishing.md)). An install
stages the pinned artifact (release, archive or tree), checks the staged
`plugin.json` against the package descriptor, and refuses a manifest that
declares the retired `installPolicy` or `publisher` fields. An installed
manifest that still carries them loads with one warning; its next update
replaces it.

No extension protects itself. Only the machine's system policy file can keep a
extension installed: a `marketplaces.requiredInstalls` entry locks the extension
installed from the source it names against uninstall and disable, and updates
it at boot.

Host secrets beyond the extension's own namespace come only from the app's
`HOST_SECRET_GRANTS` table (`src/plugins/secret-access/grants.ts`): an official
extension installed from the artifact its snapshot pins, reading an LLM key its
manifest declares in `hostSecrets.read` for the active vendor. Provider-preset
keys are not in the table, and a local development install never qualifies.

[Run a linked build in Extension Studio](./local-plugin-development.md#run-a-linked-build)
while authoring. To test the marketplace path, serve a repository to a development build
([Testing A Marketplace Locally](./local-marketplace-testing.md)).

## Auth Windows

Extensions that need interactive login should use the host auth-window service.
The host creates the partition, collects cookies or tokens according to policy,
and clears the partition when requested. Extensions must not embed arbitrary auth
flows in renderer code.

### Sign-in compatibility limits

Native WebAuthn credential prompts bypass the window's permission handlers.
Ave does not install a `configureWebAuthn` or account-selection handler, so
macOS platform passkeys and discoverable-credential pickers may not work in
the sign-in window. Try a security key, a phone passkey, or another sign-in
method offered by the site.

Scripted OTP **Paste** buttons that use `navigator.clipboard.readText` are
blocked because the sign-in window denies `clipboard-read`. Paste the code
with **Cmd+V** on macOS or **Ctrl+V** on Windows/Linux instead.

## Testing Checklist

Before publishing or merging an extension change:

- install and load the extension in the app to verify manifest and protocol
  admission, then exercise its tools and lifecycle;
- run tool-schema lint where applicable;
- verify settings schema rendering;
- verify install, update and remove from a local git marketplace;
- verify permission prompts for write, shell, network, and out-of-directory
  reads;
- verify MCP Apps resource rendering, host-context styles and auth remounts;
- verify sidebar messages stage a draft and clipboard read is refused.

## Language Policy

Default extension examples, docs, logs, and visible fallback copy should be English.
Korean extension docs may live in extension-local localization files.
Runtime Korean support should be implemented through locale catalogs or explicit
keyword/intent support, not by making English default docs Korean-only.
