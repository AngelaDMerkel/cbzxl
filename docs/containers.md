# Container operations

The app image includes Node, ZIP and legacy hashing packages, ImageMagick,
libjxl tools and the built browser assets. The separate one-shot migration
image includes Node and standalone import modules. Both images run as the
non-root Node user by default. Compose uses the configured numeric IDs.

## Directories

Compose mounts `LIBRARY_ROOT` at `/library`, `CONFIG_DIR` at `/config`, and
`WORK_DIR` at `/work`. These host directories default to `./library`, `./data`,
and `./work`. `SOURCE_DIR`, `CONVERTED_DIR`, and `QUARANTINE_DIR` are paths inside
the container, usually `/library/source`, `/library/converted`, and
`/library/quarantine`. Create the source directory before starting.

Set `PUID`/`PGID` to the owner of the mounted directories. The app does not
recursively change ownership or start with elevated capabilities. All enabled
destinations and the database/scratch directories must be writable by that user.

Only `SOURCE_DIR` is enabled in the example configuration. Uncomment an optional
destination to enable it. Keep all three locations under the mounted library
root, or explicitly add mounts for your alternate container paths.

Scratch space must be separate from library directories, on a filesystem with
room for extracted pages and candidate output. Publication copies a verified
candidate beside its destination and moves it into place without
overwriting an occupied name. No hard links are required.
The original stays in a private directory until publication and history
are durable. An in-place archive name may be briefly absent while CBZXL
verifies the displaced original. Source and destination may use different
filesystems. Preserve hidden `.cbzxl-*` entries during recovery.
See [publication ordering](architecture.md#publishing-and-recovering-an-archive).

### Uploads over SMB

The library can receive SMB uploads while the app runs. To keep a paused
upload out of discovery, upload under a temporary suffix such as `.part`
and rename the completed file to `.cbz`. If the client writes final names
directly, `ARCHIVE_STABLE_SECONDS` defers recently changed files. An idle
interval alone cannot prove a transfer has finished. Keep the SQLite
database on a local filesystem with reliable locking. The library needs
working moves, stable file identities and file and directory syncing.

## Start, stop, and update

```sh
docker compose up --build -d cbzxl
docker compose logs --tail=100 cbzxl
docker compose stop cbzxl
```

Stopping cancels encoder work and finishes any publication already in progress.
After an abrupt stop, durable transfers are reconciled before a new run.
Interrupted runs remain history; explicitly queued new runs continue on startup.
If a database write fails, the worker stops retrying and exposes the error while
leaving the queue intact. Restore writable storage and restart to resume it.

The root filesystem is read-only. The process has no Linux capabilities and
cannot acquire new privileges. Compose limits CPU, memory, and process count;
`MEMORY_LIMIT_MB` controls application estimates and ImageMagick's budget, while
`CONTAINER_MEMORY` sets the hard total container limit. Leave headroom between
them. The default values are 2048 MB and 3 GB respectively.

`PORT` selects the host loopback port. To expose the service, configure your
reverse proxy, `ALLOWED_HOSTS` and `API_TOKEN`. Never expose an unauthenticated instance to
untrusted clients. Browser tokens are held in memory and requested again after
a reload. API clients use `Authorization: Bearer TOKEN`.

Back up the complete configuration directory and library while the app is
stopped. SQLite WAL and SHM files belong to the database; copying only a live
main file is not a consistent backup. Restore the database and library together
to preserve conversion history and lossy protection. Do not delete transfer
records to bypass a recovery conflict.

The migrator gets only its database and source paths from Compose, with no
network access. Its memory cap defaults to 2 GB (`MIGRATION_MEMORY`).
Use `/health` for readiness and `/live` for process liveness.

## Pull verified images

Pin existing v5 deployments to a known v5 digest and follow the
[upgrade guide](migration.md#upgrade-the-v5-compose-named-volume) before
switching major versions. Use the v6 Compose files with Docker Compose
v2.24.4 or newer. The registry overlay removes local builds and requires
both references.

To follow the latest verified merge, set both references in `.env`.

```dotenv
CBZXL_IMAGE=ghcr.io/angeladmerkel/cbzxl:main
CBZXL_MIGRATE_IMAGE=ghcr.io/angeladmerkel/cbzxl-migrate:main
```

The old `:dev` tags no longer advance. For a repeatable deployment substitute
`:sha-<full-commit>` on both images, or copy each image's distinct
`@sha256:…` reference from the same successful publish job summary.

```sh
export COMPOSE_FILE=docker-compose.yml:docker-compose.registry.yml
docker compose --profile migration pull
docker compose up --no-build -d --wait cbzxl
```

For upgrades, perform the migration before starting the app. Use that same
`COMPOSE_FILE` and omit `--build` from the migration commands. Keep both
previous references, the stopped database and the corresponding library
backup together for rollback.

## Build and verify

```sh
docker build --target test -t cbzxl-test:local .
docker run --rm --network none --memory 3g cbzxl-test:local
docker build -t cbzxl:local .
docker build -f Dockerfile.migrate -t cbzxl-migrate:local .
node test/app-container.ts cbzxl:local
node test/migration-container.ts cbzxl-migrate:local
node test/compose-container.ts cbzxl:local cbzxl-migrate:local
bash test/publication.sh
```

The smoke scripts require Node 24 and Docker on the host. They bind only freshly
created synthetic fixtures, run as the invoking user, and remove their containers
and test directories. The offline publication test exercises promotion
policy and registry responses with command doubles.

## Releasing both images

- Development branch pushes do not start the workflow. PRs targeting `main`
  run the two required test jobs. They use the prebuilt Node base for codec
  tests and do not build or publish CBZXL containers. AMD64 also runs the
  authenticated browser test and the pnpm advisory check.
- Every merge into `main` reruns the tests on the merged commit. When **both**
  native test jobs pass, the AMD64 and ARM64 build jobs create the app and
  migration images, exercise real conversion, rehearse a Compose v5 upgrade
  and scan the resulting archives. Publishing waits for both build jobs.
- Manual checks on `main` run tests only. The weekly check also rescans the
  already published `:main` images. Builds and weekly scans retain Trivy JSON
  reports and CycloneDX SBOMs for 30 days. High and critical findings with
  listed fixes block publication. Review Dependabot PRs, scanner and linter
  digest pins and outstanding distribution advisories weekly.
- Protected main pushes publish a full `sha-<commit>` pair. Only the current
  main head can update `:main`. A published GitHub Release must reference a
  protected tag on main history matching the package version, optionally
  prefixed with `v`. Mark prereleases accordingly. Release images use the
  numeric package version including any prerelease suffix. Existing immutable
  tags cannot be redirected to different digests.
- The publisher checks archive checksums, image IDs, platform and OCI labels,
  pushes unique staging tags and verifies each index against both platform
  digests. It creates provenance attestations. A fresh anonymous pull and
  smoke test on both platforms must pass before promotion.
- For a first publication, confirm this repository has Actions write access
  to both packages. New packages can initially be private. If anonymous pulls
  fail, inspect visibility and linkage for each package, make the intended
  package public and rerun the failed jobs on the same run. Preserve the
  staging tags and all referenced digests. See [GitHub Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
- Leave the repository variable `CBZXL_PROMOTE_MAJOR` unset through the v5
  transition. Set it to `6` only after rehearsing upgrade and rollback and
  communicating the breaking changes. Thereafter only the latest stable
  GitHub Release in that major can update `stable` and `latest`. Record the
  two immutable digests and previous rollback pair in the release notes.
  A failed promotion attempts to restore previous moving tags after checking
  their current digests. First-time aliases have no previous digest, and a
  concurrent update may prevent rollback. Inspect the promotion summary,
  verify both references and retry failed jobs with the same tested indexes.
  Stale retries stop if the aliases are partially updated.
