# Migrate a database

The one-off migration image imports older Python databases and the Rust v5
database into the TypeScript schema. It preserves libraries, archive and page
history, review context, and available historical library snapshots. Saved
policies and schedules start fresh. Diagnostic events and derived caches are
omitted. For the default Rust v5 setup, follow the [named volume upgrade](#upgrade-the-v5-compose-named-volume).

Stop both applications and make a restorable backup before migrating. Include
existing WAL and SHM sidecar files in the configuration mount. The destination
directory must be writable. SQLite may also need to write lock sidecars in the
source directory. The default migration opens the source database read-only
and retains it.

## Import from a local configuration directory

With Compose configured and the legacy database in `CONFIG_DIR`, stop the
service and preview the import.

```sh
docker compose stop cbzxl
docker compose run --rm --build migrate /config/old.sqlite3 --dry-run
```

Inspect the dry-run report before the import command. Check the detected
format, row counts, root mappings and `omittedTables`, which lists populated
tables excluded from the import. Both modes reject unrecognized, mixed or
unsupported schemas before publishing a database.

After checking the report, import and start the app.

```sh
docker compose run --rm migrate /config/old.sqlite3
docker compose up -d cbzxl
```

### Standalone Docker

Build the migration image with the following command.

```sh
docker build -f Dockerfile.migrate -t cbzxl-migrate:local .
```

With the old database in a local `data` directory, inspect the migration first.

```sh
docker run --rm --user "$(id -u):$(id -g)" --mount "type=bind,src=$(pwd)/data,dst=/config" -e DB_PATH=/config/cbzxl.sqlite3 -e SOURCE_DIR=/library/source cbzxl-migrate:local /config/old.sqlite3 --dry-run
```

Remove `--dry-run` to perform the migration. The source and target must be
different files. A dry run imports into a temporary database and validates it,
but does not publish the target or remove the source.

## Verification and optional cleanup

On success, the migrator writes `cbzxl.sqlite3.migration.json` alongside the
new database. The default receipt has `sourceRemoved: false`. Keep the old
database for rollback.

If you explicitly want to delete the old database, verify your independent
backup and add `--remove-source` to the import command. You can also rerun the
same import with this flag before starting the app. The source and directory
must be writable for removal. Keep both apps stopped and ensure exclusive
filesystem access for the entire command, including pausing sync clients and
backup software that can replace database files. The migrator verifies both
databases and the receipt, acquires an exclusive SQLite lock for cleanup and
rechecks file identities. SQLite locks cannot prevent external renames.
Do not combine `--remove-source` with `--dry-run`.

The report contains the source format and digest, copied counts, omitted
categories, warnings, destination digest, and cleanup status. Failed attempts
write a separate report when the destination directory is writable. A failure
before publication leaves the source in place. If source removal fails, the
verified destination remains available. Retry with the same explicit cleanup flag.

Run the same command again after resolving an interrupted migration. Its
receipt prevents duplicate imports and permits safe completion of source
cleanup. A changed destination, changed source, or unrelated existing database
is refused rather than overwritten or merged. SQLite lock sidecars are
application-owned. Do not remove them while an application or migration is
running.

## Library paths and history

A single legacy library is mapped to `SOURCE_DIR` by default. Use
`--map OLD_ROOT=NEW_ROOT` for explicit mappings, particularly when old archive
paths are absolute or the source contains multiple libraries. Repeat `--map`
for additional roots. The selected active library must match `SOURCE_DIR`.
`--target` and `--source-root` override the corresponding environment values.

Old queued/running jobs become interrupted history. Pending filesystem
replacement intents block migration. Reconcile them with the old application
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
inventory is omitted. New scans establish future format snapshots.

## Upgrade the v5 Compose named volume

These steps assume the stock v5.2 layout, a local Docker engine and a separate,
fresh v6 checkout. Substitute your paths and database filename if you changed
`CBZXL_LIBRARY_PATH` or `CBZXL_DB_PATH`. Keep the v5 checkout, private
environment file and container. Pin v5 to its known version or digest before
any future pull. Never use `docker compose down -v` during the transition.

| v5 | v6 |
| --- | --- |
| `cbzxl-config` named volume at `/config` | Host `CONFIG_DIR` mounted at `/config` |
| `/config/cbzxl-v5.sqlite3` | `/config/cbzxl.sqlite3` |
| Comics mounted at `/data` | `LIBRARY_ROOT/source` mounted under `/library`, with `SOURCE_DIR=/library/source` |
| `CBZXL_UID`, `CBZXL_GID` | `PUID`, `PGID` with write access to the new directories |
| `CBZXL_API_TOKEN` | `API_TOKEN` |
| `cbzxl healthcheck`, `/ready` | HTTP `GET /health` on container port 5000 |

### 1. Stop v5 and verify the backup

Record the library root, active archive count and previous run from the v5 UI.
Pause schedules, finish pending jobs and stop other writers. Start in the v5
Compose directory. Keep the following variables in the same shell throughout.
Choose a new backup directory on protected storage outside both deployments.
Allow room for the backup, a working library copy and the migration databases.

```sh
set -eu
umask 077
v5="$PWD"
v6=/absolute/path/to/fresh-v6-checkout
backup=/absolute/path/to/new-v5-backup
books="$v5/comics"
test -d "$books"
mkdir "$backup"
docker compose stop cbzxl
container=$(docker compose ps --all --quiet cbzxl)
image=$(docker inspect --format '{{.Image}}' "$container")
volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/config"}}{{.Name}}{{end}}{{end}}' "$container")
test -n "$volume"
docker volume inspect "$volume" --format '{{.Name}}'
docker image inspect "$image" --format '{{.Id}} {{json .RepoDigests}}' > "$backup/image.txt"
docker run --rm --network none --read-only --entrypoint tar \
  --mount "type=volume,src=$volume,dst=/config,readonly" \
  "$image" -C /config -cf - . > "$backup/config.tar"
docker run --rm -i --network none --read-only --entrypoint tar \
  --mount "type=volume,src=$volume,dst=/config,readonly" \
  "$image" -C /config --compare -f - < "$backup/config.tar"
cp -R "$books" "$backup/comics"
diff -r "$books" "$backup/comics"
```

The commands discover the project-prefixed volume name and use the original
image to copy and compare the full stopped volume. Keep all files together,
including any `-wal` and `-shm` sidecars. Resolve every copy or comparison
failure before continuing.

### 2. Rehearse restoration, then stage v6

As the intended non-root owner, extract a disposable copy and run the v5
database checker with networking disabled. Confirm that `integrity` is `ok`
and `foreign_key_errors` is zero. The original volume and backup remain untouched.

```sh
mkdir "$backup/rehearsal"
tar -xf "$backup/config.tar" -C "$backup/rehearsal"
test -f "$backup/rehearsal/cbzxl-v5.sqlite3"
docker run --rm --network none --entrypoint cbzxl --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$backup/rehearsal,dst=/config" \
  --mount "type=bind,src=$backup/comics,dst=/data,readonly" \
  "$image" doctor
cd "$v6"
mkdir data library work
tar -xf "$backup/config.tar" -C data
cp -R "$backup/comics" library/source
diff -r "$backup/comics" library/source
test ! -e data/cbzxl.sqlite3
test ! -e .env
cp .env.example .env
chmod 600 .env
id -u
id -g
```

Set `PUID` and `PGID` to those numeric IDs. Check that the account can read and
write the staged library, database, sidecars and work directory. Leave
`LIBRARY_ROOT=./library`, `CONFIG_DIR=./data`, `WORK_DIR=./work` and
`SOURCE_DIR=/library/source` for this layout. Set a strong `API_TOKEN` privately
in the new `.env` and update clients. The old variable is ignored. Keep loopback
binding, configure `ALLOWED_HOSTS` for any proxy and terminate HTTPS there.

### 3. Import the copy and check access

Use a separate Compose project so v6 cannot replace the stopped v5 service.
Map the root recorded in v5 to the same container path used by both v6 services.

```sh
docker compose -p cbzxl-v6 --profile migration config --quiet
docker compose -p cbzxl-v6 run --rm --build migrate \
  /config/cbzxl-v5.sqlite3 --map /data=/library/source --dry-run
```

Confirm `rust-v5`, the intended mapping, table counts and omissions. Counts
include historical rows, so check missing or inactive archives separately.
On a mismatch, keep both apps stopped and inspect the source copy.

```sh
docker compose -p cbzxl-v6 run --rm migrate \
  /config/cbzxl-v5.sqlite3 --map /data=/library/source
docker compose -p cbzxl-v6 up --build -d --wait cbzxl
curl -fsS http://127.0.0.1:5000/health
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:5000/api/overview)" = 401
```

Use your configured host port if it differs. Check the receipt in
`data/cbzxl.sqlite3.migration.json` for `completed` and `sourceRemoved: false`.
Sign in with the new token and verify the active library, archive totals,
savings, previous run and sample page history before starting work. Update
external probes to `/health`. Keep v5 stopped once v6 accepts writes.

### 4. Roll back if verification fails

```sh
docker compose -p cbzxl-v6 stop cbzxl
cd "$v5"
docker compose start --wait cbzxl
docker compose exec -T cbzxl cbzxl healthcheck
```

This restarts the original v5 container with its original volume and library.
Restore its proxy routing, token and health probe. If v6 has accepted writes,
preserve its complete stopped data and library separately for reconciliation.
V5 cannot read v6 history. When restoring from backup, restore the matching
configuration archive and comics together into fresh locations, then repeat
the v5 integrity check before switching traffic.
