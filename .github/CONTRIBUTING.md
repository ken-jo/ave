# Contributing to Ave

Thanks for your interest. Ave is an Electron-based personal AI assistant
desktop app. Contributions of all sizes are welcome — bug reports, small
fixes, new plugins, architecture proposals.

## Language

Contributions are welcome in any language. Issues, pull request descriptions,
review comments, design notes, and questions do not need to be written in
English or Korean to be accepted.

Use the language that lets you explain the problem clearly. Maintainers may add
short translations or ask follow-up questions when shared context is needed, but
language should not be a barrier to participation.

## Development setup

```bash
# Prerequisites: Node.js >= 22.12 and bun (https://bun.sh)
git clone https://github.com/ken-jo/ave.git
cd ave
bun install            # uv binary fetch + protocol/hook install (no native rebuild)
bun run build          # TypeScript + esbuild renderer + Tailwind
bun run start          # build + Electron launch
```

Standalone Node.js is required even though `bun` is the script runner —
Electron's embedded Node is not on `PATH`, and the `postinstall` +
`scripts/run-electron.mjs` invoke the system `node` binary directly.

## Testing

```bash
bun run test:vitest -- run path/to/affected.test.ts  # targeted tests while iterating
bun run test:ui-e2e path/to/flow.spec.ts # changed UI flow only
```

The Vitest wrapper runs through Electron's Node mode so tests and the desktop
runtime use the same native-module ABI. Do not rebuild `better-sqlite3` for
standalone Node in place; that would replace the binary used by Electron.
Direct `bunx vitest` and `bun test` invocations fail fast by design; use the
canonical wrapper command above for both full and targeted tests.

Use the smallest affected checks while iterating. The pre-push hook is fast
and runs static checks only: ref and checkout guards, document safety, the
retired-name and Biome gates, and, unless the push only changes documentation
nothing consumes, the typecheck gate, the duplicate-helper scan,
`check:i18n-catalog` when a locale catalog changes and a frozen-lockfile dry
run when the manifest or lockfile changes. It
runs no Vitest and no build; pull request CI runs the tests (see below), so do
not skip the hook to save time. A new sub-branch is measured from the closest
live tip of the default or an `integration/*` branch, and a non-fast-forward
push also from the remote commit it replaces.
`node scripts/hooks/run-local-checks.mjs` (manual stage) runs typecheck, the
full suite, the build and gate-core locally. Register
documents read by native or non-Node processes, or through `openAsBlob`, in
`scripts/hooks/documentation-references.json`; the read guard cannot see them.
CI's build job keeps typecheck, the test-typecheck ratchet and the build for
every non-documentation run, and plans the Vitest run once; the Vitest shard
jobs run that plan and the required `build-and-test` check aggregates them and
runs the hygiene gates. `scripts/run-ci-suite.mjs` owns test selection:
a test-only diff (collected Vitest files and fixture assets only) on every PR
base runs changed tests, fixture readers, triggered locks and the
must-run set, never the full suite. Deleted tests drop. Test helper and setup
modules, the Vitest config, `config/`, `scripts/` (the selection itself) and
`.github/` are never test-only: they run the full suite on every base except
`integration/*`, whose full run is the category merge. Failed test-only
discovery fails CI. A benchmark added or changed under `scripts/perf/` runs only
the suites that name that directory, beside whatever the other changed files
select; a suite that opens a benchmark without naming the directory fails.
A non-test-only category PR (`integration/*` into `main`) runs the full suite.
Other non-integration PRs fall back to full on uncertainty. Integration-base
PRs retain the best traced selection, including uncertainty and wide fan-out;
an unresolved merge-commit diff fails CI. Pushes to main, release tags, nightly schedules and
manual dispatches run the full suite. Coverage is
periodic: instrumentation and the global thresholds (`check:test-coverage`)
run only on the nightly schedule and a manual dispatch. Every other run, full
or affected, skips coverage. A change that lowers coverage turns the next
nightly run on `main` red. Do not duplicate
the trio around a successful push. If a check fails, fix it and rerun
only the failed or invalidated checks before pushing again. No CI workflow and no release
gate runs Playwright. The suite (`bun run test:ui-e2e`) is local and self-contained:
it seeds only fixture plugins from `test/fixtures` and reads nothing outside this
repository. UI changes require the targeted local flow check above. Never
bypass hooks with `--no-verify` or a hook-skip environment variable.

For every update that pushes a commit, check out that exact commit before
pushing and keep the tracked working tree and index clean. The hook checks
this before and after validation, and refuses a different commit with
checkout instructions. Push different commits separately. Deletion-only
updates skip code checks because they push no commit tree.
An annotated tag is pushed by checking out its commit
(`git checkout --detach <tag>^{commit}`) and pushing the tag; the hook
validates the peeled commit. A tag that does not peel to a commit is refused.
A complete checkout with no
assume-unchanged or skip-worktree index flags is required for validation.

## Architecture

Read `docs/architecture/architecture.md` (v4 Final) before making non-trivial
changes. The host app is plugin-agnostic — all plugin integration flows
through the `HostApi` interface declared in `src/plugins/types.ts`. Adding
plugin-specific code to the host is not accepted.

Key sections:
- Main-process composition and boot readiness
- Conversation Loop (the traced message lifecycle)
- Memory (`~/.ave/` file-based)
- Tool Governance (tool registry and permissions)
- Extension Runtime (plugins, UI slots, MCP)

Plugin development guide: `docs/guides/plugin-development.md`.

## Branch + PR conventions

- Branch from `main`. Branch names: `feat/<scope>`, `fix/<scope>`,
  `chore/<scope>`, `docs/<scope>`.
- One logical change per PR. Merge with `gh pr merge --merge`; do not squash.
- PR description should explain *why* (motivation) more than *what*
  (the diff already shows what).
- All PRs go through automated CI (typecheck + vitest + lint).
- UI changes require a Playwright e2e check before merge.

## Code style

- TypeScript strict mode. No `any` unless explicitly justified.
- Prefer named exports. No default exports for app code.
- No comments explaining *what* the code does; comments only for *why*
  (hidden constraint, subtle invariant, workaround for a specific
  upstream issue). Well-named identifiers self-document the what.
- Follow the surrounding file's import order and style. The codebase has
  no formal linter rule for ordering — match the neighbors.

## Reporting bugs

Open an issue with:
- Ave version (`Help → About`)
- OS + version (macOS / Windows / Linux)
- Steps to reproduce
- Expected vs actual behavior
- Logs from `~/.ave/audit/` if relevant (redact sensitive data)

## Security vulnerabilities

Do **not** open a public issue for security-sensitive reports. See
[SECURITY.md](./SECURITY.md) for the private disclosure channel.

## Code of conduct

By participating, you agree to abide by the
[Contributor Covenant Code of Conduct](./CODE_OF_CONDUCT.md).

## License

Ave is proprietary software (Copyright (c) 2026 Ken Jo, all rights reserved).
See [LICENSE](../LICENSE); no license is granted without the copyright
holder's written permission.
