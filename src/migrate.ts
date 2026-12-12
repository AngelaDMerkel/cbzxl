import { DatabaseSync, backup } from "node:sqlite";
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import fs, { mkdtemp, readFile, rm } from "node:fs/promises";
import {
  json,
  lockDatabasePath,
  now,
  openDatabase,
  SCHEMA_ID,
  transaction,
  verifyDatabase,
} from "./database.ts";
import type { Row } from "./database.ts";
import { contains } from "./config.ts";
import {
  atomicJson,
  canonicalDestination,
  exists,
  hashFile,
  identity,
  relativePath,
  renameExclusive,
  sameIdentity,
  syncDirectory,
  syncFile,
} from "./files.ts";
import type { Identity } from "./files.ts";

export interface MigrationOptions {
  source: string;
  target: string;
  sourceRoot: string;
  dryRun?: boolean;
  maps?: Record<string, string>;
}
export interface MigrationReport {
  version: 1;
  source: string;
  target: string;
  sourceKind: string;
  sourceDigest: string;
  targetDigest?: string;
  targetFile?: Pick<Identity, "dev" | "ino">;
  status: "dry_run" | "prepared" | "published" | "completed" | "failed";
  sourceRoot: string;
  mappings: Record<string, string>;
  sourceRemoved: boolean;
  startedAt: string;
  finishedAt?: string;
  counts: Record<string, number>;
  omitted: string[];
  omittedTables: string[];
  warnings: string[];
  error?: string;
}
type Kind = "python-v2" | "python-v3" | "rust-v5";
const text = (value: unknown, fallback = "") =>
  value === undefined || value === null ? fallback : String(value);
