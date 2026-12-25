# Tool-Level Deferral (host scope + `tool_search`)

> Status: current Host contract. Rooted in
> `docs/architecture/architecture.md` §4.5/§6.4 and
> `docs/development/README.md#tool-loading-policy`.

## Contract

- Natural-language keywords do not activate plugins, select Tools, or preload
  schemas.
- Plugin Skills are instruction bundles declared by `manifest.skills`; they do
  not provide a callable route.
- Callable methods are manifest `Tool` objects. The Host selects the active
  plugin scope and the model discovers deferred Tools through `tool_search`.
- `request_plugin`, explicit host configuration, a user-selected plugin prompt
  (turn-scoped), and carried session scope are the only activation inputs. A
  disabled plugin is removed from model exposure even if it remains loaded for
  settings/auth/UI operations.
- A user-selected plugin prompt is explicit host configuration: when the user
  picks an extension's template prompt in host chrome, main resolves the
  selected template id against the installed templates, binds it to the
  envelope source that template produces (the source only, not the body or
  arguments), and passes the owning plugin id to
  `resolveToolScope()`. The id never comes from prompt text. An unknown,
  mismatched or non-extension template, or a plugin that is not installed,
  enabled and allowed, scopes nothing.
- Scope is not approval. A scoped Tool call still passes the permission
  decision tree (`docs/architecture/permission-decision-tree.md`) unchanged.

## Exposure policy

`resolveToolScope()` computes the active plugin IDs first, applies the
allowed/forced and enabled predicates, then counts model-visible plugin/MCP
Tools.

### Under `EXTENSION_TOOL_TOKEN_LIMIT`

The definitions of all eligible Tools stand in the tool list: active plugin
Tools, in-scope MCP Tools, and builtins without `onDemand`. No discovery round
is needed.

### From `EXTENSION_TOOL_TOKEN_LIMIT` on

The limit counts the tokens of all eligible plugin/MCP definitions together and
is inclusive:

- builtins and meta Tools stay as they were;
- Tool names a fixed list forces stay in the tool list when still in scope;
- all other eligible plugin/MCP Tools have a line in the catalog;
- `tool_search` answers with a definition and `call_tool` passes the call on.
  Neither changes the tool list.

A conversation that holds its extension Tools back keeps doing so. A run that
lacks `tool_search` or `call_tool` holds nothing back.

## State transitions

- A successful `request_plugin` activation adds the plugin to the session scope.
- A user-selected plugin prompt adds its plugin to the current turn only. It is
  excluded from carried plugin scope, so the next turn
  starts without it. A `request_plugin` for the same plugin in that turn
  promotes it to ordinary carried scope.
- Tool names promoted by `tool_search` carry forward only while their owner
  remains in scope and enabled.
- `onPluginDisabled(pluginId)` removes the plugin and its carried Tool names.
- Builtin-inventory questions reset plugin/tool carry-forward so the answer
  cannot be contaminated by a prior plugin turn.
- Headless turns exclude MCP Tools and still honor the same plugin-enabled and
  limit rules.

## Security invariants

- Scope selection never invokes a Tool.
- App-only Tools are absent from model-visible inventory and cannot be promoted.
- A forced Tool name is ignored unless it is currently registered and
  model-visible.
- `tool_search` results are filtered by the same active-plugin/MCP scope used to
  build provider schemas.
- Registry execution authority, app visibility, and model exposure remain
  separate Host-owned decisions.

## Verification

Primary tests:

- `src/engine/__tests__/tool-search-loop.test.ts`
- `src/engine/__tests__/request-plugin.test.ts`
- `src/engine/__tests__/plugin-prompt-turn-scope.test.ts`
- `src/ipc/handlers/__tests__/chat-plugin-prompt-scope.test.ts`
- `src/plugins/runtime/__tests__/tool-visibility-invariant.test.ts`

They cover eager exposure, the inclusive limit, lookup, carry-forward,
disable pruning, app-only exclusion, headless MCP isolation, and turn-only
plugin-prompt scope.
