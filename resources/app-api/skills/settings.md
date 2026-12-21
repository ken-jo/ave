---
name: settings
description: Use when the user asks you to read or change Ave's appearance or chat settings, or the chat model.
---

# Ave app API: Settings

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave settings keys
ave settings get [key]
ave settings set <key> <value>
```

## `ave settings keys`

**read-only** · `settings.keys`

List the settings keys this API can read, and the ones it can change.

Lists which settings the API can read and which it can change. `conditions` says when a conditional key can be changed.

Arguments: none.

`data`: `{ readable: string[], writable: string[], conditions: { <key>: text } }`

Example `data`:

```json
{
  "readable": [
    "appearance.mode",
    "llm.model"
  ],
  "writable": [
    "appearance.mode",
    "llm.model"
  ],
  "conditions": {
    "llm.model": "Only while a separate permission reviewer model is selected."
  }
}
```

## `ave settings get [key]`

**read-only** · `settings.get`

Read one readable setting, or all of them.

Read one setting, or every readable one when no key is given. A key the API does not list is refused with `change-in-app`.

Arguments:

- `<key>` (optional): A key from `settings keys`.

`data`: `{ settings: { <key>: value } }`

Example `data`:

```json
{
  "settings": {
    "appearance.mode": "dark"
  }
}
```

## `ave settings set <key> <value>`

**writes** · `settings.set`

Change one writable setting. Every other setting (security, permissions, credentials, MCP, extensions, memory) is refused, and so is every change on the headless host, which has no Settings pipeline (`unavailable`).

Only when the user asked for the change. It goes through the same checks as the Settings page, and the stored value comes back. A read-only key is refused with `change-in-app` and the place in Ave where the user changes it.

Arguments:

- `<key>`: A writable key from `settings keys`.
- `<value>`: The new value: JSON (`true`, `3`, `"dark"`); on the command line, text that is not JSON is taken as a string (`dark`).

`data`: `{ key, value }` as stored.

Example `data`:

```json
{
  "key": "appearance.mode",
  "value": "dark"
}
```

## Settings keys

Only these keys can be read. Every other setting stays in Ave's Settings.

| Key | Can change | Values | Notes |
|---|---|---|---|
| `appearance.mode` | yes | `system`, `light`, `dark` | Light, dark, or follow the system. |
| `appearance.darkScheme` | yes | `github-dark`, `gruvbox-dark`, `catppuccin-mocha`, `tokyo-night`, `nord` | Colour scheme in dark mode. |
| `appearance.lightScheme` | yes | `github-light`, `catppuccin-latte`, `one-light`, `solarized-light`, `tokyo-night-day` | Colour scheme in light mode. |
| `appearance.language` | yes | `en`, `ko` | Interface language. |
| `appearance.zoomLevel` | yes | an integer from -8 to 8 | Interface zoom step. |
| `chat.processingDisplayLevel` | yes | `tools`, `reasoning`, `full` | How much of a turn's work the conversation shows. |
| `chat.busyEnterMode` | yes | `steer`, `queue` | What Enter does while a turn runs: steer it, or queue the message. |
| `chat.autoCompact` | yes | `true` or `false` | Compact long conversations automatically. |
| `features.automaticSkillMemory` | no | `true` or `false` | Improve skill memory automatically from your own input. Change it in Settings › Chat in Ave; turning it off discards evidence not yet reviewed. |
| `features.memoryRetrievalEmbeddings` | no | `true` or `false` | Recall memories by meaning as well as by words. Change it in Settings › Chat in Ave; it runs the local embedding model in the background. |
| `features.idleMemoryConsolidation` | no | `true` or `false` | Tidy memory while Ave is idle. Change it in Settings › Chat in Ave; it runs background model calls with your memories. |
| `llm.provider` | no | a provider id | The provider the chat uses. Change it in Settings › Model in Ave. |
| `llm.model` | only when allowed | a model Settings › Model offers for the current provider | The model the chat uses on its current provider. Only while a separate permission reviewer model is selected in Settings › Permissions, and only to a model that leaves that reviewer unchanged. Change it in Settings › Model in Ave. |

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.
