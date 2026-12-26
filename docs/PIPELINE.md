# Data pipeline: jobs, caches and downloads

Moved out of `../AGENTS.md`. Open it when changing a pipeline step, a schedule, the downloader or a cache.

## Jobs of the reference deployment (UTC, read from the scheduler on 23/12/2026)
| Job | Schedule | Script | Lock |
|---|---|---|---|
| Daily refresh | `25 6 * * *` | `scripts/daily.mjs` | shared, waits up to 2 h |
| Poll | `*/15 0,6-23 * * *` and `5 1-5 * * *` | `scripts/poll.mjs`: checks whether an archive changed; runs `daily.mjs` if so, otherwise `refresh-amendements` | shared; waits 10 min by day, gives up at once by night |
| "What the text changes" backfill | `40 1-23/2 * * *` | `scripts/backfill-consequences.mjs` | shared, gives up at once |
| Amendment notes backfill | `52 * * * *` | `scripts/backfill-amendements-contexte.mjs --deadline 12` | shared, gives up at once |
| Raster pruning | `20 * * * *` | `scripts/prune-rasters.mjs` (30 days, 500 MB by default) | none |

The lock exists so that two jobs never read bills at the same time. The poll also logs the Assembly's publication delay to
`logs/delais-an.jsonl`.

## What the daily refresh runs, in order
Open data → bill index → members → sitemap → delegations → amendments (a failure does not stop the run) → bill reading (2 at a time) → SVG
cards (3 at a time). Each step has its own time limit in `scripts/daily.mjs`.

## Downloads (`server/data/download.mjs`)
The source host often cuts or stalls a transfer. The download resumes by byte range, tied to the same version of the file; a request that receives
nothing for 30 s is dropped and resumed. After a failure the bytes stay in `<file>.part` with `<file>.part.json`, and the next run continues from
them; after 2 fruitless ranged requests it restarts from zero (the kept bytes stay aside). The whole download has 26 min and its step 30
(`server/data/sources.mjs`): on 26/12 the host served the scrutins archive at 28,5 ko/s, 19 min for the file. Both files are disposable. Two
addresses take turns: the cache-busted one and one keyed to the publication (`versionUrl`, the archive's Last-Modified in the query), which the
host's cache could keep and serve by range (not seen yet). The plain address serves the previous
publication for about six hours: it is only used when the publication date is unknown, after 3 fruitless requests. A copy that is not newer than
ours retires the second address for the run. Every request is written to `logs/telechargements.jsonl` (offset, address, status, bytes, time to the
first byte, cache headers): read it first when a download fails. `Amendements.json.zip` is read by byte range: only the changed entries are fetched.

## Caches in `storage/`
| Folder | Note |
|---|---|
| `cards/` | The SVG is the reference and is never pruned; PNG and WebP are rebuilt on request |
| caches of the "what the text changes" notes | They are the backfill's state: a cached reference is skipped, a failure is retried in the next batch |
| `amendements-contexte/` | One note per amendment. A refusal is an answer and is kept; "not published yet" is asked again after 12 h; notes made under older checks are redone when the checks change |

`SCRUTIN_STORAGE` moves the whole folder (tests use it). `SCRUTIN_SINCE` sets the start of the daily window (default: 1 January).
