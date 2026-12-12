import assert from "node:assert/strict";
import { test } from "node:test";
import { IssueSelection } from "../web/issue-selection.ts";

const page = { total: 4, retryable: 2 };
const first = { id: 1, archive_id: "a", retryable: true, retryableIssues: 2 };
const duplicate = { ...first, id: 2 };
const offline = { id: 3, archive_id: "b", retryable: false, retryableIssues: 0 };

test("manual issue selection counts each eligible archive once across pages", () => {
  const selection = new IssueSelection();
  assert.deepEqual(selection.payload(), { ids: [] });
  selection.select(first, true);
  selection.select(duplicate, true);
  selection.select(offline, true);
  assert.deepEqual(selection.counts(page), { selected: 3, retryable: 1 });
  selection.select(first, false);
  assert.deepEqual(selection.counts(page), { selected: 2, retryable: 1 });
  assert.deepEqual(selection.payload(), { ids: [2, 3] });
});

test("excluding one duplicate leaves the other eligible in an all-matching selection", () => {
  const selection = new IssueSelection();
  selection.selectAll(true);
  assert.deepEqual(selection.payload(), { all: true });
  selection.select(first, false);
  assert.deepEqual(selection.counts(page), { selected: 3, retryable: 2 });
  assert.equal(selection.has(first.id), false);
  assert.equal(selection.has(duplicate.id), true);
  selection.select(duplicate, false);
  assert.deepEqual(selection.counts(page), { selected: 2, retryable: 1 });
  assert.deepEqual(selection.payload(), { all: true, excludeIds: [1, 2] });
  selection.select(duplicate, true);
  assert.deepEqual(selection.counts(page), { selected: 3, retryable: 2 });
  selection.selectAll(false);
  assert.deepEqual(selection.counts(page), { selected: 0, retryable: 0 });
  assert.deepEqual(selection.payload(), { ids: [] });
});
