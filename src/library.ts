import { existsSync, lstatSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Policy } from "./config.ts";
import type { Formats } from "./archive.ts";
import type { PageResult } from "./codec.ts";
import type { Identity } from "./files.ts";
import { json, now, setting, setSetting, transaction } from "./database.ts";
import { visibleIssues } from "./issues.ts";

export interface Library {
  id: string;
  name: string;
  root_path: string;
  enabled: number;
}
export type Location = "source" | "converted" | "quarantine";
export type LossyState = "unprocessed" | "lossless" | "lossy" | "unknown";
export interface Archive {
  id: string;
  library_id: string;
  path: string;
  location: Location;
  status: string;
  baseline_size: number | null;
  size: number | null;
  fingerprint: string | null;
  identity_json: string | null;
  mtime_ms: number | null;
  lossy_state: LossyState;
  converted_pages: number;
  format_counts: string | null;
  legacy_json: string;
}
export interface Run {
  id: string;
  library_id: string;
  library_root: string | null;
  library_identity: string | null;
  status: string;
  policy_json: string;
  scope: string;
  archive_id: string | null;
  found: number;
  checked: number;
  optimized: number;
  unchanged: number;
  failed: number;
  bytes_saved: number;
  cancel_requested: number;
}
export interface Outcome {
  runId: string;
  archiveId: string;
  path: string;
  outcome: string;
  mode: string | null;
  sourceSize: number;
  finalSize: number;
  bytesSaved: number;
  pages: PageResult[];
  error?: string;
  kind?: string;
}
export interface ArchiveUpdate {
  location: Location;
  status: string;
  size: number;
  fingerprint: string;
  identityJson: string;
  lossyState: LossyState;
  convertedPages: number;
  formats: Formats | null;
}
export interface TransferPayload {
  outcome: Outcome;
  update: ArchiveUpdate;
  stagedIdentity?: Identity;
  sourceIdentity?: Identity;
}

export function activeLibrary(db: DatabaseSync, source: string): Library {
  // Callers normally pass the canonical root from prepareDirectories.
  // Resolve aliases on first registration too, before persisting queued work.
  const library = db
    .prepare("SELECT * FROM libraries WHERE root_path=?")
    .get(source) as unknown as Library | undefined;
  if (library) return library;
  if (existsSync(source)) {
    const canonical = realpathSync.native(source);
    if (canonical !== source) return activeLibrary(db, canonical);
  }
  if (db.prepare("SELECT 1 FROM libraries LIMIT 1").get())
    throw new Error(
      "SOURCE_DIR does not match a known library. Restore the original path or explicitly remap the library.",
    );
  const id = randomUUID();
  db.prepare("INSERT INTO libraries(id,name,root_path) VALUES (?,?,?)").run(
    id,
    "Comics",
    source,
  );
  return { id, name: "Comics", root_path: source, enabled: 1 };
}
export function remapSource(
  db: DatabaseSync,
  previous: string,
  source: string,
): void {
  transaction(db, () => {
    const old = db
      .prepare("SELECT id FROM libraries WHERE root_path=?")
      .all(previous);
    if (
      old.length !== 1 ||
      db.prepare("SELECT 1 FROM libraries WHERE root_path=?").get(source)
    )
      throw new Error(
        "Expected one known old root and a new, unused SOURCE_DIR",
      );
    if (
      db.prepare("SELECT 1 FROM transfers LIMIT 1").get() ||
      db
        .prepare(
          "SELECT 1 FROM runs WHERE status IN ('queued','running','stopping') LIMIT 1",
        )
        .get()
    )
      throw new Error(
        "Resolve pending transfers and finish or cancel queued work before remapping",
      );
    db.prepare("UPDATE libraries SET root_path=? WHERE id=?").run(
      source,
      old[0]!["id"]!,
    );
  });
}

