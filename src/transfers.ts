import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import { ArchiveError } from "./archive.ts";
import type { Identity } from "./files.ts";
import {
  exists,
  hashFile,
  identity,
  safePath,
  sameIdentity,
  renameExclusive,
  syncArchivePath,
  syncDirectory,
  syncFile,
} from "./files.ts";
import { json, now, transaction } from "./database.ts";
import { addIssue, recordOutcome } from "./library.ts";
import type { TransferPayload } from "./library.ts";

interface Transfer {
  id: string;
  archive_id: string;
  source_path: string;
  target_path: string;
  temporary_path: string;
  source_hash: string;
  target_hash: string;
  kind: string;
  state: string;
  payload_json: string;
}
export async function unchanged(
  path: string,
  expected: Identity,
  hash: string,
  signal?: AbortSignal,
): Promise<void> {
  if (
    !sameIdentity(expected, await identity(path)) ||
    (await hashFile(path, signal)) !== hash ||
    !sameIdentity(expected, await identity(path))
  )
    throw new ArchiveError("changed", "Source changed before replacement");
}

export async function publish(
  db: DatabaseSync,
  source: string,
  target: string,
  candidate: string,
  expected: Identity,
  sourceHash: string,
  payload: TransferPayload,
): Promise<void> {
  await unchanged(source, expected, sourceHash);
  const id = randomUUID(),
    temporary = join(dirname(target), ".cbzxl-" + id + ".tmp");
  let recorded = false,
    staged = false;
  try {
    // The single worker owns the database. An unresolved intent reserves
    // its target even if publication was interrupted before the final move.
    if (db.prepare("SELECT 1 FROM transfers WHERE target_path=?").get(target))
      throw new Error("Destination already reserved by another transfer");
    if (source !== target && (await exists(target)))
      throw new Error("Destination already exists; source was preserved");
    await fs.copyFile(candidate, temporary, constants.COPYFILE_EXCL);
    staged = true;
    await fs.chmod(temporary, (await fs.stat(source)).mode & 0o777);
    await syncFile(temporary);
    // Persist staging before an interrupted in-place move can hide the source.
    if (source === target) await syncDirectory(dirname(temporary));
    const targetHash = await hashFile(temporary);
    if (targetHash !== payload.update.fingerprint)
      throw new Error("Staged output did not match the verified candidate");
    payload.stagedIdentity = await identity(temporary);
    payload.sourceIdentity = expected;
    await unchanged(source, expected, sourceHash);
    db.prepare(
      "INSERT INTO transfers(id,archive_id,source_path,target_path,temporary_path,source_hash,target_hash,kind,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      id,
      payload.outcome.archiveId,
      source,
      target,
      temporary,
      sourceHash,
      targetHash,
      payload.update.location,
      json(payload),
      now(),
    );
    recorded = true;
    await finish(db, {
      id,
      archive_id: payload.outcome.archiveId,
      source_path: source,
      target_path: target,
      temporary_path: temporary,
      source_hash: sourceHash,
      target_hash: targetHash,
      kind: payload.update.location,
      state: "prepared",
      payload_json: json(payload),
    });
  } finally {
    if (!recorded && staged) await fs.rm(temporary, { force: true });
  }
}

interface Journal extends TransferPayload {
  stagedIdentity: Identity;
  sourceIdentity: Identity;
  holding?: { path: string; dev: string; ino: string };
}

// A rename changes ctime. Check the inode and the original
// contents, then require the full identity to stay stable across the read.
async function verified(
  path: string,
  expected: Identity,
  hash: string,
): Promise<Identity> {
  const current = await identity(path);
  if (
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.size !== expected.size ||
    current.mtime !== expected.mtime
  )
    throw new Error("Transfer file was replaced or modified: " + path);
  await unchanged(path, current, hash);
  return current;
}

async function requireCurrent(path: string, expected: Identity) {
  if (!sameIdentity(await identity(path), expected))
    throw new Error("Transfer file changed during publication: " + path);
}

function holdingPrefix(transfer: Transfer) {
  return join(dirname(transfer.source_path), ".cbzxl-" + transfer.id + "-");
}

