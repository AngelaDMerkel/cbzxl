# Architecture

CBZXL is one Node 24 process with native HTTP and SQLite, a sequential async
worker, and browser-native TypeScript. Yauzl and yazl read and write ZIP
archives. The legacy matcher uses @noble/hashes for BLAKE2b and BLAKE3.
ImageMagick prepares and verifies pixels. Libjxl encodes and decodes pages.
The browser bundle has no runtime dependencies.

| Module | Responsibility |
| --- | --- |
| `config.ts`, `files.ts` | Environment validation, path boundaries, file identities, hashes, durable writes. |
| `database.ts`, `schema.sql` | Exclusive ownership, transactions, schema and integrity checks. |
| `library.ts` | Job queue, archive identity/history, review records, totals, dated snapshots. |
| `issues.ts` | Issue selection, retry eligibility and review history. |
| `legacy-fingerprints.ts` | Match Python and Rust ZIP signatures across moves. |
| `archive.ts` | ZIP paths, resource limits, CRC checks, reconstruction and byte verification. |
| `codec.ts` | Supported format adapters, bounded child processes, lossless/colour verification. |
| `worker.ts` | Discovery, policy enforcement, cancellation and orchestration. |
| `schedule.ts`, `recurrence.ts` | Calculate recurring run times for both browser and server and enqueue work with its saved library identity. |
| `transfers.ts` | Durable filesystem publication and interrupted-transfer recovery. |
| `http.ts`, `cli.ts` | Validated API, static assets, authentication, lifecycle. |
| `migrate.ts`, `migration-cli.ts` | Legacy schema adapters and one-shot migration. |
| `web/` | Centered overview, accessible dialogs, settings and SVG trend charts. |

## Conversion and recovery

Discovery enumerates the library, then checks file identities and computes
SHA-256 for new or changed files. The worker inspects up to four archives
at a time, bounded by the CPU thread limit. It applies each batch in path
order in a short transaction after all file reads have settled. Conversion
and publication still run one archive at a time.

During discovery and indexing, `GET /api/overview` includes
`progress.scan` with the number of directories visited, archives found,
entries indexed and blocked or deferred paths (`directories`, `found`,
`indexed`, `skipped`). Count both indexed and skipped paths for progress.
The total found can grow during discovery. At conversion, the worker removes `scan` and
resets `startedAt` so the throughput estimate excludes time spent indexing.

Extraction uses flat temporary names inside a private workspace. The reader
checks each ZIP entry's size and CRC and rejects unsafe paths, duplicates and
special files.

Lossless JPEG conversion must reconstruct the original JPEG bytes exactly.
Other lossless conversions must reproduce the oriented 16-bit RGBA pixels and
ICC profile. CBZXL checks the prepared TIFF/BMP pixels before encoding and
requires the decoder to write a fresh file at a separate path. Lossy output
must decode and pass the dimension, orientation and colour profile checks.
Each converted page and the rebuilt archive must be smaller. Existing JPEG XL
and unsupported entries never go to the encoder.

### Publishing and recovering an archive

1. CBZXL copies verified output to a hidden staging file beside its destination,
   syncs it and verifies its hash. A SQLite transfer record reserves the
   destination and stores the source and staging identities, both hashes,
   the intended result and page history.
2. Both routes use a private, recorded directory beside the source to hold
   the original. The worker checks the displaced file's identity and hash.
   A same-filesystem move publishes the complete staged file. Linux uses
   GNU `mv -nT`. Native macOS uses `renamex_np` with `RENAME_EXCL`.
   The worker checks that the move consumed staging and that the destination
   is the expected file. This protocol does not require hard links.

   - **In place.** The worker moves the original to private storage, then
     moves the staged output into place. The archive name is briefly absent
     while CBZXL verifies the displaced original. A file arriving at that
     name prevents publication and survives the conflict.
   - **Converted or quarantine directory.** CBZXL publishes the output first.
     It syncs and verifies the destination and checks it again after hashing
     the source, before moving the original. The source and destination can
     reside on separate filesystems.

3. The worker syncs the destination file and its parent directories through
   the configured root on every publication or recovery. It verifies the
   published file and commits history, counters and the transfer's
   `committed` state together. The worker keeps the original open until it
   checks the destination after cleanup. If it detects a concurrent upload
   at that point, it recovers the old bytes to private storage for review.
   If cleanup stops, the next recovery resumes without counting the result again.

Startup and each run retry pending transfers. Unexpected files, changed
identities, unavailable roots or sync failures can block a transfer. CBZXL
records an issue and excludes both paths from new work. Preserve the database
and hidden `.cbzxl-*` files and directories while resolving a conflict.
The scratch cleanup at startup removes only marked application workspaces.

## Durable evidence

Accepted lossy or uncertain history is a separate archive protection state.
After discovery, matching fingerprints share the strongest recorded protection
before conversion starts. A new path matching an unresolved, same-library
import by size alone stays protected as uncertain if no usable signature
exists. This can conservatively block an unrelated book of the same size.
Two new duplicates alone do not establish uncertain history.
Policy changes and review notes do not reset it. Replaced path generations
inherit conservative protection. Failed attempts and rejected candidates do not
establish accepted lossy history. The initial UI deliberately has no override
for this protection.

