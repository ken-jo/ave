# One marketplace source does not stop the rest

Status: proposed, not implemented. The decisions the owner has to make are at
the end. This page extends the
[git marketplace specification](./multi-source-git-marketplace.md), which
describes the behaviour until then. Once this is implemented, its rules move
there (§2.1 and §15.4) and this page is deleted.

**Goal.** A problem inside the local data of one source affects that source
only. A loss that cannot be tied to one source keeps pausing everything, as it
does today.

Words used here: the *ledger* is `packages/ledger.json`, the list of installed
marketplace content. It is *established* when it exists and Ave has written it
for real content, or as a deliberate empty list; it is *absent* when the file is
missing, or when it only records that no content was found at a first start. A
*source folder* is `marketplaces/<source id>/` with `state.json`, `snapshots/`
and, for a git source, `repo.git`.

## Today

Two global effects start from the same check, `proveContentAbsence` in
`src/marketplace/content/ledger.ts`. It answers one yes or no question for the
whole home: is every file under `packages/` and `marketplaces/` accounted for?

1. **Installs pause.** With an absent ledger, a "no" sets `lostInventory`.
   `hasRecoveryHold` is then true, `ContentStore.install` refuses every content
   package, and the settings service hides the selected marketplace providers and
   connections. The reason is sound: a missing list beside unexplained files is a
   loss, not a first start.
2. **Catalogue updates stop.** Before a source publishes a new catalogue, the
   syncer asks which catalogue copies installed packages still need
   (`retainedCommits`, answered by `contentLedgerOrigins`). A "no" makes that
   question fail for every source, **also with an established ledger**. A source
   whose catalogue did not change still syncs; one with a change does not. The
   discovery then counts as failed (`syncAndEnforce` rethrows), so the start
   also skips default and required installs from healthy sources.

`unaccountedSourceEvidence` supplies the part of the answer that comes from
`marketplaces/`. It walks the source folders but returns only a boolean, so the
name of the source is lost there. That is the root cause.

| Found | Ledger absent | Ledger established |
|---|---|---|
| `state.json` damaged, waiting for home review, or missing beside synced data | installs and updates stop | updates stop |
| Unexpected file, or a snapshot with an invalid name, in a source folder | installs and updates stop | updates stop |
| Snapshot of the pinned commit missing, or an unfinished sync decision of the source | installs and updates stop | no global effect |
| Unknown entry directly in `marketplaces/` | installs and updates stop | updates stop |

*Repair* on the source ends both effects, for installs at the latest from the
next start. *Remove* does not: the folder of the
removed source stays until the same check succeeds, the check still counts it,
and the row that offered *Repair* is gone.

## What can be limited to one source

The test is whether the evidence names its source and cannot say anything about
another one.

**Limited to the source:** every row of the table above except the last. The
problem lies inside a real folder (not a link) whose name is a valid source id.
Such a folder holds a catalogue, never a package: installed files are under
`packages/`, and they are checked on their own.

**Stays global, fails closed:**

- a ledger that is damaged, of a newer format, or waiting for home review;
- package files, or a stored Agent Plugin sign-in, that no ledger explains;
- damaged settings, or a selection that resolves to nothing;
- an unknown entry, a link or a file directly in `marketplaces/`, or a
  `marketplaces/` folder that cannot be listed;
- any error during the check that is not tied to one source folder.

**Unchanged, already separate:** an unreadable `sources.json` (only official and
managed sources are served), an unreadable policy, and items held by name.

An installed package that cannot be explained still pauses everything, even if
it probably came from the affected source. Its files do not prove where they
came from.

## Design

### The check names sources

`unaccountedSourceEvidence` returns `{ unattributed: boolean, withheld: Set<sourceId> }`
instead of a boolean. An error while reading one source folder adds that id to
`withheld`; an error outside a source folder sets `unattributed`. An unfinished
sync decision is not evidence about installed content and no longer counts.

Callers choose by what they are about to do:

