import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { contains } from "./config.ts";

export interface Identity {
  dev: string;
  ino: string;
  size: number;
  mtime: string;
  ctime: string;
}
export async function identity(path: string): Promise<Identity> {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error("Expected a regular file: " + path);
  const size = Number(info.size);
  if (!Number.isSafeInteger(size))
    throw new Error("File is too large to index safely");
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    size,
    mtime: String(info.mtimeNs),
    ctime: String(info.ctimeNs),
  };
}
export function sameIdentity(a: Identity, b: Identity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtime === b.mtime &&
    a.ctime === b.ctime
  );
}
export async function hashFile(
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // Reuse a bounded buffer. Larger sequential reads reduce round trips on
    // network mounts without keeping a whole archive in memory.
    const chunk = Buffer.allocUnsafe(512 * 1024);
    while (true) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk);
      signal?.throwIfAborted();
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}
const move = promisify(execFile);

// Node's rename overwrites a file which arrives after the last existence
// check. Use the system's no-clobber move on an adjacent, complete file.
// GNU mv may exit successfully after skipping a collision. macOS mv -n
// can race another move, so invoke Darwin's exclusive rename directly via
// the Python runtime in the Apple Command Line Tools. No shell or scripts
// from the user's environment are involved.
export async function renameExclusive(
  source: string,
  target: string,
): Promise<void> {
  const from = resolve(source);
  const to = resolve(target);
  const before = await identity(from);
  if (String((await stat(dirname(to), { bigint: true })).dev) !== before.dev)
    throw new Error("Publication must be staged on the destination filesystem");
  const occupied = await lstat(to).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (occupied) throw new Error("Destination already exists: " + to);
  const darwin = process.platform === "darwin";
  const args = darwin
    ? [
        "-I",
        "-S",
        "-c",
        `
import ctypes, os, sys
rename = ctypes.CDLL(None, use_errno=True).renamex_np
rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
RENAME_EXCL = 4
if rename(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), RENAME_EXCL):
    error = ctypes.get_errno()
    raise OSError(error, os.strerror(error))
`,
      ]
    : ["-nT"];
  await move(darwin ? "/usr/bin/python3" : "/bin/mv", [...args, from, to], {
    env: { LC_ALL: "C" },
    timeout: 60000,
    maxBuffer: 16384,
  });
  if (await exists(from))
    throw new Error("Destination already exists or move was skipped: " + to);
  const after = await identity(to);
  if (before.dev !== after.dev || before.ino !== after.ino)
    throw new Error("Published file was replaced during the move: " + to);
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
// Persist the entire path back to the library root. A previous attempt may
// have created these directories and failed before syncing their parents.
export async function syncArchivePath(
  path: string,
  archivePath: string,
): Promise<void> {
  await syncFile(path);
  const depth = relativePath(archivePath).split("/").length;
  let current = path;
  for (let i = 0; i < depth; i++) {
    current = dirname(current);
    await syncDirectory(current);
  }
}
export async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + "\n");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temporary, path);
  await syncDirectory(dirname(path));
}
export function relativePath(value: string): string {
  if (
    !value ||
    isAbsolute(value) ||
    value.includes("\0") ||
    value.includes("\\") ||
    /^[A-Za-z]:/.test(value)
  )
    throw new Error("Unsafe relative path");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw new Error("Unsafe relative path");
  return value;
}
async function pathWithSafeParents(
  root: string,
  relative: string,
  createParents = false,
): Promise<string> {
  const parts = relativePath(relative).split("/");
  let current = await realpath(root);
  if (current !== resolve(root))
    throw new Error("Configured directory changed through a symbolic link");
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error(
          "Archive path traverses a non-directory or symbolic link",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !createParents)
        throw error;
      await mkdir(current);
    }
    if (!contains(root, await realpath(current)))
      throw new Error("Archive path leaves its configured directory");
  }
  return join(current, parts.at(-1)!);
}

// For existing inputs identity() validates the leaf with lstat itself.
export async function inspectPath(root: string, relative: string) {
  const path = await pathWithSafeParents(root, relative);
  return { path, stamp: await identity(path) };
}

export async function safePath(
  root: string,
  relative: string,
  createParents = false,
): Promise<string> {
  const target = await pathWithSafeParents(root, relative, createParents);
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error("Archive target is not a regular file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return target;
}
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
export async function canonicalDestination(path: string): Promise<string> {
  await mkdir(dirname(resolve(path)), { recursive: true });
  return join(
    await realpath(dirname(resolve(path))),
    path.split(/[\\/]/).at(-1)!,
  );
}