export function archiveById(db: DatabaseSync, id: string): Archive | undefined {
  return db.prepare("SELECT * FROM archives WHERE id=?").get(id) as unknown as
    | Archive
    | undefined;
}
export function archiveAt(
  db: DatabaseSync,
  library: string,
  location: Location,
  path: string,
): Archive | undefined {
  return db
    .prepare(
      "SELECT * FROM archives WHERE library_id=? AND location=? AND path=? AND status<>'missing'",
    )
    .get(library, location, path) as unknown as Archive | undefined;
}
export function inheritedProtection(
  db: DatabaseSync,
  library: string,
  path: string,
  hash: string,
): LossyState {
  // A second copy discovered in this same scan carries no history of its
  // own. Only positive evidence follows a fingerprint. A reused path remains
  // conservative even when its new contents have never been seen.
  const samePath = db
    .prepare("SELECT lossy_state FROM archives WHERE library_id=? AND path=?")
    .all(library, path);
  // One matching lossy record takes precedence over any number of unknowns.
  const sameContent = db
    .prepare(
      "SELECT lossy_state FROM archives WHERE fingerprint=? AND library_id=? " +
        "AND lossy_state IN ('lossy','unknown') UNION ALL " +
        "SELECT lossy_state FROM protected_fingerprints WHERE fingerprint=? AND library_id=? " +
        "ORDER BY lossy_state LIMIT 1",
    )
    .get(hash, library, hash, library);
  if (
    sameContent?.lossy_state === "lossy" ||
    samePath.some((row) => row["lossy_state"] === "lossy")
  )
    return "lossy";
  if (samePath.length || sameContent) return "unknown";
  const orphan = db
    .prepare(
      "SELECT 1 FROM results r LEFT JOIN runs j ON j.id=r.run_id WHERE r.path=? AND (j.library_id=? OR j.library_id IS NULL) LIMIT 1",
    )
    .get(path, library);
  return orphan ? "unknown" : "unprocessed";
}

export function reconcileProtection(db: DatabaseSync, library: string, targets?: string[]): void {
  // Complete discovery can identify imported evidence after its duplicates.
  // Persist it before conversion changes any matching archive's fingerprint.
  const update = db.prepare(
    "UPDATE archives AS a SET lossy_state=?,updated_at=? " +
      "WHERE a.library_id=? AND a.fingerprint IS NOT NULL " +
      (targets ? "AND a.id IN (SELECT value FROM json_each(?)) " : "") +
      "AND a.lossy_state<>'lossy' AND a.lossy_state<>? " +
      "AND a.fingerprint IN (SELECT fingerprint FROM archives " +
      "WHERE library_id=? AND fingerprint IS NOT NULL AND lossy_state=? " +
      "UNION ALL SELECT fingerprint FROM protected_fingerprints WHERE library_id=? AND lossy_state=?)",
  );
  const selection = targets ? [json(targets)] : [];
  for (const protection of ["lossy", "unknown"] as const) {
    update.run(protection, now(), library, ...selection, protection, library, protection, library, protection);
  }
  if (targets) {
    // A targeted retry cannot discover every copy. Retain the strongest
    // evidence for its old bytes before publication changes the fingerprint.
    db.prepare(`
      INSERT INTO protected_fingerprints(library_id,fingerprint,lossy_state)
      SELECT library_id,fingerprint,lossy_state FROM archives
      WHERE library_id=? AND fingerprint IS NOT NULL AND lossy_state IN ('lossy','unknown')
        AND id IN (SELECT value FROM json_each(?))
      ON CONFLICT(library_id,fingerprint) DO UPDATE SET lossy_state='lossy'
      WHERE excluded.lossy_state='lossy'
    `).run(library, selection[0]!);
  }
}
export function addIssue(
  db: DatabaseSync,
  archiveId: string,
  kind: string,
  message: string,
  details: unknown = {},
): void {
  const previous = db
    .prepare("SELECT id FROM issues WHERE archive_id=? AND kind=? AND state=?")
    .get(archiveId, kind, "needs_review");
  if (previous)
    db.prepare(
      "UPDATE issues SET message=?,updated_at=?,details_json=? WHERE id=?",
    ).run(message, now(), json(details), previous["id"]!);
  else
    db.prepare(
      "INSERT INTO issues(archive_id,kind,message,created_at,updated_at,details_json) VALUES (?,?,?,?,?,?)",
    ).run(archiveId, kind, message, now(), now(), json(details));
}
export function recordOutcome(
  db: DatabaseSync,
  outcome: Outcome,
  update?: ArchiveUpdate,
): void {
  if (update)
    db.prepare(
      "UPDATE archives SET location=?,status=?,size=?,fingerprint=?,identity_json=?,mtime_ms=?,lossy_state=?,converted_pages=?,format_counts=?,updated_at=? WHERE id=?",
    ).run(
      update.location,
      update.status,
      update.size,
      update.fingerprint,
      update.identityJson,
      Number(JSON.parse(update.identityJson).mtime) / 1e6,
      update.lossyState,
      update.convertedPages,
      update.formats === null ? null : json(update.formats),
      now(),
      outcome.archiveId,
    );
  const result = Number(
    db
      .prepare(
        "INSERT INTO results(run_id,archive_id,path,outcome,mode,source_size,final_size,bytes_saved,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        outcome.runId,
        outcome.archiveId,
        outcome.path,
        outcome.outcome,
        outcome.mode,
        outcome.sourceSize,
        outcome.finalSize,
        outcome.bytesSaved,
        now(),
        json({ error: outcome.error }),
      ).lastInsertRowid,
  );
  const statement = db.prepare(
    "INSERT INTO pages(result_id,archive_id,entry_path,source_format,outcome,mode,distance,effort,source_size,final_size,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const page of outcome.pages)
    statement.run(
      result,
      outcome.archiveId,
      page.entry,
      page.sourceFormat,
      page.outcome,
      page.mode ?? null,
      page.distance ?? null,
      page.effort ?? null,
      page.sourceSize,
      page.finalSize,
      now(),
      json(page),
    );
  const failed = ["failed", "quarantined", "blocked", "deferred"].includes(
    outcome.outcome,
  );
  db.prepare(
    "UPDATE runs SET checked=checked+1,optimized=optimized+?,unchanged=unchanged+?,failed=failed+?,bytes_saved=bytes_saved+? WHERE id=?",
  ).run(
    outcome.outcome === "optimized" ? 1 : 0,
    failed || outcome.outcome === "optimized" ? 0 : 1,
    failed ? 1 : 0,
    outcome.bytesSaved,
    outcome.runId,
  );
  if (outcome.error)
    addIssue(
      db,
      outcome.archiveId,
      outcome.kind ?? "processing_failed",
      outcome.error,
    );
}
// Directory mtime and ctime change whenever a book is added or replaced.
// Use the device and inode as strings so wide filesystem IDs stay exact.
export function directoryIdentity(root: string): string {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(root) !== root)
    throw new Error("The source directory is unavailable or has moved");
  return stat.dev + ":" + stat.ino;
}

