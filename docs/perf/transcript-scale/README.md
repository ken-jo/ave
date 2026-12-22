# Transcript scale benchmark

Paste the comparison table into each transcript performance PR. Run both revisions on the same idle host. Use the actual base ref of the change for review. The [recorded baseline](baseline-ba6b9d9d9b.json) preserves the starting point at `ba6b9d9d9b`.

## Run

Use a clean checkout, `bun install --frozen-lockfile`, a recent `node` with `--expose-gc` and `--import tsx`, and a host with `ps -o rss=` and the installed `chrome` channel for `playwright`. The component probe launches a sandboxed headless browser with a disposable profile and a loopback server. It does not launch the desktop app.

From the repository root, the default size is 10 MiB. For a smaller smoke run use `--sizes 1M`.

```sh
bun scripts/perf/bench-transcript-scale.ts --sizes 10M,100M --json
bun scripts/perf/bench-transcript-scale.ts --sizes 10M,100M --compare ba6b9d9d9b
```

For any size of 1 GiB or more, run one benchmark at a time through the validation budget. Start at the repository root and use the parent workspace containing `tools/validation/run-with-budget.mjs`. Adjust `workspace` if the checkout lives elsewhere.

```sh
bench="$PWD/scripts/perf/bench-transcript-scale.ts"
workspace="$PWD/.."
(
  cd "$workspace" || exit 1
  node tools/validation/run-with-budget.mjs transcript-scale -- \
    bun "$bench" --sizes 10M,100M,1G,3G --json
)
```

Add `--compare ba6b9d9d9b` to the same command to collect both revisions. The harness resolves the trusted local ref, creates a detached worktree, installs its frozen dependencies and runs the current probes against that tree's sources and styles. For each size it runs the base first and the current checkout second. It builds the production component bundle separately for each revision. Keep the checkout unchanged until both runs finish.

- `--compare <ref>` prints Markdown. The last column divides base median by head median. Values above 1 mean less time or a smaller quantity on head. Counts like rows also check equivalent work.
- `--compare <ref> --json` writes one object containing `base`, `head` and `markdown` to stdout and the table to stderr. Use `jq -r .markdown` on the saved JSON to recover the table. Without a comparison, stdout contains one run.
- Check each row's `status`. A failed stage has an error instead of timings. A failed open prevents rendering. The independent scan still runs. A dash means the value or ratio is unavailable, including a zero denominator. A measured count of zero is valid.
- Fixtures, responses, build outputs, the isolated home and the detached checkout live in the OS temporary directory and are removed after the run. Keep several GiB free for the largest file and the temporary dependency install. Save only the report.

## What is measured

Each ASCII JSONL turn is exactly 16 KiB. The turn number starts at zero and determines all IDs, times and content. The four rows contain a user request, an assistant tool call, a padded `read_file` result and a short final answer. This workload has no journal, schedule, checkpoint, attachments or duplicate IDs. Most bytes belong to collapsed tool results.

One warm-up precedes seven measured iterations per stage. The nearest-rank p90 of seven samples is the maximum. The harness does not flush file caches. Times are in ms, memory in MiB and `ipcBytes` in bytes.

| Stage | Measurement boundary |
|---|---|
| `scan` | A separate process calls `scanSessionRows` directly. Comparisons use `loadSession` on revisions that predate the scanner. The probe checks every role, ID, timestamp, order and row count. The bounded path also verifies zero whole-file reads, reads of at most 1 MiB and one file's worth of bytes. RSS is the process high-water mark. |
| `open` | From an empty outgoing session, `resetAndResume` performs real restoration and token accounting, then `handleChatSessionHistory` projects the saved history. `openMs` covers both. The high-water RSS is sampled before serializing the reply and can include prior iterations. Heap growth is measured after collection with history and reply retained. `ipcBytes` is the size of `node:v8` serialization of the reply. It excludes transport framing and copies. |
| `renderer` | A fresh 1280 × 720 page receives the reply before timing. `restoreMs` covers `historyToEntries`, `mountMs` covers root creation through synchronous commit, and `fcpMs` runs from restore start through first contentful paint. Every tile must show the expected last answer within 2 CSS px of the bottom. The probe counts DOM elements, reads collected heap via CDP before receipt, after receipt and after mount, and samples the largest renderer RSS every 150 ms through publishing. Short RSS peaks can be missed. |
| `fourTiles` | At 10 MiB the same page also runs with four independent payloads and four 640 × 360 tiles. Scrolling and live updates target the first tile. This measures component cost in a single document. It does not open duplicate sessions or exercise multi-window coordination. |

Scroll moves 240 CSS px per animation frame, 27 times up and 27 down. After discarding four intervals per page, `frameMs` pools 350 intervals and `over25` counts those strictly over 25 ms. Each text and reasoning series appends a new user message, warms up once and measures seven updates per page. The 49 samples per kind cover the reducer through synchronous commit, excluding timer delays and subsequent paint.

The scanner runs offline only. Production search rebuilds, boot, project detach and live open still use the full loader. The baseline fails at 1 GiB and 3 GiB with `ERR_STRING_TOO_LONG`. A successful offline scan alone does not make these sessions openable. The component and main intervals exclude app startup and transport, so adding them cannot establish click-to-visible latency.

## Performance targets by change

These are acceptance targets. Extend the harness as each production path becomes reachable. Keep the fixed comparison workload alongside app-level measurements.

| Change | Target |
|---|---|
| Memoized completed turns | At 100 MiB, text and reasoning publish medians each below 20 ms. Zero unintended remounts. |
| Bounded sequential reader | Scan all 3 GiB in at most 4 s p90, peak RSS at most 384 MiB, zero whole-file strings. |
| Index and cursor | With a valid index, fetch the latest 16 turns at 1 and 3 GiB in at most 50 ms p90. No full rescan on ordinary append. Cold rebuild p90 at most 8 and 24 s respectively. |
| Page delivery | At most 512 KiB per reply. At 1 and 3 GiB, request to renderer store at most 100 ms p90. One source read for four identical requests. |
| View state | Zero lost state or stolen focus in 1,000 forced re-entries. At 100 MiB, at most 10% regression in memoized publish p90. |
| Variable-height rendering | At 100 MiB, publish p90 at most 8 ms. Target median frame interval 16.7 ms, p90 at most 20 ms, under 1% over 25 ms. Corrected anchor error at most 2 CSS px. |
| Paged opening | In a ready app with valid indexes, click to visible tail at most 1.0 and 1.5 s p90 at 1 and 3 GiB. Through first view, at most 2 MiB total IPC, 128 MiB additional single-view heap and 256 MiB additional main RSS. |
| Multiple windows | Four views across two windows visible in at most 3 s p90, total heap growth at most 384 MiB, commit to convergence at most 150 ms p90. Keep one writer. Opening a held session focuses its existing view. |
| Save, schedule, export and search | At 3 GiB, at most 256 MiB extra working memory per consumer, zero whole-file strings and no search or output differences. |
| Resume | With a valid last summary and small follow-up context, readiness p90 at most 10 and 30 s at 1 and 3 GiB. No unverified truncation or differences in requests, tokens or permissions. |

For app acceptance, collect at least 30 trials for p90 and at least 30 seconds of 60 Hz scrolling including reversals and page boundaries. Separate indexed and unindexed opens, startup and ready-app runs, and visible tail and resume readiness. Compare against the same empty window and view count, recording per-process RSS and heap before and after collection.