function number(value: unknown, fallback: number | null = null): number | null {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER)
    throw new Error("Legacy numeric value is outside the supported range");
  return parsed;
}
function date(...values: unknown[]): string {
  for (const value of values)
    if (
      typeof value === "string" &&
      value &&
      Number.isFinite(Date.parse(value))
    )
      return new Date(value).toISOString();
  return "";
}
function tableNames(db: DatabaseSync): Set<string> {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => String(row["name"])),
  );
}
// Check the signatures of the released formats before importing any history.
// Empty tables still need compatible schemas. Reject mixed databases even
// when the recognized tables happen to contain valid rows.
function detect(
  db: DatabaseSync,
  tables: Set<string>,
  report: MigrationReport,
): Kind {
  const required = (table: string, text: string[], integers: string[] = []) => {
    const columns = new Map(
      db
        .prepare("SELECT name,type FROM pragma_table_info(?)")
        .all(table)
        .map((row) => [String(row.name), String(row.type).toUpperCase()]),
    );
    for (const name of [...text, ...integers]) {
      const type = integers.includes(name) ? "INTEGER" : "TEXT";
      if (columns.get(name) !== type)
        throw new Error(
          `Unrecognized source schema: expected ${table}.${name} ${type}`,
        );
    }
  };
  const v2 = tables.has("converted_archives");
  const python = tables.has("conversion_profiles");
  const rust = tables.has("policies");
  if (Number(v2) + Number(python) + Number(rust) !== 1)
    throw new Error("Unrecognized or ambiguous source database schema");

  const copied = new Set<string>();
  const omitted = new Set<string>();
  if (v2) {
    required(
      "converted_archives",
      ["path", "status"],
      ["original_size", "final_size"],
    );
    if (tables.has("runs")) required("runs", ["id", "status"]);
    if (tables.has("archive_results"))
      required("archive_results", ["run_id", "path", "status"]);
    for (const name of ["converted_archives", "runs", "archive_results"])
      copied.add(name);
  } else {
    required("schema_migrations", [], ["version"]);
    const versions = db
      .prepare(
        "SELECT min(version) AS first,max(version) AS last FROM schema_migrations",
      )
      .get()!;
    if (
      Number(versions.first) < 1 ||
      Number(versions.last) > (rust ? 3 : 15) ||
      !Number.isInteger(Number(versions.last))
    )
      throw new Error("Unsupported source schema version");
    required(rust ? "policies" : "conversion_profiles", ["id"]);
    required("libraries", ["id", "name", "root_path"]);
    required(
      "archives",
      ["library_id", "path", "status"],
      [
        "id",
        ...(rust
          ? ["baseline_size", "current_size"]
          : ["original_size", "final_size"]),
      ],
    );
    required("jobs", ["id", "library_id", "status"]);
    const results = rust ? "job_archive_outcomes" : "archive_results";
    required(results, ["job_id", "path", rust ? "outcome" : "status"], ["id"]);
    const pages = rust ? "page_outcomes" : "page_decisions";
    if (tables.has(pages)) {
      if (rust) required(pages, ["entry_path", "outcome"], ["job_outcome_id"]);
      else required(pages, ["job_id", "entry_path", "path", "outcome"]);
    }
    for (const name of [
      "libraries",
      "archives",
      "jobs",
      results,
      pages,
      "review_actions",
      rust ? "issues" : "archive_issues",
      rust ? "library_snapshots" : "library_stat_snapshots",
    ])
      copied.add(name);
    for (const name of [
      "schema_migrations",
      "maintenance_state",
      "schedules",
      "job_events",
      rust ? "commit_intents" : "archive_commit_intents",
      ...(rust
        ? ["policies", "archive_formats", "imports"]
        : [
            "conversion_profiles",
            "archive_format_stats",
            "import_batches",
            "library_dashboard_metrics",
            "library_metric_state",
            "job_progress_samples",
          ]),
    ])
      omitted.add(name);
  }
  for (const table of tables) {
    if (table.startsWith("sqlite_") || copied.has(table)) continue;
    if (!omitted.has(table))
      throw new Error("Unrecognized or mixed source database table: " + table);
    // Names are restricted to the static list above.
    if (db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get())
      report.omittedTables.push(table);
  }
  return v2 ? "python-v2" : rust ? "rust-v5" : "python-v3";
}
// Reuse the small, fixed set of INSERT statements for the entire import.
// Table names and column names come only from the adapters below.
function inserter(db: DatabaseSync) {
  const statements = new Map<string, StatementSync>();
  return (table: string, record: Record<string, SQLInputValue>): void => {
    const keys = Object.keys(record);
    const columns = table + "(" + keys.join(",") + ")";
    let statement = statements.get(columns);
    if (!statement) {
      statement = db.prepare(
        "INSERT INTO " +
          columns +
          " VALUES (" +
          keys.map(() => "?").join(",") +
          ")",
      );
      statements.set(columns, statement);
    }
    statement.run(...Object.values(record));
  };
}
function sourceRows(
  db: DatabaseSync,
  tables: Set<string>,
  table: string,
): Iterable<Row> {
  return tables.has(table)
    ? (db.prepare("SELECT * FROM " + table).iterate() as Iterable<Row>)
    : [];
}
function importedPath(value: unknown, root: string): string {
  const path = text(value);
  if (!path) throw new Error("Archive history contains a missing path");
  return relativePath(
    isAbsolute(path)
      ? relative(root, path).replaceAll("\\", "/")
      : path.replaceAll("\\", "/"),
  );
}
function acceptedLossy(row: Row): boolean {
  return (
    ["converted", "optimized"].includes(
      text(row["outcome"] ?? row["status"]).toLowerCase(),
    ) &&
    (text(row["mode"]).toLowerCase() === "lossy" ||
      Number(row["distance"] ?? 0) > 0)
  );
}

