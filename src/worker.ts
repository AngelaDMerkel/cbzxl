import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  opendir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  ArchiveError,
  readArchive,
  verifyArchive,
  writeArchive,
} from "./archive.ts";
import { failedArchive } from "./issues.ts";
import { legacyProtection } from "./legacy-fingerprints.ts";
import { convertPage } from "./codec.ts";
import type { Tools } from "./codec.ts";
import { contains, parsePolicy, runThreads } from "./config.ts";
import type { Config, Policy } from "./config.ts";
import {
  hashFile,
  identity,
  inspectPath,
  safePath,
  sameIdentity,
  type Identity,
} from "./files.ts";
import { json, now, transaction } from "./database.ts";
import {
  activeLibrary,
  addIssue,
  archiveAt,
  archiveById,
  inheritedProtection,
  reconcileProtection,
  nextRun,
  recordOutcome,
  snapshot,
} from "./library.ts";
import type {
  Archive,
  ArchiveUpdate,
  Library,
  Location,
  Outcome,
  Run,
} from "./library.ts";
import { publish, recoverTransfers, unchanged } from "./transfers.ts";

export interface Progress {
  runId: string;
  stage: string;
  scan?: { found: number; indexed: number; skipped: number; directories: number };
  total: number;
  checked: number;
  fraction: number;
  startedAt: number;
}
interface Discovered {
  path: string;
  location: Location;
  absolute: string;
  target?: string;
}
type Inspection =
  | { cached: Archive }
  | {
      stored: Archive | undefined;
      stamp: Identity;
      fingerprint: string;
      legacy: "unknown" | "lossy" | undefined;
    };
const imageName = /\.(jpe?g|png|tiff?|bmp|jxl|webp|gif|avif|heic|jp2)$/i;

// Only file and path errors are recoverable. Database or programming errors
// must interrupt the scan, not get recorded as ordinary per-archive delays.
function isInputError(error: unknown): boolean {
  return (
    error instanceof ArchiveError ||
    (error instanceof Error &&
      (/^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? "") ||
        /relative path|regular file|symbolic link|Archive path/.test(
          error.message,
        )))
  );
}

export class Worker {
  db: DatabaseSync;
  config: Config;
  tools: Tools;
  current: Progress | null = null;
  error: string | null = null;
  private task: Promise<void> | null = null;
  private abort: AbortController | null = null;
  unavailable = false;
  private wakeRequested = false;
  private closing = false;

  constructor(db: DatabaseSync, config: Config, tools: Tools) {
    this.db = db;
    this.config = config;
    this.tools = tools;
  }

