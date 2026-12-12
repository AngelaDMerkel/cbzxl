import { blake2b } from "@noble/hashes/blake2.js";
import { blake3 } from "@noble/hashes/blake3.js";
import type { DatabaseSync } from "node:sqlite";
import yauzl from "yauzl";
import type { Config } from "./config.ts";

// Imports are immutable while the app owns the database. Build a per-connection
// lookup from the original records so previously migrated v6 databases work too.
const indexed = new WeakSet<DatabaseSync>();
function indexLegacySignatures(db: DatabaseSync): void {
  if (indexed.has(db)) return;
  db.exec(`
    CREATE TEMP TABLE legacy_signatures AS
      WITH history AS (
        SELECT id, library_id, size,
          CAST(coalesce(json_extract(legacy_json, '$.current_size'),
                        json_extract(legacy_json, '$.final_size')) AS INTEGER) AS imported_size,
          lower(coalesce(json_extract(legacy_json, '$.content_fingerprint'),
                         json_extract(legacy_json, '$.fingerprint'))) AS digest
        FROM archives
        WHERE legacy_json <> '{}' AND lossy_state IN ('lossy', 'unknown')
      )
      SELECT id, library_id, coalesce(imported_size, size) AS size,
        imported_size IS NOT NULL AS recorded_size,
        CASE WHEN length(digest) IN (40, 64) AND digest NOT GLOB '*[^0-9a-f]*'
          THEN CASE length(digest) WHEN 40 THEN 'blake2b-160:' ELSE 'blake3:' END || digest
        END AS signature
      FROM history;
    -- Older records can have the imported size only in archives.size.
    -- Preserve that one fact before discovery can adopt another file's SHA.
    -- Leave precise legacy signatures and independently known SHAs alone.
    INSERT OR IGNORE INTO meta(key, value)
      SELECT 'legacy_unresolved_size:' || s.id, s.size
      FROM legacy_signatures s JOIN archives a ON a.id=s.id
      WHERE NOT s.recorded_size AND s.signature IS NULL AND s.size IS NOT NULL
        AND (a.fingerprint IS NULL OR length(a.fingerprint)<>64
             OR lower(a.fingerprint) GLOB '*[^0-9a-f]*');
    UPDATE legacy_signatures AS s
      SET size=CAST(m.value AS INTEGER), recorded_size=1
      FROM meta m
      WHERE NOT s.recorded_size AND s.signature IS NULL
        AND m.key='legacy_unresolved_size:' || s.id;

    CREATE INDEX temp.legacy_lookup ON legacy_signatures(library_id, signature);
    CREATE INDEX temp.legacy_size ON legacy_signatures(library_id, size)
      WHERE signature IS NULL;
  `);
  indexed.add(db);
}

function uint64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

// Both legacy formats hash the ZIP central directory in order, including
// directories and metadata files. Rust can also carry earlier Python digests.
async function signatures(
  path: string,
  size: number,
  config: Config,
  signal: AbortSignal,
): Promise<[string, string]> {
  const python = blake2b
    .create({ dkLen: 20 })
    .update(Buffer.from(String(size)));
  const rust = blake3.create().update(uint64(size));
  const zip = await yauzl.openPromise(path, { autoClose: false });
  try {
    if (zip.entryCount > config.maxEntries)
      throw new Error("Entry limit exceeded");
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = Buffer.from(entry.fileName.replaceAll("\\", "/"));
      const crc = Buffer.alloc(4);
      crc.writeUInt32LE(entry.crc32);
      python
        .update(name)
        .update(
          Buffer.from(
            `:${entry.crc32}:${entry.uncompressedSize}:${entry.compressedSize}:${entry.compressionMethod};`,
          ),
        );
      rust
        .update(name)
        .update(crc)
        .update(uint64(entry.uncompressedSize))
        .update(uint64(entry.compressedSize));
    }
    return [
      "blake2b-160:" + Buffer.from(python.digest()).toString("hex"),
      "blake3:" + Buffer.from(rust.digest()).toString("hex"),
    ];
  } finally {
    zip.close();
  }
}

export async function legacyProtection(
  db: DatabaseSync,
  library: string,
  path: string,
  size: number,
  config: Config,
  signal: AbortSignal,
): Promise<"lossy" | "unknown" | undefined> {
  indexLegacySignatures(db);
  const signed = db.prepare(
    "SELECT 1 FROM legacy_signatures WHERE library_id=? AND signature IS NOT NULL LIMIT 1",
  ).get(library);
  if (signed) {
    if (size > config.maxArchiveBytes) return "unknown";
    let keys: [string, string];
    try {
      keys = await signatures(path, size, config, signal);
    } catch {
      signal.throwIfAborted();
      // The normal reader diagnoses invalid or unsupported files.
      return "unknown";
    }
    const match = db.prepare(`
      SELECT a.lossy_state FROM legacy_signatures s JOIN archives a ON a.id=s.id
      WHERE s.library_id=? AND s.signature IN (?,?)
      ORDER BY (a.lossy_state='lossy') DESC LIMIT 1
    `).get(library, ...keys);
    if (match) return match.lossy_state === "lossy" ? "lossy" : "unknown";
  }

  // An old book can move before its first scan. Without a usable signature,
  // an equal byte count is ambiguous, never proof of a lossy conversion.
  // A SHA learned by scanning the old path can identify a replacement of
  // exactly the same size. It cannot resolve the original import. Preserve
  // the recorded byte count across scans, including after a lossless rewrite.
  // For records without an imported size, use only unresolved live evidence.
  const unresolved = db.prepare(`
    SELECT 1 FROM legacy_signatures s JOIN archives a ON a.id=s.id
    WHERE s.library_id=? AND s.size=? AND s.signature IS NULL
      AND (s.recorded_size OR a.fingerprint IS NULL OR length(a.fingerprint)<>64
           OR lower(a.fingerprint) GLOB '*[^0-9a-f]*')
    LIMIT 1
  `).get(library, size);
  return unresolved ? "unknown" : undefined;
}
