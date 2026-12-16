# CBZXL

A small comic archive optimizer: TypeScript, SQLite, and a desktop web interface.
No database server, frontend framework, or background service fleet.

CBZXL converts JPEG, PNG, TIFF, and BMP pages inside CBZ archives to JPEG XL.
Lossless is the default. CBZXL preserves existing JPEG XL, WebP, GIF, and AVIF
pages byte for byte, including AVIF sequences. A page and its rebuilt archive
must both become smaller before the source is replaced.

The overview shows the current run, previous run, library statistics, and two
dated trends: library size with cumulative savings, and image format counts.
Problems accumulate in a centered review dialog. Detailed archive and page
history stays available behind deliberate actions.

## Start with Docker

```sh
cp .env.example .env
mkdir -p library/source data work
```

Set `PUID` and `PGID` in `.env` to the directory owner's numeric IDs (`id -u`
and `id -g`). Put comics in `library/source`, then run:

```sh
docker compose up --build -d cbzxl
```

Open [localhost:5000](http://localhost:5000). Compose binds to loopback by
default. Before sharing access, configure `API_TOKEN`, list the proxy hostname
in `ALLOWED_HOSTS` and terminate HTTPS at the proxy. See [container operations](docs/containers.md)
for mounts, resource limits and the [pull-only GHCR deployment option](docs/containers.md#pull-verified-images).

Each successful merge build on `main` publishes two multi-platform images,
`ghcr.io/angeladmerkel/cbzxl:main` and `ghcr.io/angeladmerkel/cbzxl-migrate:main`.
Use a matching pair of full commit tags or digests to pin a deployment.

With only `SOURCE_DIR`, optimized results replace their source in place.
Hard links are unnecessary. For uploads over SMB, a temporary filename
such as `book.cbz.part` keeps a long or paused upload out of the scan.
Rename it to `book.cbz` when the upload finishes.
Defining `CONVERTED_DIR` sends only verified, smaller archives there, preserving
their relative paths. The source is removed after the output and its recoverable
history are durable. Archives needing no changes stay in the source.
Defining `QUARANTINE_DIR` moves only invalid or corrupt sources there unchanged.
Encoder failures and uncertain history retain the source for review.

## Existing Python or Rust database

Stop the old application and follow [the migration guide](docs/migration.md).
The separate migration container supports a dry run, verifies the imported
database and report, and always keeps the old database for rollback.
Keep an independent backup. The [v5 upgrade and rollback procedure](docs/migration.md#upgrade-the-v5-compose-named-volume)
covers the previous named volume, paths, API token and health check.

## Run natively

Install Node 24.22.3 or newer in the 24.x series, pnpm 11.25.0, libjxl's `cjxl` and `djxl` tools (tested with
0.11.2), and ImageMagick 7. Linux uses GNU coreutils. On macOS, install
Apple Command Line Tools for the system Python 3 bridge to `renamex_np`. Set the paths in `.env` to local directories.

```dotenv
SOURCE_DIR=./comics
DB_PATH=./data/cbzxl.sqlite3
SCRATCH_DIR=./data/work
```

```sh
mkdir -p comics
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

`pnpm dev` restarts the backend on source changes; rebuild the frontend with
`pnpm build`. `node --env-file=.env src/cli.ts check` checks the database,
directories, and native tools without starting a server.

## Development and boundaries

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium
node test/browser.ts
```

Tests use disposable databases and generated images, including real codec
round trips and interrupted publication. Pull requests into `main` run the
AMD64 and ARM64 checks without building container images. After a merge,
both test jobs must pass before either architecture builds images. The
[release guide](docs/containers.md#releasing-both-images) describes the
container smoke tests, v5 upgrade rehearsal, scans and GHCR publication.

This version processes local CBZ files with ordinary stored/deflated ZIP
entries. Encrypted archives, unsupported ZIP compression, and multi-frame images
remain unchanged for review. TIFF/BMP conversion supports single-frame RGB or
grayscale images up to 16 bits; unsupported colour spaces stay unchanged.
CPU threads, memory estimates, archive limits, and command timeouts are bounded;
container memory limits provide a hard cap on native codec processes.

Use **Settings → Run once** to choose the archive scope, conversion mode,
encoder effort and CPU thread limit for one job. **Settings → Schedule**
stores independent options for [recurring runs](docs/configuration.md#scheduling-runs)
on selected days or at an hourly interval. Scheduling starts disabled.

Lossy conversion is available only through explicit run options. Previously
lossy or uncertain imported history blocks it, and marking an issue reviewed
does not remove that protection. No automatic quality selection,
repair actions, notifications, or external integrations run in this version.
In **Needs attention**, [filter failures and select across pages](docs/configuration.md#reviewing-failures)
to retry eligible archives in one lossless job, mark issues reviewed with
one shared note or reopen earlier decisions.

See [configuration](docs/configuration.md) and [architecture](docs/architecture.md).