function importRecords(
  source: DatabaseSync,
  target: DatabaseSync,
  kind: Kind,
  tables: Set<string>,
  options: MigrationOptions,
  report: MigrationReport,
): void {
  const insert = inserter(target);
  const libraryCount = tables.has("libraries")
    ? Number(source.prepare("SELECT count(*) AS n FROM libraries").get()!.n)
    : 0;
  let primary = "";
  for (const row of sourceRows(source, tables, "libraries")) {
    const id = text(row["id"]);
    if (!id) throw new Error("Library identity is missing");
    const oldRoot = text(row["root_path"]);
    const mapped =
      options.maps?.[oldRoot] ??
      (libraryCount === 1 ? options.sourceRoot : oldRoot);
    insert("libraries", {
      id,
      name: text(row["name"], "Library"),
      root_path: resolve(mapped),
      enabled: Number(row["enabled"] ?? 1) ? 1 : 0,
      legacy_json: json(row),
    });
    if (!primary) primary = id;
  }
  const defaultRoot = Object.keys(options.maps ?? {})[0] ?? options.sourceRoot;
  if (!primary) {
    primary = "main";
    insert("libraries", {
      id: "main",
      name: "Comics",
      root_path: resolve(options.maps?.[defaultRoot] ?? options.sourceRoot),
      enabled: 1,
      legacy_json: "{}",
    });
  }
  if (
    target
      .prepare("SELECT count(*) AS n FROM libraries WHERE root_path=?")
      .get(resolve(options.sourceRoot))!.n !== 1
  ) {
    throw new Error(
      "Exactly one library must match SOURCE_DIR. Use --map OLD_ROOT=SOURCE_DIR for the active library",
    );
  }
  // Use the destination's indexed identifiers as the lookup tables. The
  // importer only retains the current history row in JS.
  const rootById = target.prepare(
    "SELECT coalesce(json_extract(legacy_json, '$.root_path'), ?) AS root FROM libraries WHERE id=?",
  );
  const oldRoot = (id: string) =>
    rootById.get(defaultRoot, id)?.root as string | undefined;
  const archiveById = target.prepare(
    "SELECT id,library_id FROM archives WHERE id=?",
  );
  const archiveByPath = target.prepare(
    "SELECT id FROM archives WHERE library_id=? AND path=? ORDER BY rowid DESC LIMIT 1",
  );
  const runById = target.prepare("SELECT library_id FROM runs WHERE id=?");
  const archiveTable = kind === "python-v2" ? "converted_archives" : "archives";
  for (const row of sourceRows(source, tables, archiveTable)) {
    const library = text(row["library_id"], primary);
    const root = oldRoot(library);
    if (root === undefined)
      throw new Error("Archive references a missing library");
    const path = importedPath(row["path"], root);
    const id = text(row["id"], randomUUID());
    const created = date(row["created_at"], row["converted_at"]);
    const lossy = Number(row["lossy_pages"] ?? 0) > 0;
    insert("archives", {
      id,
      library_id: library,
      path,
      location: "source",
      status: text(row["status"], "imported"),
      baseline_size: number(row["baseline_size"] ?? row["original_size"]),
      size: number(row["current_size"] ?? row["final_size"]),
      fingerprint: null,
      mtime_ms:
        row["mtime_ns"] !== undefined && row["mtime_ns"] !== null
          ? Number(BigInt(text(row["mtime_ns"])) / 1000000n)
          : number(row["archive_mtime"]) === null
            ? null
            : number(row["archive_mtime"])! * 1000,
      lossy_state: lossy ? "lossy" : "unknown",
      converted_pages: number(row["converted_pages"], 0),
      created_at: created,
      updated_at: date(row["updated_at"], row["converted_at"]),
      legacy_json: json(row),
    });
    const review = text(row["review_status"]);
    // Rust v5 set "reviewed" for every clean conversion. Operator actions
    // have their own rows, imported separately even when no note was supplied.
    const automatic = kind === "rust-v5" && review === "reviewed";
    if (
      (!automatic &&
        review &&
        !["open", "unreviewed", "none"].includes(review)) ||
      row["review_note"] ||
      row["reviewed_at"] ||
      row["dismissed_until_rescan"]
    )
      insert("issues", {
        archive_id: id,
        kind: "imported_review",
        message: "Imported archive decision requires a fresh review",
        state: "needs_review",
        note: text(row["review_note"]),
        created_at: created,
        updated_at: now(),
        details_json: json({
          review_status: review,
          reviewed_at: row["reviewed_at"],
        }),
      });
    if (kind === "python-v2" && row["error_message"])
      insert("issues", {
        archive_id: id,
        kind: "imported_issue",
        message: text(row["error_message"]),
        state: "needs_review",
        created_at: created,
        updated_at: now(),
        details_json: json(row),
      });
  }
  const jobTable = kind === "python-v2" ? "runs" : "jobs";
  for (const row of sourceRows(source, tables, jobTable)) {
    const id = text(row["id"]);
    if (!id) throw new Error("Job history contains a missing identity");
    const library = text(row["library_id"], primary);
    if (oldRoot(library) === undefined)
      throw new Error("Job references a missing library");
    const status = text(row["status"], "imported");
    insert("runs", {
      id,
      library_id: library,
      source: "import",
      status: ["queued", "running", "stopping"].includes(status)
        ? "interrupted"
        : status,
      policy_json: text(row["policy_json"] ?? row["options_json"], "{}"),
      scope: "imported",
      queued_at: date(row["queued_at"], row["created_at"], row["started_at"]),
      started_at: date(row["started_at"]) || null,
      finished_at: date(row["finished_at"]) || null,
      found: number(row["archives_found"], 0),
      checked:
        Number(row["processed"] ?? 0) +
        Number(row["skipped"] ?? 0) +
        Number(row["failed"] ?? 0),
      optimized: number(row["processed"], 0),
      unchanged: number(row["skipped"], 0),
      failed: number(row["failed"], 0),
      bytes_saved: number(row["net_bytes_saved"] ?? row["bytes_saved"], 0),
      error:
        row["error_message"] === undefined ? null : text(row["error_message"]),
      legacy_json: json(row),
    });
  }
  const outcomeTable =
    kind === "rust-v5" ? "job_archive_outcomes" : "archive_results";
  for (const row of sourceRows(source, tables, outcomeTable)) {
    const run = text(row["job_id"] ?? row["run_id"]);
    const knownArchive = archiveById.get(text(row["archive_id"]));
    const knownRun = runById.get(run);
    const library = text(
      row["library_id"] ??
        knownArchive?.["library_id"] ??
        knownRun?.["library_id"],
      primary,
    );
    const path = importedPath(
      row["path"],
      oldRoot(library) ?? options.sourceRoot,
    );
    const archive = knownArchive?.id ?? archiveByPath.get(library, path)?.id;
    insert("results", {
      // Rust pages reference the numeric outcome ID, including gaps left
      // by pruned jobs. Python pages reference job plus archive or path.
      id: kind === "rust-v5" ? number(row["id"]) : null,
      run_id: knownRun ? run : null,
      archive_id: archive ?? null,
      path,
      outcome: text(row["outcome"] ?? row["status"], "unknown"),
      mode:
        row["mode"] === undefined && row["conversion_mode"] === undefined
          ? null
          : text(row["mode"] ?? row["conversion_mode"]),
      source_size: number(row["source_size"] ?? row["original_size"]),
      final_size: number(row["final_size"]),
      bytes_saved: number(row["bytes_saved"], 0),
      created_at: date(row["created_at"], row["converted_at"]),
      details_json: json(row),
    });
  }
  const byOutcome = target.prepare(
    "SELECT id,archive_id,outcome FROM results WHERE id=?",
  );
  const byRunArchive = target.prepare(
    "SELECT id,archive_id,outcome FROM results WHERE run_id=? AND archive_id=? ORDER BY id DESC LIMIT 1",
  );
  const byRunPath = target.prepare(
    "SELECT id,archive_id,outcome FROM results WHERE run_id=? AND path=? ORDER BY id DESC LIMIT 1",
  );
  const protect = target.prepare(
    "UPDATE archives SET lossy_state='lossy' WHERE id=?",
  );
  const pageTable = kind === "rust-v5" ? "page_outcomes" : "page_decisions";
  for (const row of sourceRows(source, tables, pageTable)) {
    const entry = text(row["entry_path"]);
    if (!entry) throw new Error("Page history contains a missing entry path");
    const sourceArchive = archiveById.get(text(row["archive_id"]))?.id;
    const run = text(row["job_id"]);
    let resultRow;
    if (kind === "rust-v5") {
      resultRow = byOutcome.get(number(row["job_outcome_id"]));
    } else {
      if (sourceArchive) resultRow = byRunArchive.get(run, sourceArchive);
      if (!resultRow && row["path"]) {
        const library = text(runById.get(run)?.library_id, primary);
        resultRow = byRunPath.get(
          run,
          importedPath(row["path"], oldRoot(library) ?? options.sourceRoot),
        );
      }
    }
    const archive = sourceArchive ?? resultRow?.archive_id;
    insert("pages", {
      result_id: resultRow?.id ?? null,
      archive_id: archive ?? null,
      entry_path: entry,
      source_format:
        row["source_format"] === undefined ? null : text(row["source_format"]),
      outcome: text(row["outcome"], "unknown"),
      mode: row["mode"] === undefined ? null : text(row["mode"]),
      distance: number(row["distance"]),
      effort: number(row["effort"]),
      source_size: number(row["source_size"]),
      final_size: number(row["final_size"]),
      created_at: date(row["created_at"]),
      details_json: json(row),
    });
    if (
      archive &&
      acceptedLossy(row) &&
      (!resultRow ||
        ["processed", "converted", "optimized"].includes(
          text(resultRow["outcome"]).toLowerCase(),
        ))
    )
      protect.run(archive);
  }
  for (const table of [
    kind === "rust-v5" ? "issues" : "archive_issues",
    "review_actions",
  ])
    for (const row of sourceRows(source, tables, table)) {
      const archive = archiveById.get(text(row["archive_id"]))?.id;
      insert("issues", {
        archive_id: archive ?? null,
        kind:
          table === "review_actions"
            ? "imported_review"
            : text(row["kind"], "imported_issue"),
        message:
          table === "review_actions"
            ? "Previous review action requires a fresh review"
            : text(row["message"], "Imported issue"),
        state: "needs_review",
        note: text(row["note"]),
        created_at: date(row["created_at"]),
        updated_at: now(),
        details_json: json(row),
      });
    }
  const snapshotTable =
    kind === "rust-v5" ? "library_snapshots" : "library_stat_snapshots";
  for (const row of sourceRows(source, tables, snapshotTable)) {
    const library = text(row["library_id"], primary);
    insert("snapshots", {
      library_id: oldRoot(library) !== undefined ? library : null,
      recorded_at: date(row["recorded_at"]),
      archive_count: number(row["archive_count"]),
      current_bytes: number(row["current_bytes"]),
      saved_bytes: number(row["net_bytes"]),
      formats_json: null,
      details_json: json(row),
    });
  }
  for (const table of [
    "libraries",
    "archives",
    "runs",
    "results",
    "pages",
    "issues",
    "snapshots",
  ]) {
    report.counts[table] = Number(
      target.prepare("SELECT count(*) AS count FROM " + table).get()!["count"],
    );
  }
  for (const row of target.prepare("SELECT id FROM libraries").iterate()) {
    const library = String(row.id);
    const savings = target
      .prepare(
        "SELECT coalesce(sum(baseline_size-size),0) AS saved FROM archives WHERE library_id=? AND baseline_size IS NOT NULL AND size IS NOT NULL",
      )
      .get(library)!["saved"];
    insert("meta", {
      key: "imported_savings:" + library,
      value: json(Number(savings)),
    });
  }
  for (const [sourceTable, targetTable] of [
    [archiveTable, "archives"],
    [jobTable, "runs"],
    [outcomeTable, "results"],
    [pageTable, "pages"],
    [snapshotTable, "snapshots"],
  ]) {
    const expected = tables.has(sourceTable!)
      ? Number(
          source.prepare("SELECT count(*) AS count FROM " + sourceTable).get()![
            "count"
          ],
        )
      : 0;
    if (report.counts[targetTable!] !== expected)
      throw new Error("History count mismatch for " + sourceTable);
  }
  report.warnings.push(
    "Imported archives retain conservative lossy protection; prior reviews require reassessment.",
  );
  if (kind === "python-v2")
    report.warnings.push(
      "This legacy format has no per-page history; it was not invented.",
    );
  report.warnings.push(
    "Current-only format inventory is rebuilt by scanning; historical format mixes are not inferred.",
  );
}

