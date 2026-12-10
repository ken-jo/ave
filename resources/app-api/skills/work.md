---
name: work
description: Use when the user asks about Ave's work board or routines: both stay in Ave, and this says where.
---

# Ave app API: Work board and routines

Prefer reads. Run a write only when the user asked for it. A card-gated change blocks until the user answers; tell the user to look at Ave.

## Quick reference

Nothing here runs through the API in this version; the section below says where each change is made in Ave.

## Not available through the API — ask the user to do it in Ave

- `work.list`: Not available from outside in this version: board reads are authorized per owning window. Open the Work board in Ave; plan, stage and run decisions are yours alone.
- `routine.list`: Not available from outside in this version. Open Routines in Ave; schedules are your decisions and are changed only there.