async function originalPath(
  transfer: Transfer,
  payload: Journal,
): Promise<string | undefined> {
  const holding = payload.holding;
  if (!holding) return;
  if (
    dirname(holding.path) !== dirname(transfer.source_path) ||
    !holding.path.startsWith(holdingPrefix(transfer))
  )
    throw new Error("Unexpected transfer holding directory");
  const info = await fs.lstat(holding.path, { bigint: true }).catch((error) => {
    if (transfer.state === "committed" && error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (
    !info.isDirectory() ||
    String(info.dev) !== holding.dev ||
    String(info.ino) !== holding.ino
  )
    throw new Error("Transfer holding directory was replaced");
  return join(holding.path, "original");
}

// Claim the original by moving it into a private directory on the same
// filesystem. A path check followed by unlink or overwrite would still race
// a new edition arriving between the two operations.
async function holdSource(
  db: DatabaseSync,
  transfer: Transfer,
  payload: Journal,
  published?: Identity,
) {
  const source = transfer.source_path;
  if (!payload.holding) {
    const path = await fs.mkdtemp(holdingPrefix(transfer));
    const info = await fs.lstat(path, { bigint: true });
    await syncDirectory(dirname(source));
    payload.holding = { path, dev: String(info.dev), ino: String(info.ino) };
    db.prepare("UPDATE transfers SET payload_json=? WHERE id=?").run(
      json(payload),
      transfer.id,
    );
  }
  const original = (await originalPath(transfer, payload))!;
  // If an upload has claimed the old source name since the interruption,
  // keep it separate from the already-held edition.
  const moving = !(await exists(original)) && (await exists(source));
  if (moving) {
    await unchanged(source, payload.sourceIdentity, transfer.source_hash);
    if ((await fs.readdir(dirname(original))).length)
      throw new Error("Original holding path is occupied");
    if (published) await requireCurrent(transfer.target_path, published);
    await fs.rename(source, original);
  }
  await syncDirectory(dirname(original));
  await syncDirectory(dirname(source));
  try {
    return await verified(
      original,
      payload.sourceIdentity,
      transfer.source_hash,
    );
  } catch (error) {
    // A different source won the race. Restore it without replacing a newer
    // name. If that is impossible the journal still owns the displaced copy.
    if (
      moving &&
      (await fs.lstat(original)).isFile() &&
      !(await exists(source))
    ) {
      await renameExclusive(original, source);
      await syncDirectory(dirname(source));
    }
    throw error;
  }
}

// If an uploader replaces the destination at the last possible instant, an
// open descriptor still names the displaced original. Only the conflict path
// needs another copy. Leave it in the journal's private directory for review.
async function retireOriginal(
  original: string,
  held: Identity,
  target: string,
  published: Identity,
) {
  const handle = await fs.open(
    original,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    await requireCurrent(original, held);
    await requireCurrent(target, published);
    await fs.unlink(original);
    try {
      await requireCurrent(target, published);
    } catch (error) {
      const saved = await fs.open(original, "wx", 0o600);
      try {
        for await (const chunk of handle.createReadStream({ autoClose: false }))
          await saved.writeFile(chunk);
        await saved.sync();
      } finally {
        await saved.close();
      }
      await syncDirectory(dirname(original));
      throw error;
    }
  } finally {
    await handle.close();
  }
}

async function finish(db: DatabaseSync, transfer: Transfer): Promise<void> {
  const payload = JSON.parse(transfer.payload_json) as Journal;
  if (
    !payload?.outcome ||
    !payload.update ||
    payload.outcome.archiveId !== transfer.archive_id ||
    payload.update.fingerprint !== transfer.target_hash ||
    !payload.stagedIdentity ||
    !payload.sourceIdentity ||
    payload.stagedIdentity.size !== payload.update.size ||
    !Number.isSafeInteger(payload.update.size) ||
    payload.update.size < 0 ||
    !Array.isArray(payload.outcome.pages) ||
    payload.update.location !== transfer.kind ||
    !db
      .prepare(
        "SELECT 1 FROM runs r JOIN archives a ON a.library_id=r.library_id " +
          "WHERE r.id=? AND a.id=? AND a.path=?",
      )
      .get(payload.outcome.runId, transfer.archive_id, payload.outcome.path)
  )
    throw new Error("Transfer history is incomplete or invalid");
  const {
    source_path: source,
    target_path: target,
    temporary_path: stage,
  } = transfer;
  const inplace = source === target;
  const committed = transfer.state === "committed";
  const current = (await exists(target)) ? await identity(target) : undefined;
  const staged = payload.stagedIdentity;
  let held: Identity | undefined;
  if (current?.dev !== staged.dev || current.ino !== staged.ino) {
    if (current && (!inplace || committed))
      throw new Error("Destination already exists; source was preserved");
    // A move consumes staging. If an external cleanup removes the new file
    // before commit, restore the verified source and let the next scan retry.
    if (!current && !committed && !(await exists(stage))) {
      const saved = await originalPath(transfer, payload);
      if (saved && (await exists(saved))) {
        await verified(saved, payload.sourceIdentity, transfer.source_hash);
        await renameExclusive(saved, source);
      }
      await verified(source, payload.sourceIdentity, transfer.source_hash);
      await syncArchivePath(source, payload.outcome.path);
      transaction(db, () => {
        db.prepare(
          "UPDATE archives SET status='deferred',updated_at=? WHERE id=?",
        ).run(now(), transfer.archive_id);
        db.prepare("DELETE FROM transfers WHERE id=?").run(transfer.id);
        addIssue(
          db,
          transfer.archive_id,
          "publication_interrupted",
          "Output is no longer available. Source preserved for a fresh scan.",
        );
      });
      if (saved) await fs.rmdir(dirname(saved));
      return;
    }
    await verified(stage, staged, transfer.target_hash);
    if (!committed && inplace) {
      held = await holdSource(db, transfer, payload);
    } else if (!committed && !payload.holding) {
      await unchanged(source, payload.sourceIdentity, transfer.source_hash);
    }
    // Staging is adjacent to the destination, including for routed output.
    // Never overwrite an upload which claimed the name during verification.
    await renameExclusive(stage, target);
  }
  await syncArchivePath(target, payload.outcome.path);
  const published = await verified(target, staged, transfer.target_hash);
  if (!committed) {
    markPublished(db, transfer, payload);
    if (!inplace && (payload.holding || (await exists(source))))
      held = await holdSource(db, transfer, payload, published);
  }

  const original = await originalPath(transfer, payload);
  if (original && !held && (!committed || (await exists(original))))
    held = await verified(
      original,
      payload.sourceIdentity,
      transfer.source_hash,
    );
  if (original && held) await requireCurrent(original, held);
  await requireCurrent(target, published);
  if (!committed) {
    // Do not drop the journal with the history write. A crash during cleanup
    // must resume only cleanup, never replay the counters or move a new file.
    payload.update.identityJson = json(published);
    transaction(db, () => {
      recordOutcome(db, payload.outcome, payload.update);
      db.prepare("UPDATE transfers SET state='committed' WHERE id=?").run(
        transfer.id,
      );
    });
  }
  if (await exists(stage)) {
    await requireCurrent(stage, published);
    await requireCurrent(target, published);
    await fs.unlink(stage);
  }
  await syncDirectory(dirname(target));
  // Old journals can contain an additional name for the staged inode.
  const final = await verified(target, staged, transfer.target_hash);
  if (original) {
    if (held) await retireOriginal(original, held, target, final);
    await syncDirectory(dirname(original));
    await fs.rmdir(dirname(original));
  }
  await syncDirectory(dirname(source));
  await requireCurrent(target, final);
  transaction(db, () => {
    db.prepare("UPDATE archives SET identity_json=? WHERE id=?").run(
      json(final),
      transfer.archive_id,
    );
    db.prepare("DELETE FROM transfers WHERE id=?").run(transfer.id);
  });
}

function markPublished(db: DatabaseSync, transfer: Transfer, payload: Journal) {
  // A verified routed target can supersede an earlier generation removed
  // after discovery. Preserve the old history and respect pending transfers.
  transaction(db, () => {
    if (transfer.source_path !== transfer.target_path) {
      const previous = db
        .prepare(
          `
        SELECT id FROM archives WHERE location=? AND status<>'missing' AND id<>?
        AND (library_id,path)=(SELECT library_id,path FROM archives WHERE id=?)
      `,
        )
        .get(payload.update.location, transfer.archive_id, transfer.archive_id);
      if (
        db
          .prepare(
            `
        SELECT 1 FROM transfers WHERE id<>?
        AND (source_path=? OR target_path=? OR archive_id=?)
      `,
          )
          .get(
            transfer.id,
            transfer.target_path,
            transfer.target_path,
            previous?.id ?? null,
          )
      )
        throw new Error("Destination is reserved by another transfer");
      if (previous)
        db.prepare(
          "UPDATE archives SET status='missing',updated_at=? WHERE id=?",
        ).run(now(), previous.id!);
    }
    db.prepare("UPDATE transfers SET state='published' WHERE id=?").run(
      transfer.id,
    );
  });
}

export async function recoverTransfers(
  db: DatabaseSync,
  config: Config,
): Promise<Set<string>> {
  const blocked = new Set<string>();
  for (const transfer of db
    .prepare("SELECT * FROM transfers ORDER BY created_at")
    .all() as unknown as Transfer[]) {
    try {
      const payload = JSON.parse(transfer.payload_json) as Journal;
      const path = payload.outcome.path;
      const root =
        transfer.kind === "source"
          ? config.source
          : transfer.kind === "converted"
            ? config.converted
            : transfer.kind === "quarantine"
              ? config.quarantine
              : undefined;
      const inplace = transfer.source_path === transfer.target_path;
      if (
        !root ||
        (inplace && transfer.kind === "quarantine") ||
        (await safePath(root, path)) !== transfer.target_path ||
        (!inplace &&
          (await safePath(config.source, path)) !== transfer.source_path) ||
        dirname(transfer.temporary_path) !== dirname(transfer.target_path) ||
        basename(transfer.temporary_path) !== ".cbzxl-" + transfer.id + ".tmp"
      )
        throw new Error("Transfer paths do not match the configured library");
      if (await exists(transfer.temporary_path))
        await identity(transfer.temporary_path);
      await finish(db, transfer);
    } catch (error) {
      blocked.add(transfer.source_path);
      blocked.add(transfer.target_path);
      db.prepare(
        "UPDATE transfers SET state='blocked' WHERE id=? AND state<>'committed'",
      ).run(transfer.id);
      addIssue(
        db,
        transfer.archive_id,
        "transfer_conflict",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return blocked;
}
