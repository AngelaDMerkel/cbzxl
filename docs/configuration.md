# Configuration

Native startup reads `.env`. Compose reads the same file and sets the app's
internal bind address, port, database and scratch paths. Restart the native
app or run `docker compose up -d cbzxl` after editing environment settings.

| Variable | Native default | Purpose |
| --- | --- | --- |
| `SOURCE_DIR` | `./comics` | Existing source library, scanned recursively for CBZ files. |
| `CONVERTED_DIR` | Disabled | Verified smaller archives only. Preserve relative paths and remove the old source after durable publication. |
| `QUARANTINE_DIR` | Disabled | Invalid/corrupt source archives only, with bytes and review history preserved. |
| `DB_PATH` | `./data/cbzxl.sqlite3` | Local SQLite database. One application process owns it at a time. |
| `SCRATCH_DIR` | `./data/work` | Private temporary workspaces outside the library. Startup tests a write, sync and removal here. |
| `HOST` | `127.0.0.1` | Native HTTP bind address. Compose supplies `0.0.0.0` inside its network. |
| `PORT` | `5000` | Native port. Compose uses this as the host port. |
| `ALLOWED_HOSTS` | Unset | Additional names or IP addresses accepted in the HTTP `Host` header. |
| `API_TOKEN` | Unset | Optional bearer token for all API routes. |
| `ENCODER_EFFORT` | `7` | Default effort, 1–10. A saved UI setting overrides this for new runs. |
| `CPU_LIMIT` | Up to `2` | Maximum threads per native codec, 1–64. Also bounds concurrent scan reads. Compose also caps CPU. |
| `MEMORY_LIMIT_MB` | `2048` | Processing estimate and ImageMagick budget, 128–65536 MB. |
| `ARCHIVE_STABLE_SECONDS` | `2` | Minimum time since modification before processing. |
| `MAX_ARCHIVE_MB` | `8192` | Maximum source and expanded archive size, 1–65536 MB. |
| `MAX_ARCHIVE_ENTRIES` | `10000` | Maximum ZIP entries, 1–100000. |
| `COMMAND_TIMEOUT_SECONDS` | `600` | Maximum time per native command, 1–86400 seconds. |

## Access through a reverse proxy

The default Compose port is reachable on the host's loopback interface.
The app accepts `localhost`, `127.0.0.1`, `[::1]` and the specific address
or name it binds to. A wildcard bind such as `0.0.0.0` inside Docker does
not authorize public hostnames.

Before sharing access, set `API_TOKEN`, terminate HTTPS at the proxy and
add the public names to `.env`. This example allows two names.

```dotenv
ALLOWED_HOSTS=reader.example.org,books.example.org
```

Separate names with commas. Use brackets for IPv6 and omit schemes, ports,
paths and wildcards. Forward the original `Host` header including any
nondefault port. When the browser sends an `Origin`, its host and port must
match. The app checks `Host` directly and ignores `X-Forwarded-Host`.

Use `GET /live` to check the HTTP process and `GET /health` to check
readiness. A stalled worker returns 503 from `/health`.
An individual archive error goes to review and leaves the worker available.

## Storage and inventory

Create `SOURCE_DIR` before startup. A blank `CONVERTED_DIR` selects in-place
replacement. A blank `QUARANTINE_DIR` keeps invalid archives in the source.
The app validates enabled destinations and can create them. They may be
descendants of the source, where discovery skips them during the source scan.
Neither may contain the source or overlap the other. Keep scratch space
separate. Discovery skips symbolic links and special files.

Source and converted archives form one library. Missing, offline and
quarantined archives are excluded from current totals. Disabling
`CONVERTED_DIR` marks its inventory offline. Restore the directory setting
and run a scan to make those records available again. History and savings
survive the change. Inspect quarantined files before manually returning
them to the source. The location in history describes the last recorded
file, so a source location can also represent an in-place replacement.

Historical savings count accepted conversions once and preserve imported
baselines and corrections. Moving or quarantining files adds no savings.
The daily charts use the latest recorded measurement per UTC day.
An interrupted scan, a deferred file or an unresolved transfer can leave
the current inventory incomplete. Such scans do not create a new snapshot.
Partial format inventories appear as gaps. Use the arrow keys on a chart
to compare dates or expand its data table.

## Starting and pausing work

**Settings → Library** saves the library name, enabled state and encoder effort
in SQLite. Clearing **Enable new runs** and saving prevents new submissions.
Active work can finish and pending runs stay queued, including across
restarts. Re-enable the library to resume. Use **Stop** to cancel active
work or open the run list to cancel a queued job. The queue holds up to 20
active or pending jobs and the worker processes one archive at a time.
If another window pauses the library while you edit it, reopen Settings
to load the new values. A stale name change cannot resume queued jobs.

**Start** uses lossless mode for new, changed or unsuccessful source archives.
**Settings → Run once** can include all source archives and allows an explicit lossy
distance greater than zero and at most 3. Resolve deferred inputs and transfer
conflicts before starting a lossy run.

To reduce resource use for a single job, choose **CPU threads** under
**Run once** or pass `policy.threads` to
`POST /api/runs`. Use a whole number from 1 through `CPU_LIMIT`. Omitting
it uses the server limit. A lower limit applies to ImageMagick, JPEG XL
encoding and decoding, and the number of archives inspected at once
(up to four). Conversion still processes one archive at a time. Lowering
`CPU_LIMIT` before restarting also caps previously queued work.

