import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { json, now, transaction } from "./database.ts";

// A historical issue with no archive can only be assigned unambiguously
// when the database holds just one library.
export const visibleIssues = `
  FROM issues i LEFT JOIN archives a ON a.id=i.archive_id
  WHERE (a.library_id=? OR (i.archive_id IS NULL AND (SELECT count(*) FROM libraries)=1))
`;

export interface IssueFilter {
  state: string;
  kind: string | null;
}

export function selectIssues(
  library: string,
  filter: IssueFilter,
  ids?: number[],
  exclude = false,
) {
  const params: SQLInputValue[] = [library];
  let sql = visibleIssues;
  if (filter.state !== "all") {
    sql += " AND i.state=?";
    params.push(filter.state);
  }
  if (filter.kind !== null) {
    sql += " AND i.kind=?";
    params.push(filter.kind);
  }
  if (ids) {
    sql += ` AND i.id ${exclude ? "NOT IN" : "IN"} (SELECT value FROM json_each(?))`;
    params.push(json(ids));
  }
  return { sql, params };
}

export type IssueSelection = ReturnType<typeof selectIssues>;

// Issues are retained. Inserts advance the high-water mark and edits advance
// the per-kind revisions. Polling needs no archive scan or eligibility digest.
export function issueRevision(db: DatabaseSync) {
  const row = db.prepare(`
    SELECT (SELECT max(id) FROM issues) AS newest,
      (SELECT sum(value) FROM meta WHERE key GLOB 'issue_edits:*') AS edits
  `).get()!;
  return json([row.newest, row.edits]);
}

export function issueVersion(issue: Record<string, unknown>) {
  // Include the diagnostic itself: updates can share a millisecond.
  return createHash("sha256").update(json(issue)).digest("hex");
}

function summarize(
  db: DatabaseSync,
  library: string,
  filter: IssueFilter,
  converted?: string,
) {
  // Include the library-wide tab counts in the same grouped read.
  const rows = db.prepare(`
    SELECT i.kind,
      count(*) FILTER (WHERE ?='all' OR i.state=?) AS count,
      max(i.id) FILTER (WHERE ?='all' OR i.state=?) AS newest,
      count(*) FILTER (WHERE i.state='needs_review') AS open,
      count(*) FILTER (WHERE i.state='reviewed') AS reviewed,
      (SELECT value FROM meta WHERE key='issue_edits:'||i.kind) AS edits
    ${visibleIssues} GROUP BY i.kind ORDER BY i.kind
  `).all(filter.state, filter.state, filter.state, filter.state, library);
  const counts = { needs_review: 0, reviewed: 0 };
  const kinds = [];
  const digest = createHash("sha256").update(json([library, filter.state, filter.kind, converted]));
  let total = 0;
  for (const { kind, count, newest, edits, open, reviewed } of rows) {
    counts.needs_review += Number(open);
    counts.reviewed += Number(reviewed);
    if (!count) continue;
    kinds.push({ kind, count });
    if (filter.kind !== null && kind !== filter.kind) continue;
    total += Number(count);
    digest.update(json([kind, count, newest, edits]));
  }

  // Preserve the exact archive identity guard, including a changed path or
  // fingerprint with unchanged counts. Group by rowid range so SQLite sends
  // at most 128 distinct archive identities to JS at a time on a cache miss.
  let retryable = 0;
  if (total && filter.state !== "reviewed") {
    const targets = retrySelection(selectIssues(library, filter), converted);
    const groups = db.prepare(`
      SELECT count(*) AS n, json_group_array(json_array(id,location,path,fingerprint) ORDER BY id) AS identities
      FROM (
        SELECT DISTINCT a.rowid AS num,a.id,a.location,a.path,a.fingerprint ${targets.sql}
      )
      GROUP BY num / 128 ORDER BY num / 128
    `);
    for (const group of groups.iterate(...targets.params)) {
      digest.update(String(group.identities));
      retryable += Number(group.n);
    }
  }
  return { version: digest.digest("hex"), retryable, total, kinds, counts };
}

