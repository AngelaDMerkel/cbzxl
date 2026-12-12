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

export function issueCounts(
  db: DatabaseSync,
  library: string,
  filter: IssueFilter,
  converted?: string,
  pageArchives?: ReadonlySet<SQLInputValue>,
) {
  const state = selectIssues(library, { ...filter, kind: null });
  // Read only a summary per failure type, even for very large queues.
  // New issues change the count and high-water mark. An edit to an existing
  // issue increments its type's revision, including same-millisecond edits.
  const rows = db.prepare(`
    SELECT i.kind,count(*) AS count,max(i.id) AS newest,
      (SELECT value FROM meta WHERE key='issue_edits:'||i.kind) AS edits
    ${state.sql} GROUP BY i.kind ORDER BY i.kind
  `).all(...state.params);
  const matching = rows.filter((row) => filter.kind === null || row.kind === filter.kind);
  const digest = createHash("sha256").update(json([library, filter.state, filter.kind, matching]));
  // Queue and inventory changes can expand the retry set without an issue
  // edit. Bind the selection to the eligible archives shown at preview time.
  // Reuse the eligibility pass for cross-page duplicate counts. Only retain
  // counts for the archives on this page, regardless of the selection size.
  const retryCounts = new Map<SQLInputValue, number>();
  let retryable = 0;
  if (filter.state !== "reviewed") {
    const targets = retrySelection(selectIssues(library, filter), converted);
    const rows = db.prepare(`
      SELECT a.id,a.location,a.path,a.fingerprint,count(*) AS linked
      ${targets.sql} GROUP BY a.id ORDER BY a.id
    `);
    for (const row of rows.iterate(...targets.params)) {
      const { linked, ...archive } = row;
      digest.update(json(archive));
      if (pageArchives?.has(row.id!)) retryCounts.set(row.id!, Number(linked));
      retryable++;
    }
  }
  return {
    version: digest.digest("hex"),
    retryable,
    retryCounts,
    total: matching.reduce((sum, row) => sum + Number(row.count), 0),
    kinds: rows.map(({ kind, count }) => ({ kind, count })),
  };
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
      )
    `).run(...params);
    db.prepare(`
      INSERT INTO review_events(issue_id,state,note,created_at)
      SELECT i.id,?,?,? ${sql}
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