## Scheduling runs

CBZXL runs one optional schedule per library in the server process. In
**Settings → Schedule**, select the days, time and time zone or set an hourly
interval. Check the first run time, choose the conversion options, turn on
**Enable schedule** and select **Save schedule**. The server must keep
running. The browser can close. To pause just the schedule, turn the switch
off and save.

The schedule editor follows changes from other windows until you start
editing. While a save is pending, any further changes remain unsaved.
If someone else saves first, your draft stays visible. Reopen Settings to
load the current schedule before reapplying your changes.

`GET /api/schedule` returns `version`, `schedule`, `nextRun` (a UTC
timestamp) and `error`. All four are null before setup. Include the returned
`version` in a PUT to guard against overwriting a newer schedule. Use
`null` to create a schedule only if none exists. A stale version returns
HTTP 409. Omitting `version` preserves unconditional writes for existing clients.

Send a complete JSON object to `PUT /api/schedule` with
`Content-Type: application/json`, `X-CBZXL-Request: 1` and the same authorization as
other API calls. The following example creates a disabled schedule for
Mondays, Wednesdays and Fridays at 2 AM in New York.

```json
{
  "version": null,
  "enabled": false,
  "kind": "weekly",
  "days": [1, 3, 5],
  "time": "02:00",
  "timeZone": "America/New_York",
  "scope": "changed",
  "policy": { "mode": "lossless", "effort": 7, "threads": 1 }
}
```

Set `enabled` to true to start scheduling. Set it back to false to
stop future runs. Use weekday numbers 0 (Sunday) through 6 (Saturday),
or select all seven to run daily. The time uses a 24-hour clock in the
specified IANA time zone. A missing local minute during a clock change
is skipped. A repeated minute runs only on its first occurrence.

For an interval, replace the weekly fields with `"kind": "interval"` and
`"hours": 6` for every six hours. Use a whole number from 1 to 168.
Saving starts a new interval. The first run is one interval later.

The schedule stores its own run settings. Use `changed` for new, changed
or unsuccessful archives and `all` for every source archive. Omit
`policy.threads` to follow the server limit. Lossy mode requires an
explicit choice and uses the same protections as a manual run.

The server checks on startup and every 15 seconds. A run can start
within 60 seconds of its scheduled time. If the library was paused or busy
at the scheduled time, that occurrence is skipped even if the library
becomes available before the next check. Missed runs do not accumulate.
An unavailable or replaced source directory pauses scheduling with an
error. Verify the mounted directory before saving the schedule again.

## Reviewing failures

Open **Needs attention** on the overview. Use **All causes** to filter by
failure type. Select individual issues across pages or use **Select all**
to include every matching page, then uncheck any exceptions. Changing the
filter clears the selection. If the list changes before confirmation,
CBZXL asks you to select again.

- **Retry losslessly** queues one job for the eligible archives. Several
  issues on the same archive count as one retry. Check the retry and skip
  counts before choosing **Queue one run**. Unavailable, quarantined,
  recovered or already queued files are skipped. Files that couldn't be
  fingerprinted need a regular run before a targeted retry. Use **View run**
  to inspect the results. Retrying leaves review items open.
- **Mark reviewed** records one shared note on all selected issues. Under
  **Reviewed**, choose **Reopen selected** to record a new note and return
  items to the queue. Both actions preserve files, prior notes and lossy
  protection. A review decision does not exclude a file from future scans.
- Expand an archive row and choose **Review item** for individual review
  history, retry and conversion details. Cancelling an individual retry
  keeps your batch selection. A **Transfer conflict** remains visible
  until the pending transfer is cleared, even if conversion succeeded.
  If a new diagnostic arrives while you are writing a note, check the
  updated details and submit again. The draft note is preserved.

## Moving an existing library

Each queued job records the source path, device and directory inode. If
a different directory appears at the same path, the worker marks those
jobs interrupted before scanning. This can also happen after a genuine
remount. Check the mounted library and submit a fresh run explicitly.
When an upgrade finds an older queued job without a recorded directory
identity, it marks the job interrupted and preserves its settings in history.

Startup with an unknown `SOURCE_DIR` stops to prevent work on the wrong
files. When several imported libraries share a database, the one matching
`SOURCE_DIR` is active. Use a separate database for an unrelated collection.

To move the same library, finish or cancel all work and resolve any transfers
at the original location first. Stop the app, back up the library and
configuration, move the files and set `SOURCE_DIR` to the new existing
directory. Keep the original `DB_PATH`. Run `remap-source OLD_ROOT` with
the **old** absolute path stored in the database. This native example
assumes the library used to live at `/mnt/books`.

```sh
node --env-file=.env src/cli.ts remap-source /mnt/books
node --env-file=.env src/cli.ts check
```

With Compose, use paths inside the container. This example moves the mapping
from `/library/source` to the new `SOURCE_DIR` under the mounted library.

```sh
docker compose run --rm cbzxl node src/cli.ts remap-source /library/source
docker compose run --rm cbzxl node src/cli.ts check
```

The command updates the library mapping only. It requires one matching old
root and an unused new root. It refuses pending transfers and queued,
running or stopping jobs anywhere in the database. If it refuses a move,
restore access to the original location and resolve the pending work before
retrying. After the check passes, start the app and run a lossless scan.
For a database from an older version, follow the [migration guide](migration.md).
