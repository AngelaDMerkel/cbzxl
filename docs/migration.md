# Migrate a database

The one-off migration image imports older Python databases and the Rust v5
database into the TypeScript schema. It preserves libraries, archive and page
history, review context, and available historical library snapshots. Saved
policies and schedules start fresh; diagnostic events and derived caches are
omitted.

Stop both applications and make a restorable backup before migrating. Include
existing WAL and SHM sidecar files in the configuration mount. The destination
directory must be writable. SQLite may also need to write lock sidecars in the
source directory. The default migration opens the source database read-only
and retains it.

With Compose configured and the legacy database in `CONFIG_DIR`, run:

```sh
docker compose stop cbzxl
docker compose run --rm --build migrate /config/old.sqlite3 --dry-run
docker compose run --rm migrate /config/old.sqlite3
docker compose up -d cbzxl
```

Inspect the dry-run report before the import command. Check the detected
format, row counts, root mappings and `omittedTables`, which lists populated
tables excluded from the import. Both modes reject unrecognized, mixed or
unsupported schemas before publishing a database.

Build the migration image:

```sh
docker build -f Dockerfile.migrate -t cbzxl-migrate:local .
```

With the old database in a local `data` directory, inspect the migration first:

```sh
docker run --rm --user "$(id -u):$(id -g)" --mount "type=bind,src=$(pwd)/data,dst=/config" -e DB_PATH=/config/cbzxl.sqlite3 -e SOURCE_DIR=/library/source cbzxl-migrate:local /config/old.sqlite3 --dry-run
```

Remove `--dry-run` to perform the migration. The source and target must be
different files. A dry run imports into a temporary database and validates it,
but does not publish the target or remove the source.

On success, the migrator writes `cbzxl.sqlite3.migration.json` alongside the
new database. The default receipt has `sourceRemoved: false`. Keep the old
database for rollback.

If you explicitly want to delete the old database, verify your independent
backup and add `--remove-source` to the import command. You can also rerun the
same import with this flag before starting the app. The source and directory
must be writable for removal. The migrator verifies both databases and the
receipt before cleanup and refuses a changed destination. Do not combine
`--remove-source` with `--dry-run`.

The report contains the source format and digest, copied counts, omitted
categories, warnings, destination digest, and cleanup status. Failed attempts
write a separate report when the destination directory is writable. A failure
before publication leaves the source in place. If source removal fails, the verified
destination remains available. Retry with the same explicit cleanup flag.

Run the same command again after resolving an interrupted migration. Its
receipt prevents duplicate imports and permits safe completion of source
cleanup. A changed destination, changed source, or unrelated existing database
is refused rather than overwritten or merged. SQLite lock sidecars are
application-owned; do not remove them while an application or migration is
running.

## Library paths and history

A single legacy library is mapped to `SOURCE_DIR` by default. Use
`--map OLD_ROOT=NEW_ROOT` for explicit mappings, particularly when old archive
paths are absolute or the source contains multiple libraries. Repeat `--map`
for additional roots. The selected active library must match `SOURCE_DIR`.
`--target` and `--source-root` override the corresponding environment values.

Old queued/running jobs become interrupted history. Pending filesystem
replacement intents block migration: reconcile them with the old application
first. No old repair command is resumed.

Imported issues and operator reviews require fresh review. Rust v5 also
marked clean archives as reviewed automatically. These automatic statuses
alone do not create review tasks. Accepted lossy conversions remain protected.
The app checks Python v3 and Rust v5 archive signatures during discovery,
including for books renamed before the first scan. Failed or rejected
attempts do not establish an accepted lossy conversion. Missing or unverifiable
history stays conservatively blocked from further lossy conversion. The oldest
format has no per-page history.

Historical snapshots are preserved where available. Current-only format
inventory does not become fictional historical format data; new scans establish
future format snapshots.
