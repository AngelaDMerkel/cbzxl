import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  activeLibrary,
  archiveById,
  enqueue,
  settings,
  totals,
  updateSettings,
} from "./library.ts";
import { numberSetting, parsePolicy } from "./config.ts";
import type { Config } from "./config.ts";
import { json, now, setting, transaction } from "./database.ts";
import {
  failedArchive, issueCounts, issueRevision, issueVersion, pageRetryCounts, pendingArchiveIds,
  retrySelection, reviewIssues, selectIssues, visibleIssues,
} from "./issues.ts";
import type { Worker } from "./worker.ts";
import { getSchedule, saveSchedule } from "./schedule.ts";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(json(value));
}
function authorized(request: IncomingMessage, token?: string): boolean {
  if (!token) return true;
  const actual = Buffer.from(request.headers.authorization ?? ""),
    expected = Buffer.from("Bearer " + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  if (
    request.headers["content-type"]?.split(";")[0] !== "application/json" ||
    request.headers["x-cbzxl-request"] !== "1"
  )
    throw new HttpError(415, "Use JSON and the X-CBZXL-Request: 1 header");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 32768) throw new HttpError(413, "Request is too large");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "A JSON object is required");
  return value as Record<string, unknown>;
}
function page(url: URL) {
  return {
    limit: numberSetting(
      url.searchParams.get("limit") ?? undefined,
      50,
      1,
      200,
      "limit",
    ),
    offset: numberSetting(
      url.searchParams.get("offset") ?? undefined,
      0,
      0,
      10000000,
      "offset",
    ),
  };
}
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new HttpError(
      400,
      name + " is required (at most " + max + " characters)",
    );
  return value.trim();
}

const issueQuery = "SELECT i.*,a.path,a.location,a.status,a.lossy_state ";

function issueFilter(state: unknown, kind: unknown) {
  if (state !== "needs_review" && state !== "reviewed" && state !== "all")
    throw new HttpError(400, "Invalid issue state");
  return { state, kind: kind == null ? null : text(kind, "Issue kind", 200) };
}

function batchIds(input: Record<string, unknown>) {
  const { all, ids, excludeIds } = input;
  let values: unknown;
  if (all === true && ids === undefined) {
    values = excludeIds === undefined ? [] : excludeIds;
  } else if (all === undefined && excludeIds === undefined && Array.isArray(ids) && ids.length) {
    values = ids;
  } else {
    throw new HttpError(400, "Select issue IDs or explicitly select all matching issues");
  }
  if (!Array.isArray(values) || values.some((id) => !Number.isSafeInteger(id) || id < 1))
    throw new HttpError(400, "Invalid issue IDs");
  return [...new Set<number>(values)];
}

function requireQueueSpace(db: DatabaseSync, enabled: number) {
  if (!enabled) throw new HttpError(409, "The library is disabled");
  const pending = db.prepare(
    "SELECT count(*) AS n FROM runs WHERE status IN ('queued','running','stopping')",
  ).get()!;
  if (Number(pending.n) >= 20) throw new HttpError(409, "The job queue is full");
}

// Check the client's snapshot after reading the body, with no await before
// the write. Older API clients can still submit unconditional updates.
function checkVersion(input: Record<string, unknown>, current: string | null) {
  if (input.version !== undefined && input.version !== current)
    throw new HttpError(409, "The record changed. Reload it before saving again.");
}

function offline(config: Config, location: unknown, status: unknown) {
  return status === "offline" ||
    (location === "converted" && !config.converted) ||
    (location === "quarantine" && !config.quarantine);
}