Issues accumulate until explicitly reviewed with a note. A successful retry
does not dismiss them. Imported reviews are historical context and require a new
review. New review and reopen events retain every note. Incomplete scans
do not publish snapshots. Daily aggregation picks the last measured time in UTC.

## API

All `/api/` endpoints require `Authorization: Bearer TOKEN` when configured.
Mutations require JSON and `X-CBZXL-Request: 1`. Cross-origin requests are
rejected. Lists accept `limit` (1–200) and `offset`.

| Method/path | Purpose |
| --- | --- |
| `GET /health` | Worker readiness, HTTP 503 on a stalled queue or shutdown. |
| `GET /live` | HTTP process liveness. |
| `GET /api/overview` | Current/previous run, queue length, library totals and a lightweight `issueRevision` change indicator. |
| `GET /api/trends?days=90` | Genuine daily size/savings/format points. |
| `GET /api/settings`, `PATCH /api/settings` | Read configuration or update name, enabled state and effort. Both return the library settings and a `scheduleState` snapshot. |
| `GET /api/schedule`, `PUT /api/schedule` | Read or replace the active library's [recurring schedule](configuration.md#scheduling-runs). Both return `{version, schedule, nextRun, error}`. |
| `POST /api/runs` | Enqueue `{policy:{mode,effort,distance,threads?},scope,archiveId?}`. Defaults to lossless changed-source processing. |
| `GET /api/runs`, `GET /api/runs/:id` | Run history and paginated archive results. |
| `POST /api/runs/:id/cancel` | Cancel pending work or stop active encoding safely. |
| `GET /api/issues?state=needs_review` | Accumulated review list, optionally filtered by `kind`. Use `reviewed` for past decisions or `all` for both. |
| `POST /api/issues/batch` | Retry, review or reopen a [selection of issues](#batch-issue-actions). |
| `GET /api/issues/:id` | Review item, its version and paginated decision history. |
| `PATCH /api/issues/:id` | Set `reviewed`/`needs_review` with a required `note`; never changes protection. |
| `GET /api/archives/:id` | Archive evidence, paginated result and page history. |

Add a format at the codec boundary, an independent feature module at the HTTP
boundary, or a new schema migration at the database boundary. Keep publication
and permanent protection rules shared rather than duplicating them in routes or
UI handlers.

### Concurrent edits

Library settings, schedules and individual review items each have a separate
`version`. The browser sends the version it read with each PATCH or PUT.
If the stored record changed before submission, the server returns HTTP 409
without waking the queue, changing the schedule or writing a review event.
Older API clients can omit the version for unconditional updates.

The editor refreshes untouched forms and keeps local drafts separate from
incoming snapshots. A scheduler tick updates the next occurrence without
invalidating a draft. New saves and pauses caused by a changed library root
invalidate earlier schedule versions.

### Batch issue actions

Fetch `GET /api/issues?state=needs_review&kind=processing_failed` to select
one failure type. Omit `kind` for all causes. The response contains `items`,
`total`, library-wide state totals in `counts`, counts by type in `kinds`,
a `version` for the matching set and
`retryable`, the number of distinct eligible archives. Each item also has
a boolean `retryable` flag, `pendingRetry`, `pendingTransfer` and the
number of matching open issues on its eligible archive in `retryableIssues`.
An outstanding transfer takes precedence over an earlier conversion result.

The server caches one filter summary per exclusive SQLite connection.
Pages share the summary while the database is unchanged. Each page
looks up duplicate counts only for archives it displays. The cache is
bypassed inside transactions, and a write invalidates it even if the
transaction rolls back. A fresh summary recomputes the selection version
from the matching issues and eligible archive identities.

Send the same state, optional kind and returned version to
`POST /api/issues/batch`. Choose either `ids` (a nonempty list of issue
IDs) or `"all": true` for every match across pages. With `all`, send
`excludeIds` to omit specific matching issues. Changing the set of
eligible archives or issues invalidates the version. HTTP 409 asks the
client to reload the selection before acting.

```json
{
  "action": "retry",
  "state": "needs_review",
  "kind": "processing_failed",
  "version": "<version from the list response>",
  "all": true
}
```

- `retry` queues one lossless job for distinct failed, blocked or deferred
  archives with recorded fingerprints. It skips pending retries, unresolved
  transfers, unavailable paths and recovered archives. Only the stored
  targets are inspected. CBZXL retains the protection state of the original
  fingerprint so a later scan can also recognize unindexed copies.
  The worker skips replacements and does not publish an incomplete library
  snapshot. Issues stay open until reviewed.
- `review` accepts open issues. `reopen` requires `"state": "reviewed"`.
  Both require a single nonblank `note` of up to 4,000 characters. The
  decision and note are recorded for every issue in one transaction.

The response reports `matched`, `updated`, `queued`, `skipped` and the run
`id` (null when no job was queued). For retries, `skipped` includes extra
issues on the same archive. HTTP 202 means the run was queued. Read its
actual results with `GET /api/runs/:id`.