// Only the active filter's summary is retained. The app owns an exclusive
// SQLite connection, so every local write is reflected in total_changes().
// Never expose or retain a summary from an uncommitted transaction.
const summaries = new WeakMap<DatabaseSync, {
  key: string; expires: number; value: ReturnType<typeof summarize>;
}>();

export function issueCounts(db: DatabaseSync, library: string, filter: IssueFilter, converted?: string) {
  if (db.isTransaction) return summarize(db, library, filter, converted);
  const changes = db.prepare("SELECT total_changes() n").get()!.n;
  const key = json([library, filter.state, filter.kind, converted, changes]);
  const cached = summaries.get(db);
  if (cached?.key === key && cached.expires > performance.now()) return cached.value;
  const value = summarize(db, library, filter, converted);
  summaries.set(db, { key, expires: performance.now() + 30_000, value });
  return value;
}

// Restrict duplicate counts to this page's archive IDs, using the covering
// index on (archive_id, kind, state) instead of revisiting the full queue.
export function pageRetryCounts(
  db: DatabaseSync,
  filter: IssueFilter,
  archiveIds: SQLInputValue[],
) {
  const counts = new Map<SQLInputValue, number>();
  if (!archiveIds.length || filter.state === "reviewed") return counts;
  const rows = db.prepare(`
    SELECT archive_id,count(*) AS linked FROM issues INDEXED BY issue_archive
    WHERE archive_id IN (SELECT value FROM json_each(?)) AND state='needs_review'
      AND (? IS NULL OR kind=?) GROUP BY archive_id
  `).all(json(archiveIds), filter.kind, filter.kind);
  for (const row of rows) counts.set(row.archive_id!, Number(row.linked));
  return counts;
}

export function reviewIssues(
  db: DatabaseSync,
  selection: IssueSelection,
  state: "reviewed" | "needs_review",
  note: string,
): number {
  const { sql, params } = selection;
  const at = now();
  return transaction(db, () => {
    // Preserve a pre-upgrade or imported note before its first edit.
    db.prepare(`
      INSERT INTO review_events(issue_id,state,note,created_at)
      SELECT i.id,i.state,i.note,i.updated_at ${sql}
      AND i.note<>'' AND NOT EXISTS (
        SELECT 1 FROM review_events WHERE issue_id=i.id
      ) ORDER BY i.id
    `).run(...params);
    db.prepare(`
      INSERT INTO review_events(issue_id,state,note,created_at)
      SELECT i.id,?,?,? ${sql} ORDER BY i.id
    `).run(state, note, at, ...params);
    return Number(db.prepare(`
      UPDATE issues SET state=?,note=?,updated_at=?
      WHERE id IN (SELECT i.id ${sql})
    `).run(state, note, at, ...params).changes);
  });
}

// These predicates apply to the advertised counts, the submitted selection
// and the worker's final eligibility check after earlier jobs have drained.
export const failedArchive = `
  a.status IN ('failed','deferred','blocked')
  AND length(a.fingerprint)=64 AND a.fingerprint NOT GLOB '*[^0-9a-f]*'
  AND (a.location='source' OR (?=1 AND a.location='converted'))
  AND a.id NOT IN (SELECT archive_id FROM transfers)
`;

// A second issue for an archive already in a pending retry must not enqueue
// a second copy. The worker checks its own targets without this exclusion.
export const pendingArchiveIds = `
  SELECT archive_id FROM retry_targets WHERE run_id IN (
    SELECT id FROM runs WHERE status IN ('queued','running','stopping')
  )
  UNION ALL
  SELECT archive_id FROM runs WHERE scope<>'retry' AND archive_id IS NOT NULL
    AND status IN ('queued','running','stopping')
`;

const retryableIssue = `
  i.state='needs_review' AND ${failedArchive}
  AND a.id NOT IN (${pendingArchiveIds})
`;

export function retrySelection(selection: IssueSelection, converted?: string) {
  return {
    sql: selection.sql + " AND " + retryableIssue,
    params: [...selection.params, converted ? 1 : 0],
  };
}
