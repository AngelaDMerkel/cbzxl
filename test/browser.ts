// Run after pnpm build and pnpm exec playwright install chromium.
// PLAYWRIGHT_CHANNEL=chrome selects a local Chrome installation.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Browser } from "playwright";
import { writeArchive } from "../src/archive.ts";
import { configFromEnv, prepareDirectories } from "../src/config.ts";
import { now, openDatabase } from "../src/database.ts";
import { hashFile } from "../src/files.ts";
import { applicationServer } from "../src/http.ts";
import { activeLibrary, addIssue } from "../src/library.ts";
import { Worker } from "../src/worker.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-browser-"));
  const source = join(dir, "source");
  await mkdir(source);
  const config = await prepareDirectories(configFromEnv({
    SOURCE_DIR: source,
    SCRATCH_DIR: join(dir, "scratch"),
    API_TOKEN: "synthetic-browser-token",
    CPU_LIMIT: "2",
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
  async function connect(browser: Browser) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto("http://127.0.0.1:" + (server.address() as AddressInfo).port);
    await page.getByLabel("API token").fill(config.token!);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.locator("#dialog").waitFor({ state: "hidden" });
    return { page, errors };
  }
  return { db, config, library, worker, connect };
}

test("authenticated browser shows accurate history, navigable trends and valid run options", async (t) => {
  const { db, config, library, connect } = await fixture(t);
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
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);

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
    const openBook = async () => {
      await page.getByRole("button", { name: "Book.cbz", exact: true }).click();
      await page.getByRole("button", { name: "Review item", exact: true }).click();
    };
    await openBook();
    await page.getByLabel("Review note").fill("Verified output and history");
    await page.getByRole("button", { name: "Mark reviewed" }).click();
    await page.locator("#issues-reviewed").click();
    await openBook();
    await page.getByText("Verified output and history", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Conversion history" }).click();
    await page.getByText(/Last accepted replacement/).waitFor();
    const history = await page.locator("#dialog-content").innerText();
    assert.match(history, /source · optimized/);
    assert.doesNotMatch(history, /Original kept/);
    await page.getByRole("button", { name: "Close dialog" }).click();

    await page.getByRole("button", { name: "Settings" }).click();
    const once = page.locator("#options-form");
    const schedule = page.locator("#schedule-form");
    const tab = async (name: string) => {
      const button = page.getByRole("tab", { name, exact: true });
      await button.click();
      assert.equal(await button.getAttribute("aria-selected"), "true");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    const saveSchedule = async () => {
      const saved = page.waitForResponse((r) =>
        r.request().method() === "PUT" && r.url().endsWith("/api/schedule"),
      );
      await schedule.getByRole("button", { name: "Save schedule" }).click();
      const response = await saved;
      assert.equal(response.status(), 200);
      return response.json();
    };
    await page.locator("#settings-form").waitFor();
    await tab("Run once");
    assert.equal(await once.locator("[name=scope]").inputValue(), "changed");
    assert.equal(await once.locator("[name=mode]").inputValue(), "lossless");
    assert.equal(await once.locator("[name=threads]").inputValue(), "");
    assert.equal(await once.locator("[name=effort]").inputValue(), String(config.effort));
    await once.locator("[name=scope]").selectOption("all");
    await once.locator("[name=effort]").fill("4");
    await once.locator("[name=threads]").selectOption("1");
    await once.locator("[name=mode]").selectOption("lossy");
    await once.locator("[name=distance]").fill("4");
    await once.locator("[name=mode]").selectOption("lossless");
    assert.ok(await once.locator("[name=distance]").isDisabled());

    await tab("Schedule");
    const enabled = schedule.locator("[name=enabled]");
    assert.equal(await enabled.isChecked(), false);
    await enabled.check();
    await schedule.locator("[name=kind]").selectOption("weekly");
    await schedule.getByRole("button", { name: "Every day" }).click();
    assert.equal(await schedule.locator("[name=days]:checked").count(), 7);
    await schedule.getByRole("button", { name: "Weekdays only" }).click();
    await schedule.locator("[name=time]").fill("08:15");
    await schedule.locator("[name=timeZone]").selectOption("America/New_York");
    await schedule.locator("[name=mode]").selectOption("lossy");
    await schedule.locator("[name=distance]").fill("0.7");
    await schedule.locator("[name=effort]").fill("6");
    await schedule.locator("[name=threads]").selectOption("2");

    // Switching tabs must keep drafts separate, including hidden lossy fields.
    await tab("Library");
    assert.equal(await page.locator("#settings-form [name=effort]").inputValue(), String(config.effort));
    await tab("Run once");
    assert.equal(await once.locator("[name=effort]").inputValue(), "4");
    assert.equal(await once.locator("[name=threads]").inputValue(), "1");
    assert.ok(await once.locator("[name=distance]").isDisabled());
    await tab("Schedule");
    const weekly = await saveSchedule();
    assert.deepEqual(weekly.schedule, {
      enabled: true, kind: "weekly", days: [1, 2, 3, 4, 5],
      time: "08:15", timeZone: "America/New_York", scope: "changed",
      policy: { mode: "lossy", effort: 6, distance: 0.7, threads: 2 },
    });
    assert.ok(Number.isFinite(Date.parse(weekly.nextRun)));
    await schedule.getByText(/^Next run\b/).waitFor();
    await schedule.locator("[name=kind]").selectOption("interval");
    await schedule.locator("[name=hours]").fill("12");
    await schedule.locator("[name=mode]").selectOption("lossless");
    await schedule.locator("[name=threads]").selectOption("");
    const interval = await saveSchedule();
    assert.deepEqual(interval.schedule, {
      enabled: true, kind: "interval", hours: 12, scope: "changed",
      policy: { mode: "lossless", effort: 6, distance: 0 },
    });
    assert.ok(Number.isFinite(Date.parse(interval.nextRun)));
    await enabled.uncheck();
    const disabled = await saveSchedule();
    assert.equal(disabled.nextRun, null);
    assert.equal(disabled.schedule.enabled, false);
    assert.equal(db.prepare("SELECT count(*) n FROM runs").get()?.n, 0);

    await tab("Run once");
    const posted = page.waitForResponse((r) =>
      r.request().method() === "POST" && r.url().endsWith("/api/runs"),
    );
    await page.getByRole("button", { name: "Start this run" }).click();
    const run = await posted;
    assert.equal(run.status(), 202);
    assert.deepEqual(run.request().postDataJSON(), {
      scope: "all", policy: { mode: "lossless", effort: 4, threads: 1 },
    });
    await page.locator("#overview").waitFor();
    await page.getByRole("button", { name: "Settings" }).click();
    await tab("Schedule");
    assert.equal(await enabled.isChecked(), false);
    assert.equal(await schedule.locator("[name=kind]").inputValue(), "interval");
    assert.equal(await schedule.locator("[name=hours]").inputValue(), "12");
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await page.locator("#overview").waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("the overview separates discovery, indexed and skipped files from conversion ETA", async (t) => {
  const { db, worker, library, connect } = await fixture(t);
  db.prepare(`
    INSERT INTO runs(id,library_id,source,status,policy_json,queued_at)
      VALUES('scan',?,'manual','running','{}',?)
  `).run(library.id, now());
  worker.current = {
    runId: "scan", stage: "Scanning library", total: 0, checked: 0, fraction: 0,
    startedAt: Date.now(), scan: { found: 8, directories: 3, indexed: 0, skipped: 0 },
  };
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    assert.equal(await page.locator("#eta").innerText(), "3 folders · 8 archives found");
    worker.current.stage = "Indexing archives";
    worker.current.scan = { found: 8, directories: 3, indexed: 3, skipped: 1 };
    await page.getByText(/3 indexed · 1 skipped/).waitFor();
    assert.equal(await page.locator("#progress").getAttribute("value"), "50");
    assert.equal(await page.locator("#eta").innerText(), "3 folders · 8 archives found");
    delete worker.current.scan;
    worker.current.stage = "Converting images";
    worker.current.total = 4;
    worker.current.checked = 1;
    await page.getByText(/1 of 4 complete/).waitFor();
    assert.equal(await page.locator("#progress").getAttribute("value"), "25");
    assert.match(await page.locator("#eta").innerText(), /remaining/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("renaming from a stale Library form leaves a paused lossy queue untouched", async (t) => {
  const { db, config, connect, library } = await fixture(t);
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    const form = page.locator("#settings-form");
    const enable = form.locator("[name=enabled]");
    const name = form.locator("[name=name]");
    const save = form.getByRole("button", { name: "Save settings" });
    await page.locator("#settings-button").click();
    await name.fill("New name");
    const response = await page.request.patch(new URL("/api/settings", page.url()).href, {
      headers: { Authorization: "Bearer " + config.token, "X-CBZXL-Request": "1" },
      data: { name: library.name, enabled: false, effort: 4 },
    });
    assert.equal(response.status(), 200);
    db.prepare(`
      INSERT INTO runs(id,library_id,source,status,policy_json,queued_at)
        VALUES('paused',?,'manual','queued','{"mode":"lossy"}',?)
    `).run(library.id, now());
    await form.getByText(/changed elsewhere/).waitFor();
    assert.ok(await save.isDisabled());
    assert.equal(await name.inputValue(), "New name");
    await page.locator("#settings-button").click();
    await page.locator("#settings-button").click();
    await form.waitFor();
    assert.equal(await enable.isChecked(), false);
    await name.fill("New name");
    await save.click();
    await page.getByText("Settings saved.", { exact: true }).waitFor();
    assert.equal(db.prepare("SELECT enabled FROM libraries").get()?.enabled, 0);
    assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "queued");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("schedule acknowledgements and polls never confirm a newer unsaved draft", async (t) => {
  const { connect, config } = await fixture(t);
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    const schedule = page.locator("#schedule-form");
    const enabled = schedule.locator("[name=enabled]");
    const mode = schedule.locator("[name=mode]");
    const hours = schedule.locator("[name=hours]");
    const save = schedule.getByRole("button", { name: "Save schedule" });
    const open = async () => {
      await page.locator("#settings-button").click();
      await page.getByRole("tab", { name: "Schedule" }).click();
    };
    const url = new URL("/api/schedule", page.url()).href;
    const headers = {
      Authorization: "Bearer " + config.token, "X-CBZXL-Request": "1",
    };
    await open();
    await enabled.check();
    await schedule.locator("[name=kind]").selectOption("interval");
    await hours.fill("6");
    await mode.selectOption("lossy");

    // Hold only the acknowledgement. The write has already reached SQLite.
    const requested = page.waitForRequest((r) => r.url() === url && r.method() === "PUT");
    const release = Promise.withResolvers<void>();
    await page.route(url, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    });
    await save.click();
    try {
      await requested;
      await enabled.uncheck();
      assert.ok(await save.isDisabled());
    } finally {
      release.resolve();
    }
    await page.locator("#schedule-state").getByText(/Unsaved changes.*currently on/).waitFor();
    assert.equal(await enabled.isChecked(), false);
    assert.equal(await page.locator("#settings-feedback").textContent(), "");
    assert.equal((await (await page.request.get(url, { headers })).json()).schedule.enabled, true);

    // The second submission uses the newly acknowledged version.
    await save.click();
    await page.getByText("Schedule saved.", { exact: true }).waitFor();
    assert.equal((await (await page.request.get(url, { headers })).json()).schedule.enabled, false);

    // A second client can change the configuration long before the next slot.
    const replacement = {
      enabled: true, kind: "interval", hours: 9, scope: "changed",
      policy: { mode: "lossless", effort: 3, threads: 1 },
    };
    const put = async (value: boolean) => {
      const response = await page.request.put(url, { headers, data: { ...replacement, enabled: value } });
      assert.equal(response.status(), 200);
    };
    await put(true);
    await page.locator("#schedule-state").getByText("On", { exact: true }).waitFor();
    assert.equal(await enabled.isChecked(), true);
    assert.equal(await hours.inputValue(), "9");
    assert.equal(await mode.inputValue(), "lossless");
    assert.equal(await schedule.locator("[name=effort]").inputValue(), "3");
    assert.equal(await page.locator("#settings-feedback").textContent(), "");
    await put(false);
    await page.locator("#schedule-state").getByText("Off", { exact: true }).waitFor();
    assert.equal(await enabled.isChecked(), false);

    // The same change with a local draft must leave the draft intact.
    await hours.fill("12");
    await put(true);
    await page.locator("#schedule-error").getByText(/changed elsewhere/).waitFor();
    assert.equal(await hours.inputValue(), "12");
    assert.ok(await save.isDisabled());
    await page.locator("#settings-button").click();
    await open();
    assert.equal(await hours.inputValue(), "9");
    assert.equal(await enabled.isChecked(), true);
    assert.ok(await save.isEnabled());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("batch review, reopening and lossless retries respect selection across pages", async (t) => {
  const { db, config, library, worker, connect } = await fixture(t);
  config.stableSeconds = 0;
  const file = join(config.source, "2.cbz");
  await writeArchive(file, [], "");
  const fingerprint = await hashFile(file);
  // Seven matching issues span two pages. The eighth has another cause.
  for (let id = 1; id <= 8; id++) {
    db.prepare(`
      INSERT INTO archives(id,library_id,path,status,fingerprint,created_at,updated_at)
      VALUES(?,?,?,?,?,'','')
    `).run(String(id), library.id, id + ".cbz", id === 7 ? "optimized" : "failed",
      id === 2 ? fingerprint : "a".repeat(64));
    db.prepare(`
      INSERT INTO issues(id,archive_id,kind,message,created_at,updated_at)
      VALUES(?,?,?,'Review the source archive',?,?)
    `).run(id, String(id), id === 8 ? "resource_limit" : "processing_failed", now(), now());
  }
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    await page.setViewportSize({ width: 375, height: 812 });
    const box = (id: number) => page.locator('input[data-issue-id="' + id + '"]');
    const review = page.locator("#batch-review");
    const retry = page.locator("#batch-retry");
    const note = page.locator("[name=batchNote]");
    const apply = async (status: number) => {
      const sent = page.waitForResponse((r) =>
        r.request().method() === "POST" && r.url().endsWith("/api/issues/batch"),
      );
      await page.locator("#batch-apply").click();
      const response = await sent;
      assert.equal(response.status(), status);
      await page.locator("#batch-apply").waitFor({ state: "hidden" });
      return response;
    };
    await page.locator("#attention-button").click();
    await page.locator("#issue-kind").selectOption("processing_failed");
    await box(3).waitFor();
    assert.equal(await page.locator("input[data-issue-id]").count(), 5);
    await page.locator("#issue-all").check();
    await page.getByLabel("Next page", { exact: true }).click();
    assert.ok(await box(1).isChecked());
    await box(2).uncheck();
    await page.getByLabel("Previous page", { exact: true }).click();
    assert.ok(await box(7).isChecked());
    assert.ok(await page.locator("#dialog").evaluate((d) => d.scrollWidth <= d.clientWidth));

    // Trying a single retry must leave the unsubmitted all-except selection alone.
    await page.getByRole("button", { name: "6.cbz", exact: true }).click();
    const origin = page.getByRole("button", { name: "Review item", exact: true });
    await origin.click();
    await page.getByRole("button", { name: "Retry losslessly", exact: true }).click();
    await page.getByText("Retry 1 archive losslessly?", { exact: true }).waitFor();
    await page.locator("#batch-cancel").click();
    assert.ok(await origin.evaluate((button) => document.activeElement === button));
    assert.equal(await page.locator("#batch-selected").innerText(), "6 selected");
    await review.click();
    await page.locator("#batch-cancel").click();
    assert.equal(db.prepare("SELECT count(*) n FROM review_events").get()?.n, 0);
    await review.click();
    assert.ok(await note.evaluate((field: HTMLTextAreaElement) => field.required));
    await note.fill("Original files checked");
    const reviewed = await apply(200);
    assert.equal(reviewed.request().postDataJSON().all, true);
    assert.deepEqual(reviewed.request().postDataJSON().excludeIds, [2]);
    assert.equal((await reviewed.json()).updated, 6);
    assert.deepEqual(db.prepare("SELECT id FROM issues WHERE state='needs_review' ORDER BY id")
      .all().map((row) => row.id), [2, 8]);

    // Explicit checks on separate pages must also survive navigation.
    await page.locator("#issues-reviewed").click();
    await box(7).check();
    await page.getByLabel("Next page", { exact: true }).click();
    await box(1).check();
    await review.click();
    await note.fill("Verify again");
    const reopened = await apply(200);
    assert.equal((await reopened.json()).updated, 2);
    for (const id of [1, 7])
      assert.deepEqual(db.prepare("SELECT state,note FROM review_events WHERE issue_id=? ORDER BY id")
        .all(id).map((row) => [row.state, row.note]),
        [["reviewed", "Original files checked"], ["needs_review", "Verify again"]]);

    // Simulate another reviewer editing an issue after the confirmation opens.
    await page.locator("#issues-open").click();
    await box(2).check();
    await review.click();
    await note.fill("Stale decision");
    db.exec("UPDATE issues SET message='New diagnostic' WHERE id=2");
    await apply(409);
    await page.getByText(/The issue selection changed/).waitFor();
    assert.equal(await box(2).isChecked(), false);
    assert.equal(db.prepare("SELECT count(*) n FROM review_events WHERE issue_id=2").get()?.n, 0);

    // Detail retries use the same eligibility and explicit confirmation.
    await page.getByRole("button", { name: "2.cbz", exact: true }).click();
    await page.getByRole("button", { name: "Review item", exact: true }).click();
    await page.getByRole("button", { name: "Retry losslessly", exact: true }).click();
    await page.getByText("Retry 1 archive losslessly?", { exact: true }).waitFor();
    await page.locator("#batch-cancel").click();
    assert.equal(db.prepare("SELECT count(*) n FROM runs").get()?.n, 0);
    assert.equal(await box(2).isChecked(), false);

    // An already optimized archive cannot be retried, even in a mixed selection.
    await box(7).check();
    assert.ok(await retry.isDisabled());
    await box(2).check();
    await retry.click();
    const queued = await (await apply(202)).json();
    assert.equal(queued.queued, 1);
    await worker.idle();
    const run = db.prepare("SELECT * FROM runs WHERE id=?").get(queued.id)!;
    assert.equal(run.scope, "retry");
    assert.equal(JSON.parse(String(run.policy_json)).mode, "lossless");
    assert.equal(run.status, "succeeded");
    assert.deepEqual(db.prepare("SELECT archive_id FROM results WHERE run_id=?")
      .all(queued.id).map((row) => row.archive_id), ["2"]);
    await page.locator("#issue-status-2").getByText("Recovered", { exact: true }).waitFor();
    await page.getByRole("button", { name: "2.cbz", exact: true }).click();
    await page.getByRole("button", { name: "Review item", exact: true }).click();
    await page.locator("#review-form").waitFor();
    assert.equal(await page.getByRole("button", { name: "Retry losslessly" }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("individual reviews keep a stale note for reconsideration and follow remote decisions", async (t) => {
  const { db, library, connect, config } = await fixture(t);
  db.prepare(`
    INSERT INTO archives(id,library_id,path,status,created_at,updated_at)
      VALUES ('book',?,'Book.cbz','failed','','')
  `).run(library.id);
  addIssue(db, "book", "source_invalid", "First failure");
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    await page.locator("#attention-button").click();
    await page.getByRole("button", { name: "Book.cbz", exact: true }).click();
    await page.getByRole("button", { name: "Review item", exact: true }).click();
    const note = page.getByLabel("Review note", { exact: true });
    await note.fill("I checked the original");
    addIssue(db, "book", "source_invalid", "Updated ZIP diagnostic");
    const mark = page.getByRole("button", { name: "Mark reviewed", exact: true });
    await mark.click();
    await page.getByText("Updated ZIP diagnostic", { exact: true }).waitFor();
    assert.equal(await note.inputValue(), "I checked the original");
    assert.equal(db.prepare("SELECT count(*) n FROM review_events").get()?.n, 0);
    await mark.click();
    await page.getByText("No items need review.").waitFor();

    // Make a decision from a second client without changing the run queue.
    const url = new URL("/api/issues/1", page.url()).href;
    const headers = { Authorization: "Bearer " + config.token, "X-CBZXL-Request": "1" };
    const { version } = await (await page.request.get(url, { headers })).json();
    const updated = await page.request.patch(url, {
      headers, data: { version, state: "needs_review", note: "Follow up" },
    });
    assert.equal(updated.status(), 200);
    await page.locator("#issues-open").getByText("1", { exact: true }).waitFor();
    assert.ok(await page.getByRole("button", { name: "Book.cbz", exact: true }).isVisible());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("off-page retries refresh eligibility without disturbing a review draft", async (t) => {
  const { db, library, connect } = await fixture(t);
  const archive = db.prepare(`
    INSERT INTO archives(id,library_id,path,status,fingerprint,created_at,updated_at)
      VALUES(?,?,?,?,?,'','')
  `);
  for (let id = 1; id <= 6; id++) {
    archive.run(String(id), library.id, id + ".cbz", id === 1 ? "failed" : "optimized", "a".repeat(64));
    addIssue(db, String(id), id === 6 ? "transfer_conflict" : "processing_failed", "Check the original");
  }
  // The output was recorded but the original still needs transfer cleanup.
  db.exec(`
    INSERT INTO transfers(id,archive_id,source_path,target_path,temporary_path,
      source_hash,target_hash,kind,state,payload_json,created_at)
      VALUES('cleanup','6','src','dest','tmp','old','new','source','committed','{}','');
  `);
  db.prepare(`
    INSERT INTO runs(id,library_id,source,status,policy_json,scope,archive_id,queued_at)
      VALUES('offpage',?,'manual','running','{}','retry','1',?)
  `).run(library.id, now());
  db.exec(`
    INSERT INTO retry_targets(run_id,archive_id,location,path,fingerprint)
      SELECT 'offpage',id,location,path,fingerprint FROM archives WHERE id='1'
  `);
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  try {
    const { page, errors } = await connect(browser);
    await page.locator("#attention-button").click();
    await page.getByText("0 eligible for retry", { exact: true }).waitFor();
    assert.equal(await page.locator("#issue-status-6").innerText(), "Transfer conflict");
    assert.equal(await page.locator('[data-issue-id="1"]').count(), 0);
    await page.locator('[data-issue-id="5"]').check();
    await page.locator("#batch-review").click();
    const note = page.locator("[name=batchNote]");
    await note.fill("Keep this note through polling");
    const observed = page.waitForResponse((r) => r.url().endsWith("/api/overview"));
    db.exec("UPDATE runs SET status='partial',finished_at='2026' WHERE id='offpage'");
    await observed;
    assert.equal(await note.inputValue(), "Keep this note through polling");
    await page.locator("#batch-cancel").click();
    assert.ok(await page.locator('[data-issue-id="5"]').isChecked());
    await page.locator('[data-issue-id="5"]').uncheck();
    const row = page.getByRole("button", { name: "6.cbz", exact: true });
    await row.click();
    await page.getByText("1 eligible for retry", { exact: true }).waitFor();
    assert.equal(await row.getAttribute("aria-expanded"), "true");
    assert.ok(await row.evaluate((element) => document.activeElement === element));
    await page.locator("#issue-all").check();
    await page.getByText("Retry 1 losslessly", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