  async initialize(): Promise<void> {
    this.db
      .prepare(
        "UPDATE runs SET status='interrupted',finished_at=?,error='Application stopped before this run completed' WHERE status IN ('running','stopping')",
      )
      .run(now());
    await recoverTransfers(this.db, this.config);
    if (!this.config.converted)
      this.db
        .prepare(
          `UPDATE archives SET status='offline', updated_at=?
        WHERE location='converted' AND status NOT IN ('missing','offline')
        AND library_id IN (SELECT id FROM libraries WHERE root_path=?)`,
        )
        .run(now(), this.config.source);
    // Earlier v6 builds cached file identities without checking renamed
    // imports. Force one fresh fingerprint pass for those libraries.
    transaction(this.db, () => {
      if (
        this.db
          .prepare("SELECT 1 FROM meta WHERE key='legacy_signatures_v1'")
          .get()
      )
        return;
      this.db.exec(`
        UPDATE archives SET identity_json=NULL
        WHERE library_id IN (SELECT library_id FROM archives WHERE legacy_json<>'{}')
          AND status<>'missing' AND lossy_state IN ('unprocessed','lossless');
        INSERT INTO meta(key,value) VALUES ('legacy_signatures_v1','true');
      `);
    });
    await mkdir(this.config.scratch, { recursive: true });
    for await (const entry of await opendir(this.config.scratch)) {
      if (!entry.name.startsWith("archive-") || !entry.isDirectory()) continue;
      const path = join(this.config.scratch, entry.name);
      try {
        if (
          (await readFile(join(path, ".cbzxl-workspace"), "utf8")) === "cbzxl-6"
        )
          await rm(path, { recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  wake(): void {
    if (this.closing) return;
    if (this.task) {
      this.wakeRequested = true;
      return;
    }
    this.wakeRequested = false;
    let failed = false;
    this.task = this.drain()
      .catch((error) => {
        failed = true;
        this.unavailable = true;
        this.error = error instanceof Error ? error.message : String(error);
        console.error(this.error);
      })
      .finally(() => {
        this.task = null;
        // A paused queue can contain rows indefinitely. Only an explicit wake
        // during the final claim needs another pass.
        if (!failed && this.wakeRequested) this.wake();
      });
  }
  async idle(): Promise<void> {
    while (this.task) await this.task;
  }
  cancel(id: string): boolean {
    const row = this.db
      .prepare(
        "UPDATE runs SET cancel_requested=1,status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'stopping' END,finished_at=CASE WHEN status='queued' THEN ? ELSE finished_at END WHERE id=? AND status IN ('queued','running','stopping')",
      )
      .run(now(), id);
    if (this.current?.runId === id) this.abort?.abort();
    return Number(row.changes) > 0;
  }
  async close(): Promise<void> {
    this.closing = true;
    this.unavailable = true;
    this.abort?.abort();
    await this.idle();
  }

  private async drain(): Promise<void> {
    while (!this.closing) {
      const root = activeLibrary(this.db, this.config.source).root_path;
      const run = nextRun(this.db, root);
      this.unavailable = false;
      if (!run) return;
      this.abort = new AbortController();
      this.error = null;
      this.current = {
        runId: run.id,
        stage: "Scanning library",
        scan: { found: 0, indexed: 0, skipped: 0, directories: 0 },
        total: 0,
        checked: 0,
        fraction: 0,
        startedAt: Date.now(),
      };
      try {
        await this.execute(run, this.abort.signal);
        const result = this.db
          .prepare("SELECT failed,error FROM runs WHERE id=?")
          .get(run.id)!;
        this.db
          .prepare("UPDATE runs SET status=?,finished_at=? WHERE id=?")
          .run(
            Number(result["failed"]) || result.error ? "partial" : "succeeded",
            now(),
            run.id,
          );
      } catch (error) {
        const cancelled = this.abort.signal.aborted;
        const message = error instanceof Error ? error.message : String(error);
        this.db
          .prepare("UPDATE runs SET status=?,finished_at=?,error=? WHERE id=?")
          .run(cancelled ? "cancelled" : "interrupted", now(), message, run.id);
        if (!cancelled) this.error = message;
      } finally {
        this.current = null;
        this.abort = null;
      }
    }
  }

  private async discover(signal: AbortSignal): Promise<Discovered[]> {
    const found: Discovered[] = [];
    const scan = this.current!.scan!;
    const roots: [Location, string | undefined][] = [
      ["source", this.config.source],
      ["converted", this.config.converted],
    ];
    for (const [location, root] of roots) {
      if (!root) continue;
      const walk = async (directory: string): Promise<void> => {
        signal.throwIfAborted();
        scan.directories++;
        for await (const entry of await opendir(directory)) {
          signal.throwIfAborted();
          const path = join(directory, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (
            location === "source" &&
            [this.config.converted, this.config.quarantine].some(
              (excluded) => excluded && contains(excluded, path),
            )
          )
            continue;
          if (entry.isDirectory()) await walk(path);
          else if (entry.isFile() && /\.cbz$/i.test(entry.name)) {
            found.push({
              path: relative(root, path).split(sep).join("/"),
              location,
              absolute: path,
            });
            scan.found++;
          }
        }
      };
      await walk(root);
    }
    return found.sort(
      (a, b) =>
        a.path.localeCompare(b.path) || a.location.localeCompare(b.location),
    );
  }

  private async inspect(
    library: Library,
    file: Discovered,
    signal: AbortSignal,
  ): Promise<Inspection> {
    const root =
      file.location === "source" ? this.config.source : this.config.converted!;
    const { path, stamp } = await inspectPath(root, file.path);
    signal.throwIfAborted();
    this.checkSize(stamp.size);
    const stored = archiveAt(this.db, library.id, file.location, file.path);
    if (
      stored?.identity_json &&
      stored.status !== "offline" &&
      sameIdentity(JSON.parse(stored.identity_json), stamp)
    )
      return { cached: stored };
    const fingerprint = await hashFile(path, signal);
    const legacy = await legacyProtection(
      this.db,
      library.id,
      path,
      stamp.size,
      this.config,
      signal,
    );
    await unchanged(path, stamp, fingerprint, signal);
    return { stored, stamp, fingerprint, legacy };
  }

  private index(library: Library, file: Discovered, result: Inspection) {
    if (file.target && ("cached" in result ? result.cached : result.stored)?.id !== file.target)
      return;
    if ("cached" in result) return { archive: result.cached, changed: false };
    const { stored, stamp, fingerprint, legacy } = result;
    if (
      stored &&
      (stored.fingerprint === fingerprint ||
        (!stored.fingerprint &&
          (stored.size === stamp.size ||
            (stored.size === null && stored.status === "deferred"))))
    ) {
      this.db
        .prepare(
          "UPDATE archives SET fingerprint=?,identity_json=?,mtime_ms=?,size=?,lossy_state=? WHERE id=?",
        )
        .run(
          fingerprint,
          json(stamp),
          Number(stamp.mtime) / 1e6,
          stamp.size,
          stored.lossy_state === "lossy"
            ? "lossy"
            : (legacy ?? stored.lossy_state),
          stored.id,
        );
      return {
        archive: archiveById(this.db, stored.id)!,
        changed: stored.status === "offline" || !stored.format_counts,
      };
    }
    // A replacement at the same path is a new generation, outside this retry.
    if (file.target) return;
    const inherited = inheritedProtection(
      this.db,
      library.id,
      file.path,
      fingerprint,
    );
    const protection = inherited === "lossy" ? "lossy" : (legacy ?? inherited);
    const id = randomUUID();
    if (stored)
      this.db
        .prepare(
          "UPDATE archives SET status='missing',updated_at=? WHERE id=?",
        )
        .run(now(), stored.id);
    this.db
      .prepare(
        "INSERT INTO archives(id,library_id,path,location,status,baseline_size,size,fingerprint,identity_json,mtime_ms,lossy_state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        library.id,
        file.path,
        file.location,
        "new",
        file.location === "source" ? stamp.size : null,
        stamp.size,
        fingerprint,
        json(stamp),
        Number(stamp.mtime) / 1e6,
        file.location === "converted" && protection === "unprocessed"
          ? "unknown"
          : protection,
        now(),
        now(),
      );
    return { archive: archiveById(this.db, id)!, changed: true };
  }

  private checkSize(bytes: number) {
    if (bytes > this.config.maxArchiveBytes)
      throw new ArchiveError(
        "resource",
        "Archive exceeds the configured size limit",
      );
  }

  // Avoid adopting a new identity or erasing previously recorded protection
  // when an input disappears or changes between enumeration and opening it.
  private defer(
    run: Run,
    file: Pick<Discovered, "path" | "location">,
    error: unknown,
  ) {
    const existing = archiveAt(
      this.db,
      run.library_id,
      file.location,
      file.path,
    );
    const id = existing?.id ?? randomUUID();
    if (!existing) {
      const inherited = inheritedProtection(
        this.db,
        run.library_id,
        file.path,
        "",
      );
      this.db
        .prepare(
          `INSERT INTO archives
          (id,library_id,path,location,status,lossy_state,created_at,updated_at)
          VALUES (?,?,?,?,'deferred',?,?,?)`,
        )
        .run(
          id,
          run.library_id,
          file.path,
          file.location,
          file.location === "converted" && inherited === "unprocessed"
            ? "unknown"
            : inherited,
          now(),
          now(),
        );
    } else {
      this.db
        .prepare(
          "UPDATE archives SET status='deferred',updated_at=? WHERE id=?",
        )
        .run(now(), id);
    }
    recordOutcome(this.db, {
      runId: run.id,
      archiveId: id,
      path: file.path,
      outcome: "deferred",
      mode: null,
      sourceSize: existing?.size ?? 0,
      finalSize: existing?.size ?? 0,
      bytesSaved: 0,
      pages: [],
      error: error instanceof Error ? error.message : String(error),
      kind:
        error instanceof ArchiveError && error.kind === "resource"
          ? "resource_limit"
          : "source_changed",
    });
    return id;
  }

  private retryFiles(run: Run, signal: AbortSignal) {
    // The original selection is fixed at enqueue. Another run may have
    // already processed, moved or replaced a target before we were claimed.
    const files: Discovered[] = [];
    let requested = 0;
    const targets = this.db.prepare(`
      SELECT t.path,t.location,a.id AS target
      FROM retry_targets t LEFT JOIN archives a
        ON a.id=t.archive_id AND a.library_id=? AND a.path=t.path
        AND a.location=t.location AND a.fingerprint IS t.fingerprint
        AND ${failedArchive}
      WHERE t.run_id=? ORDER BY t.path,t.location
    `);
    for (const row of targets.iterate(run.library_id, this.config.converted ? 1 : 0, run.id)) {
      signal.throwIfAborted();
      requested++;
      if (!row.target) continue;
      const location = row.location as Location;
      const path = String(row.path);
      const root = location === "source" ? this.config.source : this.config.converted;
      if (!root || !/\.cbz$/i.test(path)) continue;
      const absolute = join(root, path);
      if (location === "source" && [this.config.converted, this.config.quarantine]
        .some((excluded) => excluded && contains(excluded, absolute))) continue;
      // inspectPath still validates the relative path and every directory.
      files.push({ path, absolute, location, target: String(row.target) });
    }
    this.current!.scan!.found = files.length;
    return { files, requested };
  }

  private markMissing(library: Library, seen: Set<string>, blocked: Set<string>) {
    const markMissing = this.db.prepare(
      "UPDATE archives SET status='missing',updated_at=? WHERE id=?",
    );
    for (const row of this.db
      .prepare(
        "SELECT id,path,location FROM archives WHERE library_id=? AND status<>'missing' AND location<>'quarantine'",
      )
      .all(library.id)) {
      const root =
        row["location"] === "source"
          ? this.config.source
          : this.config.converted;
      if (
        root &&
        !seen.has(String(row["id"])) &&
        !blocked.has(join(root, String(row["path"])))
      )
        markMissing.run(now(), row["id"]!);
    }
  }

  private async execute(run: Run, signal: AbortSignal): Promise<void> {
    const library = activeLibrary(this.db, this.config.source);
    if (
      library.id !== run.library_id ||
      run.library_root !== library.root_path ||
      !library.enabled
    )
      throw new Error("The queued library is no longer active");
    const policy = parsePolicy(JSON.parse(run.policy_json), this.config.effort);
    const blocked = await recoverTransfers(this.db, this.config);
    if (run.scope === "retry" && (policy.mode !== "lossless" || !run.archive_id))
      throw new Error("Invalid retry selection or policy");
    const retry = run.scope === "retry" ? this.retryFiles(run, signal) : null;
    const files = retry?.files ?? await this.discover(signal);
    const seen = new Set<string>();
    const candidates: string[] = [];
    let deferred = 0;
    const progress = this.current!;
    const scan = progress.scan!;
    progress.stage = "Indexing archives";
    // Overlap slow filesystem requests, then write in discovery order. Keep
    // transactions short and never hold one over asynchronous I/O. Settle the
    // entire batch before cancellation, shutdown or the next queue claim.
    const batchSize = Math.min(runThreads(policy, this.config), 4);
    for (let i = 0; i < files.length; i += batchSize) {
      signal.throwIfAborted();
      const batch = files
        .slice(i, i + batchSize)
        .filter((file) => !blocked.has(file.absolute));
      const results = await Promise.allSettled(
        batch.map((file) => this.inspect(library, file, signal)),
      );
      signal.throwIfAborted();
      transaction(this.db, () => {
        for (const [j, result] of results.entries()) {
          const file = batch[j]!;
          if (result.status === "rejected") {
            if (!isInputError(result.reason)) throw result.reason;
            if (retry && result.reason?.code === "ENOENT") continue;
            seen.add(this.defer(run, file, result.reason));
            deferred++;
            continue;
          }
          const indexed = this.index(library, file, result.value);
          if (!indexed) continue;
          const { archive, changed } = indexed;
          seen.add(archive.id);
          const target = file.target ?? run.archive_id;
          const eligible = target
            ? archive.id === target
            : file.location === "source"
              ? run.scope === "all" ||
                changed ||
                !["optimized", "retained", "unchanged"].includes(archive.status)
              : changed || !archive.format_counts;
          if (eligible) candidates.push(archive.id);
        }
      });
      scan.indexed = seen.size - deferred;
      scan.skipped = Math.min(i + batchSize, files.length) - scan.indexed;
    }
    progress.stage = "Checking library history";
    // Let pending status and cancellation requests run before reconciliation.
    await setImmediate();
    signal.throwIfAborted();
    const skipped = retry ? retry.requested - seen.size : 0;
    if (retry && !seen.size)
      throw new Error("No selected archives are still available for retry");
    transaction(this.db, () => {
      if (!retry) this.markMissing(library, seen, blocked);
      if (skipped)
        this.db.prepare("UPDATE runs SET error=? WHERE id=?").run(
          skipped + " retry targets changed or became unavailable and were skipped.", run.id,
        );
      this.db
        .prepare("UPDATE runs SET found=? WHERE id=?")
        .run(candidates.length + deferred, run.id);
      reconcileProtection(this.db, library.id, retry ? candidates : undefined);
    });
    const complete = !retry && !deferred && !blocked.size;
    if (!complete && policy.mode === "lossy")
      throw new Error(
        "Lossy conversion requires a complete scan. Resolve deferred inputs or transfer conflicts first.",
      );
    if (!retry && run.archive_id && !candidates.length && !seen.has(run.archive_id))
      throw new Error(
        "The selected archive is unavailable or has an unresolved transfer",
      );
    delete progress.scan;
    progress.stage = "Validating archives";
    progress.startedAt = Date.now();
    progress.checked = deferred;
    progress.total = candidates.length + deferred;
    for (const id of candidates) {
      signal.throwIfAborted();
      this.current!.fraction = 0;
      await this.process(run, archiveById(this.db, id)!, policy, signal);
      this.current!.checked = Number(
        this.db.prepare("SELECT checked FROM runs WHERE id=?").get(run.id)![
          "checked"
        ],
      );
    }
    // Interruptions and per-file delays must not become measured data points.
    signal.throwIfAborted();
    if (
      complete &&
      !this.db
        .prepare(
          "SELECT 1 FROM results WHERE run_id=? AND outcome='deferred' LIMIT 1",
        )
        .get(run.id)
    )
      snapshot(this.db, library.id);
  }

  private async process(
    run: Run,
    archive: Archive,
    policy: Policy,
    signal: AbortSignal,
  ): Promise<void> {
    const root =
      archive.location === "source"
        ? this.config.source
        : this.config.converted!;
    let source, sourceIdentity, sourceHash;
    try {
      ({ path: source, stamp: sourceIdentity } = await inspectPath(root, archive.path));
      this.checkSize(sourceIdentity.size);
      sourceHash = await hashFile(source, signal);
    } catch (error) {
      signal.throwIfAborted();
      transaction(this.db, () => this.defer(run, archive, error));
      return;
    }
    const outcome: Outcome = {
      runId: run.id,
      archiveId: archive.id,
      path: archive.path,
      outcome: "failed",
      mode: policy.mode,
      sourceSize: sourceIdentity.size,
      finalSize: sourceIdentity.size,
      bytesSaved: 0,
      pages: [],
    };
    let workspace: string | undefined;
    try {
      if (
        !archive.identity_json ||
        !archive.fingerprint ||
        !sameIdentity(JSON.parse(archive.identity_json), sourceIdentity) ||
        archive.fingerprint !== sourceHash
      )
        throw new ArchiveError(
          "changed",
          "Archive changed after discovery; scan it again before processing",
        );
      if (
        Date.now() - Number(sourceIdentity.mtime) / 1e6 <
        this.config.stableSeconds * 1000
      )
        throw new ArchiveError(
          "changed",
          "Archive is not yet stable; try again after it finishes changing",
        );
      workspace = await mkdtemp(join(this.config.scratch, "archive-"));
      await writeFile(join(workspace, ".cbzxl-workspace"), "cbzxl-6");
      this.current!.stage = "Validating archives";
      const contents = await readArchive(
        source,
        this.config,
        signal,
        join(workspace, "input"),
      );
      await unchanged(source, sourceIdentity, sourceHash, signal);
      const pages = contents.entries.filter(
        (entry) =>
          !entry.directory &&
          (entry.format !== "Other" || imageName.test(entry.name)),
      );
      const inventoryOnly = archive.location === "converted" && !run.archive_id;
      const eligible = pages.filter((entry) =>
        ["JPEG", "PNG", "TIFF", "BMP"].includes(entry.format),
      );
      if (
        !inventoryOnly &&
        eligible.length &&
        policy.mode === "lossy" &&
        ["lossy", "unknown"].includes(archive.lossy_state)
      ) {
        throw Object.assign(
          new Error(
            "Lossy conversion is blocked by this archive’s conversion history",
          ),
          { kind: "lossy_protection" },
        );
      }
      const names = new Set(contents.entries.map((entry) => entry.name));
      const rewritten = contents.entries.slice();
      for (const [index, entry] of contents.entries.entries()) {
        signal.throwIfAborted();
        if (entry.directory || !pages.includes(entry)) continue;
        this.current!.stage = inventoryOnly
          ? "Indexing converted archives"
          : "Converting images";
        this.current!.fraction = index / Math.max(1, contents.entries.length);
        if (inventoryOnly) {
          outcome.pages.push({
            entry: entry.name,
            outputEntry: entry.name,
            sourceFormat: entry.format,
            sourceSize: entry.size,
            finalSize: entry.size,
            outcome: "unchanged",
          });
          continue;
        }
        const targetName = entry.name.replace(/\.[^/.]+$/, "") + ".jxl";
        if (
          eligible.includes(entry) &&
          targetName !== entry.name &&
          names.has(targetName)
        )
          throw new ArchiveError(
            "unsupported",
            "Output page name would collide with an existing entry: " +
              targetName,
          );
        if (entry.format === "Other" && imageName.test(entry.name))
          throw new ArchiveError(
            "unsupported",
            "Image format could not be identified: " + entry.name,
          );
        const converted = await convertPage(
          entry,
          join(workspace, "page-" + index + ".jxl"),
          policy,
          this.tools,
          this.config,
          signal,
        );
        if (converted.result.outcome === "failed")
          throw new ArchiveError(
            "unsupported",
            converted.result.reason ?? "Image needs review",
          );
        rewritten[index] = converted.entry;
        outcome.pages.push(converted.result);
        if (converted.result.outcome === "converted") {
          names.delete(entry.name);
          names.add(converted.entry.name);
        }
      }
      const converted = outcome.pages.filter(
        (page) => page.outcome === "converted",
      ).length;
      const update: ArchiveUpdate = {
        location: archive.location,
        status: "unchanged",
        size: sourceIdentity.size,
        fingerprint: sourceHash,
        identityJson: json(sourceIdentity),
        lossyState: archive.lossy_state,
        convertedPages: archive.converted_pages,
        formats: contents.formats,
      };
      if (!converted) {
        outcome.outcome = outcome.pages.some(
          (page) => page.outcome === "retained",
        )
          ? "retained"
          : "unchanged";
        update.status = outcome.outcome;
        await unchanged(source, sourceIdentity, sourceHash, signal);
        transaction(this.db, () => recordOutcome(this.db, outcome, update));
        return;
      }
      this.current!.stage = "Verifying rebuilt archives";
      const candidate = join(workspace, "candidate.cbz");
      await writeArchive(candidate, rewritten, contents.comment, signal);
      const checked = await verifyArchive(
        candidate,
        rewritten,
        this.config,
        signal,
      );
      const size = (await identity(candidate)).size;
      if (size >= sourceIdentity.size) {
        outcome.outcome = "retained";
        update.status = "retained";
        outcome.pages = outcome.pages.map((page) =>
          page.outcome === "converted"
            ? {
                ...page,
                outcome: "retained",
                outputEntry: page.entry,
                finalSize: page.sourceSize,
                reason: "Rebuilt archive was not smaller",
              }
            : page,
        );
        await unchanged(source, sourceIdentity, sourceHash, signal);
        transaction(this.db, () => recordOutcome(this.db, outcome, update));
        return;
      }
      signal.throwIfAborted();
      outcome.outcome = "optimized";
      outcome.finalSize = size;
      outcome.bytesSaved = sourceIdentity.size - size;
      update.status = "optimized";
      update.size = size;
      update.fingerprint = await hashFile(candidate, signal);
      update.formats = checked.formats;
      update.convertedPages += converted;
      if (update.lossyState !== "lossy" && update.lossyState !== "unknown")
        update.lossyState = policy.mode === "lossy" ? "lossy" : "lossless";
      const destination =
        this.config.converted && archive.location === "source"
          ? await safePath(this.config.converted, archive.path, true)
          : source;
      update.location =
        this.config.converted && archive.location === "source"
          ? "converted"
          : archive.location;
      this.current!.stage = "Saving verified results";
      await publish(
        this.db,
        source,
        destination,
        candidate,
        sourceIdentity,
        sourceHash,
        { outcome, update },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (
        this.db
          .prepare("SELECT 1 FROM transfers WHERE archive_id=?")
          .get(archive.id)
      ) {
        addIssue(this.db, archive.id, "transfer_conflict", message);
        throw error;
      }
      const kind =
        error instanceof ArchiveError
          ? error.kind
          : (error as { kind?: string }).kind;
      outcome.error = message;
      outcome.kind =
        kind === "invalid"
          ? "source_invalid"
          : kind === "changed"
            ? "source_changed"
            : kind === "resource"
              ? "resource_limit"
              : kind === "verification"
                ? "verification_failed"
                : kind === "unsupported"
                  ? "unsupported"
                  : kind === "lossy_protection"
                    ? "lossy_protection"
                    : "processing_failed";
      outcome.outcome =
        kind === "changed"
          ? "deferred"
          : kind === "lossy_protection"
            ? "blocked"
            : "failed";
      outcome.finalSize = outcome.sourceSize;
      outcome.bytesSaved = 0;
      outcome.pages = outcome.pages.map((page) =>
        page.outcome === "converted"
          ? {
              ...page,
              outcome: "retained",
              outputEntry: page.entry,
              finalSize: page.sourceSize,
              reason: "Archive was not replaced",
            }
          : page,
      );
      if (kind === "changed") {
        transaction(this.db, () => {
          this.db
            .prepare(
              "UPDATE archives SET status='deferred',format_counts=NULL,updated_at=? WHERE id=?",
            )
            .run(now(), archive.id);
          recordOutcome(this.db, outcome);
        });
        return;
      }
      const update: ArchiveUpdate = {
        location: archive.location,
        status: outcome.outcome,
        size: sourceIdentity.size,
        fingerprint: sourceHash,
        identityJson: json(sourceIdentity),
        lossyState: archive.lossy_state,
        convertedPages: archive.converted_pages,
        formats: null,
      };
      if (
        kind === "invalid" &&
        archive.location === "source" &&
        this.config.quarantine
      ) {
        try {
          const destination = await safePath(
            this.config.quarantine,
            archive.path,
            true,
          );
          outcome.outcome = "quarantined";
          update.location = "quarantine";
          update.status = "quarantined";
          await publish(
            this.db,
            source,
            destination,
            source,
            sourceIdentity,
            sourceHash,
            { outcome, update },
          );
        } catch (moveError) {
          if (
            this.db
              .prepare("SELECT 1 FROM transfers WHERE archive_id=?")
              .get(archive.id)
          )
            throw moveError;
          outcome.outcome = "failed";
          update.location = archive.location;
          update.status = "failed";
          outcome.error += "; Quarantine failed: " + String(moveError);
          transaction(this.db, () => recordOutcome(this.db, outcome, update));
        }
      } else
        transaction(this.db, () => recordOutcome(this.db, outcome, update));
    } finally {
      if (workspace)
        await rm(workspace, { recursive: true, force: true }).catch((error) =>
          console.warn("Workspace cleanup failed: " + String(error)),
        );
    }
  }
}
