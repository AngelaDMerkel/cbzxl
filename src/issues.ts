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

export function selectIssues(library: string, filter: IssueFilter, ids?: number[]) {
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
    sql += " AND i.id IN (SELECT value FROM json_each(?))";
    params.push(json(ids));
  }
  return { sql, params };
}

export type IssueSelection = ReturnType<typeof selectIssues>;

export function issueCounts(db: DatabaseSync, library: string, filter: IssueFilter) {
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
  const version = createHash("sha256")
    .update(json([library, filter.state, filter.kind, matching]))
    .digest("hex");
  return {
    version,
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
