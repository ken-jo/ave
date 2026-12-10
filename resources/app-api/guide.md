# Ave app API

The app API lets an agent or script on this computer read and change Ave's own state: conversations, projects, a few settings, the permission mode, extensions and usage. Every command is a row of one table; anything not in it is refused.

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Connect

- Ave must be running with Settings › Remote surfaces › Local API server turned on. The API is off until the user turns it on.
- The `ave` command finds the running Ave by itself. If Ave is not reachable it exits with 3: ask the user to start Ave and turn the server on.
- `ave <domain> <verb> --help` shows one command; `ave guide <topic>` prints a topic's doc; `ave skills list` lists the topics.

## What a command does

| Label | Meaning |
|---|---|
| read-only | Changes nothing; runs at once. |
| writes | A small change the user can undo in Ave (a title, a pin, a label); runs at once. |
| sends a message | Sends a message that starts an agent turn in Ave; that turn's tool calls ask for permission as usual. |
| asks the user in Ave (card) | A risky change. Ave shows the user a card and the command waits for their answer; a denied or expired card does nothing. |
| not available | Refused with `change-in-app` and the place in Ave where the user does it. |

## Say who is asking

Pass `--caller-agent <name>` and `--caller-title <text>` on writes. Ave shows them on approval cards as your own quoted claim, so the user can tell your request apart; they never prove who you are and never approve anything.

## Output

- Success prints `data` as JSON. With `--json` the whole answer is printed: `{"ok":true,"data":...}` or `{"ok":false,"error":"<code>"}`.
- Without `--json`, a refusal prints one line on stderr.
- `--timeout <seconds>` stops waiting; an approval card still open is withdrawn.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The command ran. |
| 1 | Ave refused or failed it. |
| 2 | Usage error: no such command, or a missing or malformed argument. |
| 3 | Ave is not reachable. |
| 4 | No answer: gave up waiting, or the answer was not one Ave sends. |

## Error codes

| Code | Meaning |
|---|---|
| `change-in-app` | Not available through the API; the answer says where in Ave the user does it. |
| `external-mutation-denied` | The user did not approve the card, or it expired. Nothing was changed. |
| `target-changed` | What the card named changed in Ave before the answer; nothing was changed. |
| `invalid-args` | The arguments do not match the command. |
| `command-unknown` | Not a command of this API. |
| `not-found` | No conversation, project or extension with that id. |
| `unavailable` | This Ave cannot run the command now, for example a settings change while Ave runs without its window. |

## MCP server

- `ave mcp` serves the same commands to an MCP client over stdio: add a stdio server whose command is `ave` with the argument `mcp`. `ave mcp --read-only` serves the reads only.
- Each command is a tool named `<domain>_<verb>`, for example `conversation_list`, with the command's arguments plus `claimedAgent` and `claimedTitle`. Commands Ave keeps in the app have no tool.
- A refusal is a tool error with the line the CLI prints and the answer with its error code.
- This guide and each topic are resources: `ave://guide` and `ave://skills/<topic>`.
- A call that waits on an approval card can outlast a client's usual 60-second request timeout. Give `ave mcp` a longer timeout, or send a progress token and reset the timeout on progress: the server reports progress every 10 seconds while it waits. Cancelling the call, or closing the client, withdraws the card.

## Topics

| Topic | When to read it |
|---|---|
| `conversation` | Use when the user asks you to find, read, rename, pin, archive or delete their Ave conversations, or to send a message to the conversation open in Ave. |
| `project` | Use when the user asks you to list, label, pin, archive or remove projects in Ave. |
| `settings` | Use when the user asks you to read or change Ave's appearance or chat settings, or the chat model. |
| `permission` | Use when the user asks which permission mode Ave runs in, or asks you to change it. |
| `plugin` | Use when the user asks which extensions are installed in Ave, asks you to turn one off or uninstall it, or asks which skills Ave's own agent can load. |
| `work` | Use when the user asks about Ave's work board or routines: both stay in Ave, and this says where. |
| `usage` | Use when the user asks how many tokens or how much money Ave has used. |

Run `ave guide <topic>` or `ave skills show <topic>` for one of them.
