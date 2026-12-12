// Run after pnpm build and pnpm exec playwright install chromium.
// PLAYWRIGHT_CHANNEL=chrome selects a local Chrome installation.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { configFromEnv, prepareDirectories } from "../src/config.ts";
import { now, openDatabase } from "../src/database.ts";
import { applicationServer } from "../src/http.ts";
import { activeLibrary, addIssue } from "../src/library.ts";
import { Worker } from "../src/worker.ts";

test("authenticated browser shows accurate history, navigable trends and valid run options", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-browser-"));
  const source = join(dir, "source");
  await mkdir(source);
  const config = await prepareDirectories(configFromEnv({
    SOURCE_DIR: source,
    SCRATCH_DIR: join(dir, "scratch"),
    API_TOKEN: "synthetic-browser-token",
  }));
  const db = openDatabase(":memory:");
  const library = activeLibrary(db, config.source);
  const worker = new Worker(db, config, {
    encoder: "unused", decoder: "unused", imagemagick: "unused",
  });
  const server = applicationServer(db, config, worker);
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await worker.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await worker.initialize();
  db.prepare(`
    INSERT INTO archives(id,library_id,path,location,status,lossy_state,created_at,updated_at)
      VALUES('book',?,'Book.cbz','source','optimized','lossless',?,?)
  `).run(library.id, now(), now());
  db.prepare(`
    INSERT INTO results(archive_id,path,outcome,mode,created_at)
      VALUES('book','Book.cbz','optimized','lossless',?)
  `).run(now());
  addIssue(db, "book", "inspection", "Check the replacement");
  const snapshot = db.prepare(`
    INSERT INTO snapshots(library_id,recorded_at,current_bytes,saved_bytes,formats_json)
      VALUES(?,?,1000000000,150000000,'{"JPEG XL":5}')
  `);
  const today = new Date();
  today.setUTCHours(12, 0, 0, 0);
  for (let i = 89; i >= 1; i--)
    snapshot.run(library.id, new Date(today.getTime() - i * 86400000).toISOString());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("http://127.0.0.1:" + (server.address() as AddressInfo).port);
    await page.getByLabel("API token").fill(config.token!);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.locator("#dialog").waitFor({ state: "hidden" });

    const plot = page.locator('#size-chart [role="slider"]');
    await plot.waitFor();
    assert.equal(await page.locator('.chart [tabindex="0"]').count(), 2);
    await plot.press("Home");
    assert.equal(await plot.getAttribute("aria-valuenow"), "1");
    await plot.press("ArrowRight");
    assert.equal(await plot.getAttribute("aria-valuenow"), "2");
    const point = await plot.getAttribute("aria-valuetext");
    // A poll replaces the charts while the user is inspecting an older day.
    snapshot.run(library.id, now());
    await page.locator('#size-chart [aria-valuemax="90"]').waitFor();
    assert.equal(await plot.evaluate((p) => p === document.activeElement), true);
    assert.equal(await plot.getAttribute("aria-valuetext"), point);
    await page.getByText("Format data table").click();
    await page.locator("#format-chart tbody tr").first().waitFor();
    assert.equal(await page.locator("#format-chart tbody tr").count(), 90);
    await page.setViewportSize({ width: 375, height: 812 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.locator("#attention-button").click();
    await page.getByRole("button", { name: "Book.cbz" }).click();
    await page.getByLabel("Review note").fill("Verified output and history");
    await page.getByRole("button", { name: "Mark reviewed" }).click();
    await page.getByLabel("Review filter").selectOption("all");
    await page.getByRole("button", { name: "Book.cbz" }).click();
    await page.getByText("Verified output and history", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Conversion history" }).click();
    await page.getByText(/Last accepted replacement/).waitFor();
    const history = await page.locator("#dialog-content").innerText();
    assert.match(history, /source · optimized/);
    assert.doesNotMatch(history, /Original kept/);
    await page.getByRole("button", { name: "Close dialog" }).click();

    await page.getByRole("button", { name: "Settings" }).click();
    await page.locator("#mode").selectOption("lossy");
    await page.getByLabel("Lossy distance").fill("4");
    await page.locator("#mode").selectOption("lossless");
    assert.ok(await page.locator('[name="distance"]').isDisabled());
    const posted = page.waitForResponse((r) =>
      r.request().method() === "POST" && r.url().endsWith("/api/runs"),
    );
    await page.getByRole("button", { name: "Start this run" }).click();
    const run = await posted;
    assert.equal(run.status(), 202);
    assert.deepEqual(run.request().postDataJSON().policy, { mode: "lossless" });
    await page.locator("#overview").waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