export function enqueue(
  db: DatabaseSync,
  library: Library,
  policy: Policy,
  scope: string,
  path: string | null = null,
  scheduledIdentity?: string,
): string {
  if (
    !db
      .prepare(
        "SELECT 1 FROM libraries WHERE id=? AND root_path=? AND enabled=1",
      )
      .get(library.id, library.root_path)
  )
    throw new Error("The library is disabled or has moved");
  if (scope === "retry") {
    if (!path || policy.mode !== "lossless" || scheduledIdentity !== undefined)
      throw new Error("Batch retries require an explicit lossless selection");
  } else if (!["changed", "all"].includes(scope))
    throw new Error("scope must be changed or all");
  const queued = Number(
    db
      .prepare(
        "SELECT count(*) AS n FROM runs WHERE status IN ('queued','running','stopping')",
      )
      .get()!["n"],
  );
  if (queued >= 20) throw new Error("The job queue is full");
  const id = randomUUID();
  db.prepare(
    `INSERT INTO runs(id,library_id,library_root,library_identity,source,status,
      policy_json,scope,archive_id,queued_at) VALUES (?,?,?,?,?,'queued',?,?,?,?)`,
  ).run(
    id, library.id, library.root_path,
    scheduledIdentity ?? directoryIdentity(library.root_path),
    scheduledIdentity === undefined ? "manual" : "scheduled",
    json(policy), scope, path, now(),
  );
  return id;
}
export function nextRun(db: DatabaseSync, root: string): Run | undefined {
  return transaction(db, () => {
    const pending = db.prepare(`
      SELECT r.* FROM runs r JOIN libraries l ON r.library_id=l.id
      WHERE r.status='queued' AND l.enabled=1 AND l.root_path=?
      ORDER BY r.queued_at,r.id LIMIT 1
    `);
    while (true) {
      const run = pending.get(root) as unknown as Run | undefined;
      if (!run) return;
      if (run.library_root !== root || run.library_identity !== directoryIdentity(root)) {
        db.prepare(
          "UPDATE runs SET status='interrupted',finished_at=?,error=? WHERE id=?",
        ).run(
          now(),
          "The source directory changed. Verify the mounted library and submit a new run.",
          run.id,
        );
        continue;
      }
      db.prepare(
        "UPDATE runs SET status='running',started_at=? WHERE id=?",
      ).run(now(), run.id);
      return run;
    }
  });
}
export function totals(db: DatabaseSync, library: string) {
  const counts = db
    .prepare(
      "SELECT count(*) AS archives,coalesce(sum(size),0) AS currentBytes,coalesce(sum(CASE WHEN converted_pages>0 THEN 1 ELSE 0 END),0) AS optimizedArchives,coalesce(sum(converted_pages),0) AS optimizedPages,sum(CASE WHEN format_counts IS NULL THEN 1 ELSE 0 END) AS unknownFormats FROM archives WHERE library_id=? AND location<>'quarantine' AND status NOT IN ('missing','offline')",
    )
    .get(library)!;
  const saved = Number(
    db
      .prepare(
        `SELECT coalesce(sum(bytes_saved),0) AS saved FROM results
         WHERE outcome='optimized' AND run_id IN (
           SELECT id FROM runs WHERE library_id=? AND source<>'import'
         )`,
      )
      .get(library)!["saved"],
  );
  const needs = Number(
    db
      .prepare(
        "SELECT count(*) AS n " + visibleIssues + " AND i.state='needs_review'",
      )
      .get(library)!["n"],
  );
  return {
    archives: Number(counts["archives"]),
    currentBytes: Number(counts["currentBytes"]),
    optimizedArchives: Number(counts["optimizedArchives"]),
    optimizedPages: Number(counts["optimizedPages"]),
    unknownFormats: Number(counts["unknownFormats"] ?? 0),
    savedBytes: setting<number>(db, "imported_savings:" + library, 0) + saved,
    needsAttention: needs,
  };
}
export function snapshot(db: DatabaseSync, library: string): void {
  const data = totals(db, library),
    formats: Formats = {};
  for (const row of db
    .prepare(
      "SELECT format_counts FROM archives WHERE library_id=? AND location<>'quarantine' AND status NOT IN ('missing','offline') AND format_counts IS NOT NULL",
    )
    .iterate(library)) {
    for (const [format, count] of Object.entries(
      JSON.parse(String(row["format_counts"])) as Formats,
    ))
      formats[format as keyof Formats] =
        (formats[format as keyof Formats] ?? 0) + count!;
  }
  const formatsJson = Number(data.unknownFormats) > 0 ? null : json(formats);
  const previous = db
    .prepare(
      "SELECT * FROM snapshots WHERE library_id=? ORDER BY id DESC LIMIT 1",
    )
    .get(library);
  if (
    previous &&
    String(previous["recorded_at"]).slice(0, 10) === now().slice(0, 10) &&
    previous["archive_count"] === data.archives &&
    previous["current_bytes"] === data.currentBytes &&
    previous["saved_bytes"] === data.savedBytes &&
    previous["formats_json"] === formatsJson
  )
    return;
  db.prepare(
    "INSERT INTO snapshots(library_id,recorded_at,archive_count,current_bytes,saved_bytes,formats_json) VALUES (?,?,?,?,?,?)",
  ).run(
    library,
    now(),
    Number(data.archives),
    Number(data.currentBytes),
    data.savedBytes,
    formatsJson,
  );
}
export function settings(db: DatabaseSync, library: Library, defaultEffort: number) {
  const effort = setting<number>(db, "effort", defaultEffort);
  // Version the editable values, independent of archive and queue activity.
  const version = createHash("sha256")
    .update(json([library.id, library.root_path, library.name, library.enabled, effort]))
    .digest("hex");
  return { library, effort, version };
}

// A schedule can be checked seconds after its due time. Work that has finished
// since then, or a library that was only just resumed, still occupied that slot.
export function availableForSchedule(db: DatabaseSync, library: Library, due: number) {
  if (!library.enabled || setting(db, "resumed_at:" + library.id, 0) > due) return false;
  const slot = new Date(due).toISOString();
  return !db.prepare(`
    SELECT 1 FROM runs WHERE library_id=? AND status IN ('queued','running','stopping')
    UNION ALL
    SELECT 1 FROM runs WHERE library_id=? AND source<>'import'
      AND queued_at<=? AND finished_at>?
    LIMIT 1
  `).get(library.id, library.id, slot, slot);
}

export function updateSettings(
  db: DatabaseSync,
  library: Library,
  name: string,
  enabled: boolean,
  effort: number,
): void {
  transaction(db, () => {
    if (enabled && db.prepare("SELECT 1 FROM libraries WHERE id=? AND enabled=0").get(library.id))
      setSetting(db, "resumed_at:" + library.id, Date.now());
    db.prepare("UPDATE libraries SET name=?,enabled=? WHERE id=?").run(
      name,
      enabled ? 1 : 0,
      library.id,
    );
    setSetting(db, "effort", effort);
  });
}
