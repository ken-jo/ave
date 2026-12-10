---
name: plugin
description: Use when the user asks which extensions are installed in Ave, asks you to turn one off or uninstall it, or asks which skills Ave's own agent can load.
---

# Ave app API: Extensions and agent skills

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave plugin list
ave plugin disable <id>
ave plugin uninstall <id>
ave plugin skills
```

## `ave plugin list`

**read-only** · `plugin.list`

List installed extensions.

Lists the extensions installed in Ave, with their state and the tools they add.

Arguments: none.

`data`: The installed extension cards, as Settings › Extensions shows them.

## `ave plugin disable <id>`

**asks the user in Ave (card)** · `plugin.disable`

Turn off an installed extension. Ave asks the user with a card naming it.

Turns an extension off without removing it. Ave shows the user a card naming the extension. Turning it back on is done in Ave, where enabling asks the user to approve what it may do.

Arguments:

- `<id>`: Extension id (from `plugin list`).

`data`: `{ id, enabled: false, decisionId }`

Example `data`:

```json
{
  "id": "notes",
  "enabled": false,
  "decisionId": "d-45"
}
```

## `ave plugin uninstall <id>`

**asks the user in Ave (card)** · `plugin.uninstall`

Uninstall an extension and remove its data. Ave asks the user with a card naming it.

Removes an extension and its data. Ave shows the user a card naming the extension and waits for their answer.

Arguments:

- `<id>`: Extension id (from `plugin list`).

`data`: `{ id, uninstalled: true, decisionId }`

Example `data`:

```json
{
  "id": "notes",
  "uninstalled": true,
  "decisionId": "d-46"
}
```

## `ave plugin skills`

**read-only** · `plugin.skills`

List the skills Ave's own agent can load in the active project.

Lists the skills Ave's own agent can load in the active project. These are not the API docs; for those, run `ave skills list`.

Arguments: none.

`data`: `{ skills: [{ name, description, source }] }`; `source` is `ave`, `plugin:<id>` or `mcp:<server>`.

Example `data`:

```json
{
  "skills": [
    {
      "name": "release-notes",
      "description": "Draft release notes from merged changes.",
      "source": "ave"
    }
  ]
}
```

## Not available through the API — ask the user to do it in Ave

- `plugin.enable`: Enable it in Settings › Extensions in Ave; enabling asks you to approve what the extension may do.

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.