| Caller | Rule |
|---|---|
| Pause (`lostInventory`, `absentLedgerInventory`), first write of the ledger, clearing a stored pause marker (`contentInventoryAccounted`) | `unattributed` blocks; `withheld` does not |
| `retainedCommits(id)`, used by sync and by source removal | blocks for `unattributed`, or when `id` itself is withheld |
| Everything that deletes package files, plugin data or sign-ins | unchanged: any finding blocks |

The last row costs disk space and nothing else, so it stays strict.

### States of a source

Nothing new is stored. The state is derived from disk at each check.

| State | Entered when | Installs and updates from it | Left by |
|---|---|---|---|
| Usable | its folder is accounted for | yes | |
| Withheld | its folder is not accounted for | none; its files are neither changed nor deleted | *Repair*, or the file is put back |
| Removed, folder kept | *Remove* while its folder cannot be deleted yet | not listed; the id stays reserved | the folder is deleted once the installed lists are readable and name nothing from it |

- Withheld never becomes usable by itself through a sync: an unreadable pin is
  not replaced by a fresh start.
- Packages already installed from a withheld source are treated as today.
- A removed source's folder never pauses anything. Whether it may be deleted is
  answered by the installed lists, not by its own `state.json`.

### Discovery

A failure that belongs to one source becomes that source's sync result, not an
exception. Discovery is then `partial`, which exists today, and default and
required installs from the other sources go on. An unexpected error is still
reported, after the installs that do not depend on it.

## What a person sees

- **Sources:** the affected row shows "Downloaded copy damaged" with *Repair*,
  as today.
- **Packages of that source:** not listed while its catalogue cannot be read, as
  today. If only its other files are unexplained, they stay listed, and an
  install or update answers `SOURCE_LOCAL_DATA_DAMAGED` and points to *Repair*.
- **Everything else** installs and updates. The notice "Ave cannot confirm which
  marketplace content is installed, so marketplace installs are paused" appears
  only for a global pause, so it no longer appears when *Repair* on one source is
  the answer.
- **A required package** of a withheld source stays in the list of unmet
  requirements, as for a source that cannot be reached today.

One text is new: *Repair* must also be offered on the row, with a sentence, when
the catalogue is readable but the folder holds an unexpected file.

## Migration and older versions

- No file format changes and no migration step runs.
- A home paused only by one source is free at the first start. Versions 0.16.0
  to 0.17.1 may have stored a bare pause marker in the settings; the caller
  table lets it be cleared beside a withheld source. A marker that names a package, and
  one beside damaged settings, stay.
- Going back to an older version brings back the older rule for the same files.
  If content was installed in between, the ledger is established, and the older
  version stops catalogue updates but not installs. Nothing is lost.

## Tests

1. The table under *Today*, for an absent, an empty and an established ledger:
   source A has the problem; B installs a package, publishes a changed catalogue,
   and A's files are byte-identical afterwards.
2. Each global case pauses, alone and together with a withheld source.
3. A folder that is a link, or whose name is not a source id, is global.
4. *Repair* and *Remove* of A, each with an absent and an established ledger, over
   two starts; a removed folder is kept while an installed list names it.
5. No deletion of package files, plugin data or sign-ins while any source is
   withheld.
6. Start with A withheld: default and required installs of B happen, discovery is
   `partial`, and a required package of A is listed as unmet.
7. A stored bare marker beside a withheld source is cleared; a named one is not.
8. A home used by this version and then by the previous one.

Existing tests that use a damaged source as the sign of a global loss need
other evidence.

## Decisions for the owner

| # | Question | Recommendation |
|---|---|---|
| 1 | May installs go on beside a withheld source when the ledger is absent? A lost content list could then go unnoticed if every package file is lost too. | Yes. The same loss beside healthy sources already goes unnoticed, so the source's damage adds no real protection. |
| 2 | Does the rule also cover the official and managed sources? | Yes. The evidence is the same; their packages are refused and reported. |
| 3 | What happens to a source folder that no list mentions? | Keep it, do not pause, write one log line. Never delete it without a readable installed list. |
| 4 | Should a withheld source raise its own notice? | No. The row says it; a notice can follow if people miss it. |
| 5 | One change or two? | Two. First `retainedCommits` and discovery, which touch no install rule; then the pause rule. |