export function applicationServer(
  db: DatabaseSync,
  config: Config,
  worker: Worker,
  staticDirectory = resolve("dist"),
) {
  const runPolicy = (value: unknown, maxThreads = config.threads) =>
    parsePolicy(value, setting<number>(db, "effort", config.effort), maxThreads);
  const hosts = new Set(["127.0.0.1", "localhost", "[::1]", ...config.allowedHosts]);
  // A wildcard listen address inside a container is not a public host name.
  if (config.host !== "0.0.0.0" && config.host !== "::") {
    const bind = config.host.includes(":") ? "[" + config.host + "]" : config.host;
    hosts.add(new URL("http://" + bind).hostname);
  }
  return createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const host = request.headers.host ?? "";
      if (!host || /[\s/\\@?#%]/.test(host) || !URL.canParse("http://" + host))
        throw new HttpError(400, "Invalid host");
      const base = new URL("http://" + host);
      if (!hosts.has(base.hostname))
        throw new HttpError(403, "Host is not allowed");
      const target = request.url ?? "/";
      if (!target.startsWith("/") || /^\/[/\\]/.test(target))
        throw new HttpError(400, "Invalid request target");
      const url = new URL(target, base);
      if (request.headers.origin) {
        let origin: URL;
        try {
          origin = new URL(request.headers.origin);
        } catch {
          throw new HttpError(403, "Origin is not allowed");
        }
        if (
          origin.host !== host.toLowerCase() ||
          !["http:", "https:"].includes(origin.protocol)
        )
          throw new HttpError(403, "Origin is not allowed");
      }
      const method = request.method ?? "GET",
        path = url.pathname;
      if (method === "GET" && path === "/live") {
        send(response, 200, { status: "alive" });
        return;
      }
      if (method === "GET" && path === "/health") {
        if (worker.unavailable) send(response, 503, { status: "unavailable" });
        else send(response, 200, { status: "ready" });
        return;
      }
      if (!path.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD")
          throw new HttpError(405, "Method is not allowed");
        const files: Record<string, [string, string]> = {
          "/": ["index.html", "text/html"],
          "/app.js": ["app.js", "text/javascript"],
          "/app.css": ["app.css", "text/css"],
          "/favicon.svg": ["favicon.svg", "image/svg+xml"],
        };
        const file = files[path];
        if (!file) throw new HttpError(404, "Not found");
        let content: Buffer;
        try {
          content = await readFile(join(staticDirectory, file[0]));
        } catch {
          throw new HttpError(
            503,
            "Build the web interface before starting CBZXL",
          );
        }
        response.writeHead(200, {
          "Content-Type": file[1] + "; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        response.end(method === "HEAD" ? undefined : content);
        return;
      }
      if (!authorized(request, config.token))
        throw new HttpError(401, "API token required");
      const input = ["POST", "PUT", "PATCH", "DELETE"].includes(method)
        ? await body(request)
        : {};
      // Re-read after the final await. A concurrent settings change can finish
      // while a POST body is still arriving.
      const library = activeLibrary(db, config.source);
      if (method === "GET" && path === "/api/overview") {
        const current =
          db
            .prepare(
              "SELECT * FROM runs WHERE library_id=? AND status IN ('running','stopping') ORDER BY started_at DESC LIMIT 1",
            )
            .get(library.id) ?? null;
        const previous =
          db
            .prepare(
              "SELECT * FROM runs WHERE library_id=? AND status NOT IN ('queued','running','stopping') ORDER BY coalesce(finished_at,started_at,queued_at) DESC LIMIT 1",
            )
            .get(library.id) ?? null;
        const queued = Number(
          db
            .prepare(
              "SELECT count(*) AS n FROM runs WHERE library_id=? AND status='queued'",
            )
            .get(library.id)!["n"],
        );
        send(response, 200, {
          library,
          issueRevision: issueRevision(db),
          totals: totals(db, library.id),
          snapshotId: db.prepare(
            "SELECT id FROM snapshots WHERE library_id=? AND recorded_at<=? ORDER BY recorded_at DESC,id DESC LIMIT 1",
          ).get(library.id, now())?.id ?? null,
          current,
          previous,
          queued,
          progress: worker.current,
          error: worker.error,
        });
        return;
      }
      if (method === "GET" && path === "/api/trends") {
        const days = numberSetting(
          url.searchParams.get("days") ?? undefined,
          90,
          1,
          3650,
          "days",
        );
        const end = Date.now();
        const since = new Date(end - days * 86400000).toISOString();
        const until = new Date(end).toISOString();
        // Imported snapshots can arrive out of order. Rank genuine UTC
        // measurements by time, using insertion order only to break ties.
        const points = db
          .prepare(`
            WITH ranked AS (
              SELECT id, row_number() OVER (
                PARTITION BY substr(recorded_at,1,10)
                ORDER BY recorded_at DESC,id DESC
              ) AS rank FROM snapshots
              WHERE library_id=? AND recorded_at BETWEEN ? AND ?
            )
            SELECT s.* FROM ranked JOIN snapshots s USING(id)
            WHERE rank=1 ORDER BY s.recorded_at
          `)
          .all(library.id, since, until);
        send(response, 200, {
          since,
          until,
          points: points.map((point) => ({
            ...point,
            formats: point["formats_json"]
              ? JSON.parse(String(point["formats_json"]))
              : null,
          })),
        });
        return;
      }
      if (path === "/api/schedule" && (method === "GET" || method === "PUT")) {
        if (method === "PUT") {
          checkVersion(input, getSchedule(db, library).version);
          // A reduced CPU_LIMIT must not prevent turning off an old schedule.
          const policy = runPolicy(input.policy, input.enabled === false ? 64 : config.threads);
          saveSchedule(db, library, input, policy);
        }
        send(response, 200, getSchedule(db, library));
        return;
      }
      if (path === "/api/settings" && (method === "GET" || method === "PATCH")) {
        if (method === "PATCH") {
          checkVersion(input, settings(db, library, config.effort).version);
          const name = text(input.name, "Library name", 100);
          const effort = numberSetting(input.effort, config.effort, 1, 10, "effort");
          if (typeof input.enabled !== "boolean")
            throw new HttpError(400, "enabled must be a boolean");
          updateSettings(db, library, name, input.enabled, effort);
          if (input.enabled && !library.enabled) worker.wake();
        }
        const current = method === "PATCH" ? activeLibrary(db, config.source) : library;
        send(response, 200, {
          ...(method === "PATCH" ? { ok: true } : {}),
          ...settings(db, current, config.effort),
          scheduleState: getSchedule(db, current),
          paths: {
            source: config.source,
            converted: config.converted ?? null,
            quarantine: config.quarantine ?? null,
          },
          limits: { threads: config.threads, memoryMb: config.memoryMb },
        });
        return;
      }
      if (method === "POST" && path === "/api/runs") {
        const policy = runPolicy(input.policy ?? {});
        const scope = input.scope ?? "changed";
        if (scope !== "changed" && scope !== "all")
          throw new HttpError(400, "scope must be changed or all");
        let archiveId: string | null = null;
        if (input.archiveId !== undefined) {
          archiveId = text(input.archiveId, "Archive ID", 200);
          const archive = archiveById(db, archiveId);
          if (
            !archive ||
            archive.library_id !== library.id ||
            archive.location === "quarantine" ||
            offline(config, archive.location, archive.status) ||
            archive.status === "missing"
          )
            throw new HttpError(409, "Archive is not available for processing");
        }
        requireQueueSpace(db, library.enabled);
        const id = enqueue(db, library, policy, scope, archiveId);
        worker.wake();
        send(response, 202, { id });
        return;
      }
      let match = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (method === "POST" && match) {
        if (
          !db
            .prepare("SELECT 1 FROM runs WHERE id=? AND library_id=?")
            .get(match[1]!, library.id)
        )
          throw new HttpError(404, "Run not found");
        send(response, 200, { cancelled: worker.cancel(match[1]!) });
        return;
      }
      if (method === "GET" && path === "/api/runs") {
        const { limit, offset } = page(url);
        send(response, 200, {
          items: db
            .prepare(
              "SELECT * FROM runs WHERE library_id=? ORDER BY queued_at DESC,id DESC LIMIT ? OFFSET ?",
            )
            .all(library.id, limit, offset),
        });
        return;
      }
      match = path.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && match) {
        const run = db
          .prepare("SELECT * FROM runs WHERE id=? AND library_id=?")
          .get(match[1]!, library.id);
        if (!run) throw new HttpError(404, "Run not found");
        const { limit, offset } = page(url);
        send(response, 200, {
          run,
          results: db
            .prepare(
              "SELECT * FROM results WHERE run_id=? ORDER BY id LIMIT ? OFFSET ?",
            )
            .all(match[1]!, limit, offset),
        });
        return;
      }
      if (method === "GET" && path === "/api/issues") {
        const { limit, offset } = page(url);
        const filter = issueFilter(url.searchParams.get("state") ?? "needs_review", url.searchParams.get("kind"));
        const { sql, params } = selectIssues(library.id, filter);
        const pageItems = db.prepare(`
          ${issueQuery}, a.id IN (${pendingArchiveIds}) AS pendingRetry,
            a.id IN (SELECT archive_id FROM transfers) AS pendingTransfer,
            (${failedArchive}) AS failedArchive
          ${sql} ORDER BY i.created_at DESC,i.id DESC LIMIT ? OFFSET ?
        `).all(config.converted ? 1 : 0, ...params, limit, offset);
        const retryCounts = pageRetryCounts(db, filter, pageItems
          .filter((i) => i.failedArchive && !i.pendingRetry)
          .map((i) => i.archive_id!));
        send(response, 200, {
          ...issueCounts(db, library.id, filter, config.converted),
          items: pageItems.map(({ failedArchive: _, ...issue }) => {
            const retryableIssues = retryCounts.get(issue.archive_id!) ?? 0;
            return {
              ...issue,
              retryable: issue.state === "needs_review" && retryableIssues > 0,
              retryableIssues,
              pendingRetry: !!issue.pendingRetry,
              pendingTransfer: !!issue.pendingTransfer,
              offline: offline(config, issue.location, issue.status),
            };
          }),
        });
        return;
      }
      if (method === "POST" && path === "/api/issues/batch") {
        const { action, all } = input;
        const filter = issueFilter(input.state, input.kind);
        if (action !== "review" && action !== "reopen" && action !== "retry")
          throw new HttpError(400, "Invalid batch action");
        if (filter.state !== (action === "reopen" ? "reviewed" : "needs_review"))
          throw new HttpError(400, "Invalid issue state for this action");
        const ids = batchIds(input);
        const version = text(input.version, "Selection version", 64);
        // Everything after the final body await is synchronous. No worker or
        // concurrent browser update can interleave validation with the write.
        const current = issueCounts(db, library.id, filter, config.converted);
        const selection = selectIssues(library.id, filter, ids.length ? ids : undefined, all === true);
        const matched = ids.length ? Number(db.prepare("SELECT count(*) n " + selection.sql)
          .get(...selection.params)!.n) : current.total;
        // A missing or out-of-filter exclusion would silently widen the batch.
        const expected = all === true ? current.total - ids.length : ids.length;
        if (!matched || current.version !== version || matched !== expected)
          throw new HttpError(409, "The issue selection changed. Refresh the list and try again.");
        if (action === "retry") {
          if (input.policy !== undefined || input.scope !== undefined || input.archiveId !== undefined)
            throw new HttpError(400, "Batch retries use only the selected archives in lossless mode");
          const { sql, params } = retrySelection(selection, config.converted);
          const first = db.prepare("SELECT a.id " + sql + " LIMIT 1").get(...params);
          if (!first) {
            send(response, 200, { matched, updated: 0, queued: 0, skipped: matched, id: null });
            return;
          }
          requireQueueSpace(db, library.enabled);
          const { id, queued } = transaction(db, () => {
            // Keep an explicit archive on the job too. An older worker must
            // never interpret an unfamiliar scope as a library-wide run.
            const id = enqueue(db, library, runPolicy({ mode: "lossless" }), "retry", String(first.id));
            const targets = db.prepare(`
              INSERT INTO retry_targets(run_id,archive_id,location,path,fingerprint)
              SELECT DISTINCT ?,a.id,a.location,a.path,a.fingerprint ${sql}
            `).run(id, ...params);
            if (!targets.changes) throw new Error("No retry targets were recorded");
            return { id, queued: Number(targets.changes) };
          });
          worker.wake();
          send(response, 202, { matched, updated: 0, queued, skipped: matched - queued, id });
          return;
        }
        const note = text(input.note, "Review note", 4000);
        const updated = reviewIssues(db, selection, action === "review" ? "reviewed" : "needs_review", note);
        send(response, 200, { matched, updated, queued: 0, skipped: 0, id: null });
        return;
      }
      match = path.match(/^\/api\/issues\/(\d+)$/);
      if ((method === "GET" || method === "PATCH") && match) {
        const id = match[1]!;
        const issue = db.prepare(issueQuery + visibleIssues + " AND i.id=?").get(library.id, id);
        if (!issue) throw new HttpError(404, "Issue not found");
        const version = issueVersion(issue);
        if (method === "GET") {
          const { limit, offset } = page(url);
          const events = db.prepare(
            "SELECT * FROM review_events WHERE issue_id=? ORDER BY id DESC LIMIT ? OFFSET ?",
          ).all(id, limit, offset);
          send(response, 200, {
            version,
            issue: { ...issue, offline: offline(config, issue.location, issue.status) },
            events,
          });
          return;
        }
        checkVersion(input, version);
        const state = input.state;
        if (state !== "reviewed" && state !== "needs_review")
          throw new HttpError(400, "state must be reviewed or needs_review");
        const note = text(input.note, "Review note", 4000);
        reviewIssues(db, { sql: visibleIssues + " AND i.id=?", params: [library.id, id] }, state, note);
        send(response, 200, { ok: true });
        return;
      }
      match = path.match(/^\/api\/archives\/([^/]+)$/);
      if (method === "GET" && match) {
        const archive = archiveById(db, match[1]!);
        if (!archive || archive.library_id !== library.id)
          throw new HttpError(404, "Archive not found");
        const { limit, offset } = page(url);
        send(response, 200, {
          archive: {
            ...archive,
            offline: offline(config, archive.location, archive.status),
            lastReplacement: db.prepare(`
              SELECT created_at,mode FROM results
              WHERE archive_id=? AND outcome='optimized'
              ORDER BY created_at DESC,id DESC LIMIT 1
            `).get(archive.id) ?? null,
          },
          results: db
            .prepare(
              "SELECT * FROM results WHERE archive_id=? ORDER BY id DESC LIMIT ? OFFSET ?",
            )
            .all(archive.id, limit, offset),
          pages: db
            .prepare(
              "SELECT * FROM pages WHERE archive_id=? ORDER BY id DESC LIMIT ? OFFSET ?",
            )
            .all(archive.id, limit, offset),
        });
        return;
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status =
        error instanceof HttpError
          ? error.status
          : /must be|policy is required|scope must/.test(String(error))
            ? 400
            : 500;
      if (status === 500) console.error(error);
      send(response, status, {
        error:
          status === 500
            ? "The operation failed; see the application log"
            : error instanceof Error
              ? error.message
              : String(error),
      });
    }
  });
}
