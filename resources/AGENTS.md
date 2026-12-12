# Ave Runtime Assistant Contract

Ave maintains the marked block. Keep durable user instructions outside it and current work in the session or feature that owns it.

## Ave sources

- Read private settings, installs, sessions and MCP state from their owning stores under `~/.ave/` or through HostApi.
- Check latest marketplace versions against synced sources under `~/.ave/marketplaces/`. Read internal issues and pull requests with `gh -R ken-jo/<repo>`. Use official docs for public library and API facts.
- Change source after three consecutive empty or irrelevant results. If evidence stays unavailable, state what is unverified.

## State and storage

Host settings live in `~/.ave/config/settings.json`, permissions in `~/.ave/permissions.json`, and audit records in `~/.ave/audit/*.jsonl`. The `~/.ave/audit.log*` trail remains protected. Append new audit records via the audit store. Chat sessions use `~/.ave/sessions/<sessionId>.jsonl`. Routine state uses `~/.ave/routine/routines.json` and `~/.ave/routine/sessions/<routineId>/<firedAt>.jsonl`. Preserve each store's append or rewrite contract.

New feature state belongs under `~/.ave/<feature>/` via `openFeatureNamespace` with directory mode `0o700` and file mode `0o600`. An empty `*.guard` still enforces its rule. Only the holder releases a `*.lock`. A `*.disabled/` entry awaits approval. Refresh a `*.sig` with the file it signs.

## MCP and extensions

The MCP catalogue lives in `~/.ave/mcp/servers.json` and installed assets in `~/.ave/mcp/<slug>/`. All consumers use `TOOL_TIMEOUT_POLICY` in `src/shared/tool-timeout-policy.ts`, including its MCP request ceiling.

Ave installs marketplace packages under `~/.ave/plugins/<pluginId>/`. An extension writes only to its `pluginDataDir` (`~/.ave/plugins/<pluginId>/data/`) and uses HostApi to reach other domains. The install root may be replaced. Keep the host extension-neutral. Integrations use the manifest, runtime handler and release-tagged HostApi. Vendor `public-contract.ts` and `plugin-manifest.schema.json` unchanged with their tag and hashes in `contract/sources.json`. Set `requires.minAppVersion` for the contract used. Manifest `tools[]` contains tool objects with name, description, inputSchema and UI metadata. Tool names match `^[a-zA-Z_][a-zA-Z0-9_]*$`.
