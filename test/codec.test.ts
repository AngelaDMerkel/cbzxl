import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveError, type ArchiveEntry } from "../src/archive.ts";
import { convertPage, findTools } from "../src/codec.ts";
import { configFromEnv, parsePolicy } from "../src/config.ts";
import { hashFile } from "../src/files.ts";

async function fixture(t: TestContext, format: "BMP" | "TIFF") {
  const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-codec-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = configFromEnv({
    SCRATCH_DIR: root,
    CPU_LIMIT: "1",
    MEMORY_LIMIT_MB: "128",
  });
  const tools = await findTools(config);
  const name = format === "BMP" ? "page.bmp" : "page.tif";
  const path = join(root, name);
  execFileSync(tools.imagemagick, [
    "-size", "256x256", "gradient:blue-white", "-depth", "8", path,
  ]);
  const entry: ArchiveEntry = {
    name,
    path,
    directory: false,
    size: (await fs.stat(path)).size,
    hash: await hashFile(path),
    format,
    mtime: new Date(),
    mode: 0o100644,
    compressed: false,
    comment: "",
  };
  return {
    entry,
    output: join(root, "book.jxl"),
    policy: parsePolicy({ effort: 1 }),
    config,
    tools,
  };
}

for (const format of ["BMP", "TIFF"] as const) {
  test(`a decoder that writes no output cannot verify a prepared ${format}`, async (t) => {
    const { entry, output, policy, config, tools } = await fixture(t, format);
    const decoder = join(config.scratch, "no-output-decoder");
    await fs.writeFile(decoder, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await assert.rejects(
      convertPage(entry, output, policy, { ...tools, decoder }, config),
      (error) => error instanceof ArchiveError && error.kind === "verification",
    );
  });
}
