---
name: permission
description: Use when the user asks which permission mode Ave runs in, or asks you to change it.
---

# Ave app API: Permission mode

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave permission mode
ave permission set-mode <mode>
```

## `ave permission mode`

**read-only** · `permission.mode`

Show the current permission mode.

Read the permission mode the agent runs under in Ave.

Arguments: none.

`data`: `{ mode }`

Example `data`:

```json
{
  "mode": "default"
}
```

## `ave permission set-mode <mode>`

**asks the user in Ave (card)** · `permission.set-mode`

Change the permission mode. Ave asks the user with a card; Allow mode cannot be chosen from outside.

Only when the user asked for a different mode. Ave shows the user a card and waits for their answer. Allow mode is refused from outside Ave, whatever the card says.

Arguments:

- `<mode>`: The mode to switch to.

`data`: `{ ok: true, mode, notice? }` with the applied mode and, when Ave adds one, a notice to pass on; a mode Ave refuses comes back as `{ ok: false, error, message }`.

Example `data`:

```json
{
  "ok": true,
  "mode": "strict"
}
```

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.
