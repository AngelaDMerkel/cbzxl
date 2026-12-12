import { availableParallelism } from "node:os";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { syncDirectory } from "./files.ts";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";

export interface Config {
  source: string;
  converted?: string;
  quarantine?: string;
  database: string;
  scratch: string;
  host: string;
  allowedHosts: string[];
  port: number;
  token?: string;
  threads: number;
  memoryMb: number;
  effort: number;
  stableSeconds: number;
  maxArchiveBytes: number;
  maxEntries: number;
  commandSeconds: number;
}

export function numberSetting(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "number" && typeof value !== "string")
    throw new Error(name + " must be a number");
  const result = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new Error(
      name + " must be an integer between " + min + " and " + max,
    );
  return result;
}

function allowedHosts(value?: string): string[] {
  if (!value?.trim()) return [];
  return value.split(",").map((item) => {
    const host = item.trim().toLowerCase();
    if (
      !/^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/.test(host) ||
      !URL.canParse("http://" + host)
    )
      throw new Error("ALLOWED_HOSTS must contain hostnames or IPs without ports");
    return new URL("http://" + host).hostname;
  });
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const optionalPath = (key: string) =>
    env[key]?.trim() ? resolve(env[key]!.trim()) : undefined;
  return {
    source: resolve(env.SOURCE_DIR?.trim() || "./comics"),
    converted: optionalPath("CONVERTED_DIR"),
    quarantine: optionalPath("QUARANTINE_DIR"),
    database: resolve(env.DB_PATH?.trim() || "./data/cbzxl.sqlite3"),
    scratch: resolve(env.SCRATCH_DIR?.trim() || "./data/work"),
    host: env.HOST?.trim() || "127.0.0.1",
    allowedHosts: allowedHosts(env.ALLOWED_HOSTS),
    port: numberSetting(env.PORT, 5000, 1, 65535, "PORT"),
    token: env.API_TOKEN?.trim() || undefined,
    threads: numberSetting(
      env.CPU_LIMIT,
      Math.min(2, availableParallelism()),
      1,
      64,
      "CPU_LIMIT",
    ),
    memoryMb: numberSetting(
      env.MEMORY_LIMIT_MB,
      2048,
      128,
      65536,
      "MEMORY_LIMIT_MB",
    ),
    effort: numberSetting(env.ENCODER_EFFORT, 7, 1, 10, "ENCODER_EFFORT"),
    stableSeconds: numberSetting(
      env.ARCHIVE_STABLE_SECONDS,
      2,
      0,
      3600,
      "ARCHIVE_STABLE_SECONDS",
    ),
    maxArchiveBytes:
      numberSetting(env.MAX_ARCHIVE_MB, 8192, 1, 65536, "MAX_ARCHIVE_MB") *
      1024 ** 2,
    maxEntries: numberSetting(
      env.MAX_ARCHIVE_ENTRIES,
      10000,
      1,
      100000,
      "MAX_ARCHIVE_ENTRIES",
    ),
    commandSeconds: numberSetting(
      env.COMMAND_TIMEOUT_SECONDS,
      600,
      1,
      86400,
      "COMMAND_TIMEOUT_SECONDS",
    ),
  };
}

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}

export async function prepareDirectories(config: Config): Promise<Config> {
  if (!(await stat(config.source)).isDirectory())
    throw new Error("SOURCE_DIR must be a directory");
  await access(config.source, constants.R_OK | constants.W_OK);
  const source = await realpath(config.source);
  await mkdir(config.scratch, { recursive: true });
  for (const path of [config.converted, config.quarantine]) {
    if (!path) continue;
    const first = await mkdir(path, { recursive: true });
    if (!first) continue;
    // Persist the new directory entries up to the first existing ancestor.
    for (let child = resolve(path); ; child = dirname(child)) {
      await syncDirectory(dirname(child));
      if (child === resolve(first) || child === dirname(child)) break;
    }
  }
  const converted = config.converted
    ? await realpath(config.converted)
    : undefined;
  const quarantine = config.quarantine
    ? await realpath(config.quarantine)
    : undefined;
  const scratch = await realpath(config.scratch);
  for (const [name, path] of [
    ["CONVERTED_DIR", converted],
    ["QUARANTINE_DIR", quarantine],
  ] as const) {
    if (!path) continue;
    if (contains(path, source))
      throw new Error(name + " must not equal or contain SOURCE_DIR");
    await access(path, constants.R_OK | constants.W_OK);
  }
  if (
    converted &&
    quarantine &&
    (contains(converted, quarantine) || contains(quarantine, converted))
  ) {
    throw new Error("CONVERTED_DIR and QUARANTINE_DIR must not overlap");
  }
  if (
    [source, converted, quarantine].some(
      (path) => path && (contains(path, scratch) || contains(scratch, path)),
    )
  ) {
    throw new Error(
      "SCRATCH_DIR must be separate from the library directories",
    );
  }
  // An existing scratch directory can be readable, yet mounted read-only.
  const probe = resolve(scratch, ".cbzxl-check-" + randomUUID());
  const file = await open(probe, "wx", 0o600);
  try {
    await file.writeFile("cbzxl");
    await file.sync();
  } finally {
    try {
      await file.close();
    } finally {
      await unlink(probe);
    }
  }
  return { ...config, source, converted, quarantine, scratch };
}

export interface Policy {
  mode: "lossless" | "lossy";
  effort: number;
  distance: number;
  threads?: number;
}
export function parsePolicy(value: unknown, defaultEffort = 7, maxThreads = 64): Policy {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("A conversion policy is required");
  const input = value as Record<string, unknown>;
  const mode = input.mode ?? "lossless";
  if (mode !== "lossless" && mode !== "lossy")
    throw new Error("mode must be lossless or lossy");
  const effort = numberSetting(input.effort, defaultEffort, 1, 10, "effort");
  const distance = mode === "lossless" ? 0 : (input.distance ?? 0.5);
  if (
    typeof distance !== "number" ||
    !Number.isFinite(distance) ||
    distance < 0 ||
    distance > 3 ||
    (mode === "lossy" && distance === 0)
  ) {
    throw new Error("Lossy distance must be greater than 0 and at most 3");
  }
  const policy: Policy = { mode, effort, distance };
  if (input.threads !== undefined) {
    if (typeof input.threads !== "number")
      throw new Error("CPU threads must be a number");
    policy.threads = numberSetting(input.threads, maxThreads, 1, maxThreads, "CPU threads");
  }
  return policy;
}

// The installation's CPU limit may have fallen since this run was queued.
export function runThreads(policy: Policy, config: Config): number {
  return Math.min(policy.threads ?? config.threads, config.threads);
}
