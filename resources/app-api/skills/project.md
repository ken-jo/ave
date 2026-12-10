---
name: project
description: Use when the user asks you to list, label, pin, archive or remove projects in Ave.
---

# Ave app API: Projects

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave project list
ave project pin <root>
ave project unpin <root>
ave project edit <root> <label...>
ave project unarchive <root>
ave project archive <root>
ave project remove <root>
```

## `ave project list`

**read-only** · `project.list`

List project roots with their label, pin and archive state.

Start here to find a project root before any other project command. Pass the root exactly as printed.

Arguments: none.

`data`: `{ defaultRoot?, projects: [{ root, isDefault, label?, pinned, archived }] }`; `defaultRoot` is left out when no project is the default.

Example `data`:

```json
{
  "defaultRoot": "/home/alice/work",
  "projects": [
    {
      "root": "/home/alice/work",
      "isDefault": true,
      "pinned": false,
      "archived": false
    },
    {
      "root": "/home/alice/site",
      "isDefault": false,
      "label": "Site",
      "pinned": true,
      "archived": false
    }
  ]
}
```

## `ave project pin <root>`

**writes** · `project.pin`

Pin a project in the sidebar (at most 200 pins).

Pin a project so it stays at the top of the sidebar.

Arguments:

- `<root>`: Project root path, as `project list` prints it.

`data`: `{ root, pinned }` as stored.

Example `data`:

```json
{
  "root": "/home/alice/site",
  "pinned": true
}
```

## `ave project unpin <root>`

**writes** · `project.unpin`

Unpin a project.

Remove a project's pin.

Arguments:

- `<root>`: Project root path, as `project list` prints it.

`data`: `{ root, pinned: false }`

Example `data`:

```json
{
  "root": "/home/alice/site",
  "pinned": false
}
```

## `ave project edit <root> <label...>`

**writes** · `project.edit`

Set a project's display label; an empty label clears it.

Set the label Ave shows for a project instead of its folder name. An empty label goes back to the folder name.

Arguments:

- `<root>`: Project root path, as `project list` prints it.
- `<label...>`: The label, at most 60 characters.

`data`: `{ root, label }` as stored.

Example `data`:

```json
{
  "root": "/home/alice/site",
  "label": "Site"
}
```

## `ave project unarchive <root>`

**writes** · `project.unarchive`

Restore an archived project.

Bring an archived project back into the sidebar.

Arguments:

- `<root>`: Project root path, as `project list` prints it.

`data`: `{ root, archived: false }`

Example `data`:

```json
{
  "root": "/home/alice/site",
  "archived": false
}
```

## `ave project archive <root>`

**asks the user in Ave (card)** · `project.archive`

Archive a project. Ave asks the user with a card naming it.

Hides a project from the sidebar. Ave shows the user a card naming the project and waits for their answer.

Arguments:

- `<root>`: Project root path, as `project list` prints it.

`data`: `{ root, archived: true, decisionId }`

Example `data`:

```json
{
  "root": "/home/alice/site",
  "archived": true,
  "decisionId": "d-43"
}
```

## `ave project remove <root>`

**asks the user in Ave (card)** · `project.remove`

Remove a project from Ave (not the default one); files on disk stay. Ave asks the user with a card saying what it ends.

Removes a project from Ave; its files stay on disk. The card tells the user what removing it ends: running turns, granted paths, routines and conversations tied to it. `ended` counts what was ended.

Arguments:

- `<root>`: Project root path, as `project list` prints it.

`data`: `{ root, removed: true, ended: { streamingSessions, pathGrants, routines, detachableSessions }, decisionId }`

Example `data`:

```json
{
  "root": "/home/alice/site",
  "removed": true,
  "ended": {
    "streamingSessions": 0,
    "pathGrants": 1,
    "routines": 0,
    "detachableSessions": 2
  },
  "decisionId": "d-44"
}
```

## Not available through the API — ask the user to do it in Ave

- `project.add`: Use Add project in Ave. Adding a folder widens what Ave may read, so only you can do it.
- `project.reveal`: Use Reveal in Finder / Explorer from the project menu in Ave.
- `project.new-chat`: Use New chat from the project menu in Ave.

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.
