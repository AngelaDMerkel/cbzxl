import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exists, identity, renameExclusive } from "../src/files.ts";

test("no-clobber publication skips occupied files, directories and broken symlinks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-move-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const from = join(dir, "new.cbz"),
    to = join(dir, "a book.cbz");
  await writeFile(from, "ready");
  const before = await identity(from);
  await writeFile(to, "incoming");
  await assert.rejects(renameExclusive(from, to), /already exists/);
  assert.equal(await readFile(to, "utf8"), "incoming");
  await rm(to);
  await mkdir(to);
  await assert.rejects(renameExclusive(from, to), /already exists/);
  await rm(to, { recursive: true });
  await symlink(join(dir, "missing"), to);
  await assert.rejects(renameExclusive(from, to), /already exists/);
  await rm(to);
  await renameExclusive(from, to);
  assert.equal((await identity(to)).ino, before.ino);
  assert.equal(await exists(from), false);
  assert.equal(await readFile(to, "utf8"), "ready");
});

test("only one simultaneous upload can claim the destination name", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-collision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = ["first", "second"];
  for (const name of names) await writeFile(join(dir, name), name);
  const dest = join(dir, "book 日本語.cbz");
  const results = await Promise.allSettled(
    names.map((name) => renameExclusive(join(dir, name), dest)),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const keep = names[results.findIndex((r) => r.status === "rejected")]!;
  assert.equal(await readFile(join(dir, keep), "utf8"), keep);
  assert.notEqual(await readFile(dest, "utf8"), keep);
});
