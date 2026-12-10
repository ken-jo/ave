---
name: conversation
description: Use when the user asks you to find, read, rename, pin, archive or delete their Ave conversations, or to send a message to the conversation open in Ave.
---

# Ave app API: Conversations

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave conversation list [--limit <number>] [--before <string>] [--project <string>]
ave conversation show <id>
ave conversation send <text...>
ave conversation rename <id> <title...>
ave conversation mark-read <id>
ave conversation mark-unread <id>
ave conversation pin <id>
ave conversation unpin <id>
ave conversation unarchive <id>
ave conversation archive <id>
ave conversation delete [--with-schedules] <ids...>
```

## `ave conversation list [--limit <number>] [--before <string>] [--project <string>]`

**read-only** · `conversation.list`

List conversations, newest first, with the active conversation id.

Start here to find a conversation id. `current` is the conversation open in Ave. Use `--project` for one project's conversations and `--before` with the oldest time you have to page back.

Arguments:

- `--limit <number>` (optional): At most this many (default 20).
- `--before <string>` (optional): Only conversations updated before this ISO time.
- `--project <string>` (optional): Only this project root.

`data`: `{ current, sessions: [...] }` exactly as the sidebar list returns it.

Example `data`:

```json
{
  "current": "c-2",
  "sessions": [
    {
      "id": "c-2",
      "title": "Release notes",
      "modifiedAt": "2026-12-10T09:30:00.000Z",
      "sessionKind": "main",
      "family": "main"
    }
  ]
}
```

## `ave conversation show <id>`

**read-only** · `conversation.show`

Read one conversation's messages (text only).

Read what was said in a conversation. Only user and assistant text comes back; tool calls and their output stay in Ave.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, title?, messages: [{ role, text, createdAt? }] }`; tool payloads are omitted.

Example `data`:

```json
{
  "id": "c-2",
  "title": "Release notes",
  "messages": [
    {
      "role": "user",
      "text": "Draft the release notes.",
      "createdAt": "2026-12-10T09:28:00.000Z"
    },
    {
      "role": "assistant",
      "text": "Here is a draft.",
      "createdAt": "2026-12-10T09:29:10.000Z"
    }
  ]
}
```

## `ave conversation send <text...>`

**sends a message** · `conversation.send`

Send a message to the active conversation and wait for the turn.

Only when the user asked you to send this message. It goes to the conversation open in Ave and starts an ordinary agent turn there; every tool call in that turn asks for permission in Ave as usual. The command waits for the turn to end; leaving early does not stop it.

Arguments:

- `<text...>`: The message text.

`data`: The finished turn result, or `{ error: "streaming-active" }` while another turn runs.

## `ave conversation rename <id> <title...>`

**writes** · `conversation.rename`

Rename a conversation.

Give a conversation a clearer title when the user asks. The title is stored as Ave normalizes it.

Arguments:

- `<id>`: Conversation id (from `conversation list`).
- `<title...>`: The new title.

`data`: `{ id, title }`

Example `data`:

```json
{
  "id": "c-2",
  "title": "Release notes, December"
}
```

## `ave conversation mark-read <id>`

**writes** · `conversation.mark-read`

Mark a conversation read.

Clear the unread mark on a conversation.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, unread: false }`

Example `data`:

```json
{
  "id": "c-2",
  "unread": false
}
```

## `ave conversation mark-unread <id>`

**writes** · `conversation.mark-unread`

Mark a conversation unread.

Mark a conversation unread so the user sees it again in the sidebar.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, unread: true }`

Example `data`:

```json
{
  "id": "c-2",
  "unread": true
}
```

## `ave conversation pin <id>`

**writes** · `conversation.pin`

Pin a conversation to the top of the sidebar.

Pin a conversation so it stays at the top of the sidebar.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, pinned: true }`

Example `data`:

```json
{
  "id": "c-2",
  "pinned": true
}
```

## `ave conversation unpin <id>`

**writes** · `conversation.unpin`

Unpin a conversation.

Remove a conversation's pin.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, pinned: false }`

Example `data`:

```json
{
  "id": "c-2",
  "pinned": false
}
```

## `ave conversation unarchive <id>`

**writes** · `conversation.unarchive`

Restore an archived conversation.

Bring an archived conversation back into the sidebar.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, archived: false }`

Example `data`:

```json
{
  "id": "c-2",
  "archived": false
}
```

## `ave conversation archive <id>`

**asks the user in Ave (card)** · `conversation.archive`

Archive a conversation. Ave asks the user with a card naming it.

Hides a conversation from the sidebar. Ave shows the user a card naming the conversation; nothing happens until they answer, and a denied or expired card ends the command with `external-mutation-denied`.

Arguments:

- `<id>`: Conversation id (from `conversation list`).

`data`: `{ id, archived: true, decisionId }`

Example `data`:

```json
{
  "id": "c-2",
  "archived": true,
  "decisionId": "d-41"
}
```

## `ave conversation delete [--with-schedules] <ids...>`

**asks the user in Ave (card)** · `conversation.delete`

Delete conversations for good. Ave asks the user with one card naming every one of them.

Deletes conversations for good. One card in Ave names every conversation in the request; nothing is deleted unless the user approves it. Each id gets its own result, so check `ok` per conversation.

Arguments:

- `--with-schedules` (optional): Also delete the schedules linked to them (kept by default).
- `<ids...>`: 1 to 50 distinct conversation ids (from `conversation list`).

`data`: `{ results: [{ id, ok, error? }], decisionId }`

Example `data`:

```json
{
  "results": [
    {
      "id": "c-2",
      "ok": true
    },
    {
      "id": "c-3",
      "ok": false,
      "error": "not-found"
    }
  ],
  "decisionId": "d-42"
}
```

## Not available through the API — ask the user to do it in Ave

- `conversation.open`: Open it from the sidebar in Ave.
- `conversation.open-split`: Use Open in split from the conversation menu in Ave.
- `conversation.copy`: Use Copy from the conversation menu in Ave; `conversation show` returns the text.
- `conversation.share`: Use Share (export) from the conversation menu in Ave; `conversation show` returns the text.
- `conversation.import`: Use Import from the sidebar toolbar in Ave.
- `conversation.select-for-delete`: Select conversations in the Ave sidebar.
- `message.edit`: Edit the message in the Ave conversation; resending needs your keyboard.
- `message.fork`: Use Fork on the message in Ave.
- `message.returnHere`: Use Return here on the message in Ave; it discards later history.

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.