// A rename may be visible after a crash even if the directory entry was never
// synced. Persist every ancestor that could have been created for the target,
// up to the already-existing source ancestor or the target filesystem root.
async function syncPublication(source: string, destination: string) {
  await syncFile(destination);
  const sourceDirectory = await fs.realpath(dirname(source));
  let directory = dirname(destination);
  const device = (await fs.stat(directory)).dev;
  while (true) {
    await syncDirectory(directory);
    const parent = dirname(directory);
    if (contains(directory, sourceDirectory) || parent === directory) return;
    if ((await fs.stat(parent)).dev !== device) return;
    directory = parent;
  }
}

async function companions(source: string): Promise<Map<string, Identity>> {
  const result = new Map<string, Identity>();
  for (const path of [source + "-wal", source + "-shm", source + "-journal"]) {
    try {
      result.set(path, await identity(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // Sample the main database last.
  result.set(source, await identity(source));
  return result;
}

function sameSourceFile(
  source: string,
  path: string,
  before: Identity,
  after: Identity,
) {
  // SQLite can change SHM timestamps as read locks are released. The WAL,
  // rollback journal and main database must stay completely unchanged.
  if (path === source + "-shm")
    return (
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size
    );
  return sameIdentity(before, after);
}

async function verifySource(source: string, before: Map<string, Identity>) {
  const current = await companions(source);
  if (
    before.size !== current.size ||
    [...before].some(([path, stamp]) => {
      const after = current.get(path);
      return !after || !sameSourceFile(source, path, stamp, after);
    })
  )
    throw new Error(
      "Source changed during migration. Retry with the database offline.",
    );
}

// Native startup resolves library symlinks. The migration container may have
// only /config mounted, so a root absent from its namespace must remain usable.
async function libraryRoot(path: string): Promise<string> {
  try {
    return await fs.realpath(resolve(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return resolve(path);
    throw error;
  }
}

export async function migrate(
  options: MigrationOptions,
): Promise<MigrationReport> {
  if ("removeSource" in options || "remove-source" in options)
    throw new Error(
      "Source removal is unsupported. Keep the old database for rollback.",
    );
  const maps = Object.fromEntries(
    await Promise.all(
      Object.entries(options.maps ?? {}).map(
        async ([old, root]) => [old, await libraryRoot(root)] as const,
      ),
    ),
  );
  options = {
    ...options,
    sourceRoot: await libraryRoot(options.sourceRoot),
    maps,
  };
  const sourcePath = resolve(options.source),
    targetPath = await canonicalDestination(options.target);
  const reportPath = targetPath + ".migration.json";
  if (sourcePath === targetPath)
    throw new Error("Source and destination databases must be different");
  if (!(await exists(sourcePath))) {
    if ((await exists(reportPath)) && (await exists(targetPath))) {
      const receipt = JSON.parse(
        await readFile(reportPath, "utf8"),
      ) as MigrationReport;
      if (
        receipt.source === sourcePath &&
        receipt.target === targetPath &&
        ["prepared", "published", "completed"].includes(receipt.status) &&
        (receipt.status !== "completed" || receipt.sourceRemoved)
      ) {
        if (
          receipt.sourceRoot !== resolve(options.sourceRoot) ||
          json(receipt.mappings) !==
            json(
              Object.fromEntries(
                Object.entries(options.maps ?? {}).sort(([a], [b]) =>
                  a.localeCompare(b),
                ),
              ),
            )
        )
          throw new Error("Migration mappings changed; recovery refused");
        const release = lockDatabasePath(targetPath);
        try {
          const existing = new DatabaseSync(targetPath, {
            readOnly: true,
            timeout: 5000,
          });
          try {
            verifyDatabase(existing);
            if (
              !existing
                .prepare("SELECT 1 FROM imports WHERE digest=?")
                .get(receipt.sourceDigest)
            )
              throw new Error("Migration receipt does not match destination");
          } finally {
            existing.close();
          }
          if (receipt.status !== "completed") {
            if (receipt.targetDigest !== (await hashFile(targetPath)))
              throw new Error("Destination changed before migration completed");
            if (options.dryRun)
              return { ...receipt, status: "dry_run", sourceRemoved: true };
            receipt.status = "completed";
            receipt.sourceRemoved = true;
            receipt.finishedAt = now();
            for (const suffix of ["-wal", "-shm"])
              if (await exists(sourcePath + suffix))
                receipt.warnings.push(
                  "Source is removed; an unverified residual sidecar was retained: " +
                    sourcePath +
                    suffix,
                );
            await atomicJson(reportPath, receipt);
          }
          return receipt;
        } finally {
          release();
        }
      }
    }
    throw new Error("Source database not found: " + sourcePath);
  }
  const sourceIdentity = await identity(sourcePath);
  if (await exists(targetPath)) {
    const targetIdentity = await identity(targetPath);
    if (
      sourceIdentity.dev === targetIdentity.dev &&
      sourceIdentity.ino === targetIdentity.ino
    )
      throw new Error("Source and destination must not be aliases");
  }
  const mappings = Object.fromEntries(
    Object.entries(options.maps ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  const report: MigrationReport = {
    version: 1,
    source: sourcePath,
    target: targetPath,
    sourceKind: "unknown",
    sourceDigest: "",
    sourceRoot: resolve(options.sourceRoot),
    mappings,
    status: options.dryRun ? "dry_run" : "failed",
    sourceRemoved: false,
    startedAt: now(),
    counts: {},
    omittedTables: [],
    omitted: [
      "saved_policies",
      "schedules",
      "diagnostic_events",
      "progress_samples",
      "derived_caches",
      "current_format_inventory",
    ],
    warnings: [],
  };
  let source: DatabaseSync | undefined, target: DatabaseSync | undefined;
  const unlock = lockDatabasePath(targetPath);
  let workspace: string | undefined;
  try {
    workspace = await mkdtemp(resolve(dirname(targetPath), ".cbzxl-migrate-"));
    // Keep the snapshot handle read-only. A writable SQLite handle can
    // checkpoint or unlink a different WAL at the same path on close.
    source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5000 });
    source.exec("BEGIN; SELECT count(*) FROM sqlite_master");
    const protectedFiles = await companions(sourcePath);
    if (!sameIdentity(sourceIdentity, protectedFiles.get(sourcePath)!))
      throw new Error(
        "Source changed while opening the database; migration refused",
      );
    const snapshot = resolve(workspace, "source.sqlite3");
    await backup(source, snapshot);
    // A WAL commit can land after SQLite pinned the snapshot but before
    // the first sidecar sample. Compare a fresh read transaction's logical
    // backup before accepting the snapshot, even during a dry run.
    source.exec("ROLLBACK; BEGIN; SELECT count(*) FROM sqlite_master");
    const confirmation = resolve(workspace, "confirmation.sqlite3");
    await backup(source, confirmation);
    report.sourceDigest = await hashFile(snapshot);
    if (report.sourceDigest !== (await hashFile(confirmation)))
      throw new Error(
        "Source changed during migration. Retry with the database offline.",
      );
    await verifySource(sourcePath, protectedFiles);
    await rm(confirmation);
    const snapshotDb = new DatabaseSync(snapshot, {
      readOnly: true,
      readBigInts: true,
    });
    try {
      const integrity = snapshotDb.prepare("PRAGMA integrity_check").all();
      if (integrity.length !== 1 || Object.values(integrity[0]!)[0] !== "ok")
        throw new Error("Source database failed integrity verification");
      const tables = tableNames(snapshotDb);
      for (const pending of ["archive_commit_intents", "commit_intents"])
        if (
          tables.has(pending) &&
          Number(
            snapshotDb
              .prepare("SELECT count(*) AS count FROM " + pending)
              .get()!["count"],
          ) > 0
        )
          throw new Error(
            "Reconcile pending archive replacements with the old application before migration",
          );
      const kind = detect(snapshotDb, tables, report);
      report.sourceKind = kind;
      let destinationIdentity: Identity;
      let receiptIdentity: Identity;
      if (await exists(targetPath)) {
        destinationIdentity = await identity(targetPath);
        const existing = new DatabaseSync(targetPath, {
          readOnly: true,
          timeout: 5000,
        });
        try {
          if (
            Number(
              existing.prepare("PRAGMA application_id").get()![
                "application_id"
              ],
            ) !== SCHEMA_ID
          )
            throw new Error("Destination already exists and is unrelated");
          verifyDatabase(existing);
          const imported = existing
            .prepare("SELECT report_json FROM imports WHERE digest=?")
            .get(report.sourceDigest);
          if (!imported)
            throw new Error(
              "Destination already exists; histories will not be merged",
            );
          receiptIdentity = await identity(reportPath);
          const receipt = JSON.parse(
            await readFile(reportPath, "utf8"),
          ) as MigrationReport;
          if (
            receipt.source !== sourcePath ||
            receipt.target !== targetPath ||
            receipt.sourceKind !== kind ||
            !["prepared", "published", "completed"].includes(receipt.status) ||
            receipt.sourceDigest !== report.sourceDigest ||
            (receipt.targetFile &&
              (receipt.targetFile.dev !== destinationIdentity.dev ||
                receipt.targetFile.ino !== destinationIdentity.ino)) ||
            receipt.targetDigest !== (await hashFile(targetPath)) ||
            receipt.sourceRoot !== report.sourceRoot ||
            json(receipt.mappings) !== json(mappings)
          )
            throw new Error(
              "Destination, mapping, or migration receipt changed. Migration refused.",
            );
          Object.assign(report, receipt);
        } finally {
          existing.close();
        }
      } else {
        const staging = resolve(workspace, "target.sqlite3");
        target = openDatabase(staging);
        transaction(target, () => {
          importRecords(snapshotDb, target!, kind, tables, options, report);
          verifyDatabase(target!);
          inserter(target!)("imports", {
            digest: report.sourceDigest,
            source_path: sourcePath,
            source_kind: kind,
            imported_at: now(),
            report_json: json(report),
          });
        });
        verifyDatabase(target);
        target.exec(
          "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE",
        );
        target.close();
        target = undefined;
        if (options.dryRun) {
          report.status = "dry_run";
          report.finishedAt = now();
          return report;
        }
        await verifySource(sourcePath, protectedFiles);
        await syncFile(staging);
        report.targetDigest = await hashFile(staging);
        if (await exists(reportPath)) {
          const prior = JSON.parse(
            await readFile(reportPath, "utf8"),
          ) as MigrationReport;
          if (
            prior.sourceDigest !== report.sourceDigest ||
            prior.source !== sourcePath ||
            prior.target !== targetPath ||
            prior.sourceRoot !== report.sourceRoot ||
            prior.status !== "prepared" ||
            json(prior.mappings) !== json(mappings)
          )
            throw new Error(
              "Existing migration receipt does not match a pending publication",
            );
        }
        destinationIdentity = await identity(staging);
        report.targetFile = {
          dev: destinationIdentity.dev,
          ino: destinationIdentity.ino,
        };
        report.status = "prepared";
        await atomicJson(reportPath, report);
        receiptIdentity = await identity(reportPath);
        // The private workspace is on the destination filesystem. Rename the
        // complete database without replacing a late-arriving file or using a
        // hard link, then sync both directories affected by the move.
        await renameExclusive(staging, targetPath);
        await syncDirectory(workspace);
      }
      if (options.dryRun) {
        return { ...report, status: "dry_run", sourceRemoved: false };
      }
      await syncPublication(sourcePath, targetPath);
      const publishedIdentity = await identity(targetPath);
      if (
        publishedIdentity.dev !== destinationIdentity.dev ||
        publishedIdentity.ino !== destinationIdentity.ino
      )
        throw new Error("Published destination changed. Migration refused.");
      target = new DatabaseSync(targetPath, { readOnly: true, timeout: 5000 });
      target.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
      verifyDatabase(target);
      if (
        !target
          .prepare("SELECT 1 FROM imports WHERE digest=?")
          .get(report.sourceDigest) ||
        (await hashFile(targetPath)) !== report.targetDigest
      )
        throw new Error("Published destination changed. Migration refused.");
      await verifySource(sourcePath, protectedFiles);
      if (!sameIdentity(publishedIdentity, await identity(targetPath)))
        throw new Error("Published destination changed. Migration refused.");
      if (!sameIdentity(receiptIdentity, await identity(reportPath)))
        throw new Error(
          "Migration receipt changed. Retaining the existing file.",
        );
      report.sourceRemoved = false;
      report.status = "completed";
      report.finishedAt = now();
      await atomicJson(reportPath, report);
      return report;
    } finally {
      snapshotDb.close();
    }
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : String(error);
    report.finishedAt = now();
    if (!options.dryRun)
      await atomicJson(
        targetPath + ".migration-failed-" + randomUUID() + ".json",
        report,
      );
    throw error;
  } finally {
    target?.close();
    source?.close();
    unlock();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  }
}
