---
name: usage
description: Use when the user asks how many tokens or how much money Ave has used.
---

# Ave app API: Usage

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

```
ave usage summary [--days <number>]
ave usage range <from> <to>
```

## `ave usage summary [--days <number>]`

**read-only** · `usage.summary`

Token and cost usage over the last days.

Token and cost totals for today, this week and this month, by provider and model, with the conversations that used the most.

Arguments:

- `--days <number>` (optional): Days to cover.

`data`: `today`, `thisWeek` and `thisMonth` totals, with `perVendor`, `perModel`, `trend` and the top conversations; every total has token counts and `cost`.

## `ave usage range <from> <to>`

**read-only** · `usage.range`

Token and cost usage between two dates.

The same totals as `usage summary`, for the days between `from` and `to`.

Arguments:

- `<from>`: First day, YYYY-MM-DD.
- `<to>`: Last day, YYYY-MM-DD.

`data`: The same shape as `usage summary`, for the range.
