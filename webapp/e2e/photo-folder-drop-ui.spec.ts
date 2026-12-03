import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { postJoin } from "./session";
import { psql, psqlRow } from "./helpers/assistant-connect";

/**
 * RFC-009 §4, M2, end to end on a running stack: Settings → Photos in a
 * family of its own. One photo goes in through "Add photos"; then a folder is
 * picked holding two new photos, a copy of the first, and a text file. The
 * copy is skipped as a duplicate, the text file is counted and left out, one
 * upload fails on the way (the route is made to answer 500 once) and the rest
 * carry on; the failed one is retried and arrives. The library then holds
 * three photos, each with its content hash, and the upload route itself
 * refuses the duplicate too. Dropping files on the card feeds the same queue.
 * Needs the stack (FAMILY_CODE) and a dev server (PLAYWRIGHT_BASE_URL).
 * Screenshots of the finished list go to RFC009_SHOTS when it is set.
 */

test.skip(!process.env.FAMILY_CODE || !process.env.PLAYWRIGHT_BASE_URL, "needs FAMILY_CODE, PLAYWRIGHT_BASE_URL and a running stack");
test.describe.configure({ mode: "serial", timeout: 180_000 });

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const P = "claude-folderdrop-";
const SHOTS = process.env.RFC009_SHOTS ?? "";

let famId = "";
let api: APIRequestContext;
let familyJson: Record<string, unknown>;
let deviceJson: Record<string, unknown>;
let dir = "";

async function jpeg(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
}

async function removePhotos(familyId: string) {
  // Through the route, so the stored objects go with the rows.
  const ids = psql(`SELECT string_agg(id::text, ',') FROM family_photos WHERE family_id = '${familyId}'`).split(",").filter(Boolean);
  for (const id of ids) await api.delete(`/api/photos/${id}?family_id=${familyId}`);
}

function purge(ids: string[]) {
  for (const id of ids.filter(Boolean)) {
    psql(`DELETE FROM family_photos WHERE family_id = '${id}'`);
    psql(`DELETE FROM devices WHERE family_id = '${id}'`);
    psql(`DELETE FROM settings WHERE family_id = '${id}'`);
    psql(`DELETE FROM families WHERE id = '${id}'`);
  }
}

async function open(browser: Browser, viewport = { width: 1280, height: 900 }): Promise<Page> {
  const ctx = await browser.newContext({
    viewport,
    // A routed call must reach page.route, not the service worker (CLAUDE.md).
    serviceWorkers: "block",
    reducedMotion: "reduce",
    storageState: await api.storageState(),
  });
  await ctx.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: BASE },
    {
      name: "tiedenwerk-family",
      value: encodeURIComponent(JSON.stringify({ state: { family: familyJson, device: deviceJson }, version: 0 })),
      url: BASE,
    },
  ]);
  const page = await ctx.newPage();
  await page.addInitScript((familyId) => {
    sessionStorage.setItem("tiedenwerk_settings_unlock", JSON.stringify({ familyId, at: Date.now() }));
    const hide = () => {
      const el = document.createElement("style");
      el.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(el);
    };
    if (document.head) hide();
    else document.addEventListener("DOMContentLoaded", hide);
  }, famId);
  await page.goto("/settings/photos", { waitUntil: "domcontentloaded" });
  // A dev server can leave the very first load of a page blank while it
  // compiles; one reload, not a longer wait, is what gets past that.
  const shown = await page.getByTestId("photo-upload-card").waitFor({ state: "visible", timeout: 45_000 }).then(() => true, () => false);
  if (!shown) {
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  await expect(page.getByTestId("photo-upload-card")).toBeVisible({ timeout: 60_000 });
  return page;
}

const rows = (page: Page) => page.getByTestId("photo-upload-row");
const row = (page: Page, path: string) => rows(page).filter({ hasText: path });

test.beforeAll(async () => {
  test.setTimeout(90_000);
  purge(psql(`SELECT string_agg(id::text, ',') FROM families WHERE name LIKE '${P}%'`).split(","));
  const code = `FD${randomBytes(4).toString("hex").toUpperCase()}`;
  famId = psqlRow(`INSERT INTO families (name, join_code, setup_completed) VALUES ('${P}family', '${code}', true) RETURNING id`);
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${famId}', 'screensaver', '{"screensaverTimeout":0}'::jsonb)`);
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${famId}', 'photo_source', '{"source":"upload"}'::jsonb)`);

  api = await pwRequest.newContext({ baseURL: BASE });
  const res = await postJoin(api, { joinCode: code, hardwareId: `${P}desk-${Date.now()}`, deviceName: `${P}desk` });
  expect(res.ok(), await res.text()).toBe(true);
  const body = (await res.json()) as { family: Record<string, unknown>; device: Record<string, unknown> };
  familyJson = body.family;
  deviceJson = body.device;

  dir = mkdtempSync(join(tmpdir(), "folder-drop-"));
  writeFileSync(join(dir, "library.jpg"), await jpeg(200, 40, 40));
  const folder = join(dir, "Holiday");
  mkdirSync(join(folder, "Day 2"), { recursive: true });
  writeFileSync(join(folder, "Day 2", "beach.jpg"), await jpeg(40, 120, 200));
  writeFileSync(join(folder, "broken.jpg"), await jpeg(40, 200, 80));
  writeFileSync(join(folder, "copy of library.jpg"), readFileSync(join(dir, "library.jpg")));
  writeFileSync(join(folder, "notes.txt"), "not a photo");
});

test.afterAll(async () => {
  if (famId) await removePhotos(famId);
  purge([famId]);
  await api?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
  expect(psql(`SELECT count(*) FROM families WHERE name LIKE '${P}%'`)).toBe("0");
});

test("a folder: the duplicate is skipped, a failed file doesn't stop the rest, and its retry arrives", async ({ browser }, info) => {
  const page = await open(browser);

  // One photo already in the library, through the ordinary file picker.
  await page.getByTestId("photo-files-input").setInputFiles(join(dir, "library.jpg"));
  await expect(row(page, "library.jpg")).toHaveAttribute("data-status", "done", { timeout: 30_000 });
  // A fresh page, so the copy below is recognised by the library and not by
  // this page's memory of having just uploaded it.
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("photo-upload-card")).toBeVisible({ timeout: 60_000 });

  // The folder's first upload fails on the way; everything else is let
  // through. The queue goes in folder order, so that is Holiday/broken.jpg.
  // (Chromium doesn't show a route the multipart body when it carries a
  // file, so the order, not the file name, picks it.)
  let uploads = 0;
  let failedOnce = 0;
  await page.route("**/api/photos/upload", async (route) => {
    uploads++;
    if (uploads === 1) {
      failedOnce++;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "storage_failed" }) });
      return;
    }
    await route.continue();
  });
  let checks = 0;
  await page.route("**/api/photos/duplicates", async (route) => {
    checks++;
    await route.continue();
  });

  // The folder picker, where the browser has one; the plain picker otherwise
  // (paths are then bare names, which the assertions below allow).
  const folderInput = page.getByTestId("photo-folder-input");
  const hasFolderPicker = await folderInput.evaluate((el) => el.hasAttribute("webkitdirectory"));
  if (hasFolderPicker) {
    await folderInput.setInputFiles(join(dir, "Holiday"));
  } else {
    const h = join(dir, "Holiday");
    await page.getByTestId("photo-files-input").setInputFiles([
      join(h, "Day 2", "beach.jpg"), join(h, "broken.jpg"), join(h, "copy of library.jpg"), join(h, "notes.txt"),
    ]);
  }

  await expect(page.getByTestId("photo-upload-progress")).toContainText(/Finished 3 photos/, { timeout: 60_000 });
  await expect(row(page, "beach.jpg")).toHaveAttribute("data-status", "done");
  await expect(row(page, "copy of library.jpg")).toHaveAttribute("data-status", "duplicate");
  await expect(row(page, "copy of library.jpg")).toContainText("Already in your library");
  await expect(row(page, "broken.jpg")).toHaveAttribute("data-status", "failed");
  await expect(rows(page).filter({ hasText: "notes.txt" })).toHaveCount(0);
  await expect(page.getByTestId("photo-upload-summary")).toContainText("1 already in your library");
  await expect(page.getByTestId("photo-upload-summary")).toContainText("1 failed");
  if (hasFolderPicker) {
    await expect(page.getByTestId("photo-upload-summary")).toContainText("1 file that isn't a photo skipped");
    await expect(row(page, "Holiday/Day 2/beach.jpg")).toHaveCount(1);
  }
  // The routes were really reached: the failure was ours, and the duplicate
  // was caught before its upload (the pre-check asked, the upload wasn't sent).
  expect(failedOnce).toBe(1);
  expect(checks).toBeGreaterThanOrEqual(3);
  expect(uploads).toBe(2);

  if (SHOTS) {
    await page.getByTestId("photo-upload-card").screenshot({ path: join(SHOTS, `${info.project.name}-desktop-failed.png`) });
  }

  // Retry the one that failed.
  await row(page, "broken.jpg").getByRole("button", { name: /Retry/ }).click();
  await expect(row(page, "broken.jpg")).toHaveAttribute("data-status", "done", { timeout: 30_000 });
  expect(uploads).toBe(3);
  await expect(page.getByTestId("photo-upload-summary")).not.toContainText("failed");

  // Three photos, each with the hash of the bytes that were uploaded.
  const stored = psql(`SELECT content_sha256 FROM family_photos WHERE family_id = '${famId}' ORDER BY content_sha256`).split("\n");
  const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
  expect(stored).toEqual(
    [hash(join(dir, "library.jpg")), hash(join(dir, "Holiday", "Day 2", "beach.jpg")), hash(join(dir, "Holiday", "broken.jpg"))].sort(),
  );

  if (SHOTS) {
    await page.getByTestId("photo-upload-card").screenshot({ path: join(SHOTS, `${info.project.name}-desktop-done.png`) });
  }
  await page.context().close();
});

test("the upload route refuses the same bytes itself, whatever the browser did", async () => {
  const res = await api.post("/api/photos/upload", {
    multipart: {
      family_id: famId,
      photo: { name: "again.jpg", mimeType: "image/jpeg", buffer: readFileSync(join(dir, "library.jpg")) },
    },
  });
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toBe("duplicate");
  expect(psql(`SELECT count(*) FROM family_photos WHERE family_id = '${famId}'`)).toBe("3");
});

test("files dropped on the card go through the same queue, at phone width too", async ({ browser }, info) => {
  const page = await open(browser, { width: 390, height: 844 });
  // The uploaded library is the saved source here, and needs no connection:
  // the "nothing set up yet" banner is not for it.
  await expect(page.getByText("No photo source configured yet")).toHaveCount(0);
  const fresh = await jpeg(10, 10, 10);
  const known = readFileSync(join(dir, "Holiday", "Day 2", "beach.jpg"));
  await page.getByTestId("photo-upload-card").evaluate(
    (card, files) => {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: "image/jpeg" }));
      dt.items.add(new File(["x"], ".DS_Store"));
      card.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
      card.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    [
      { name: "dropped.jpg", bytes: Array.from(fresh) },
      { name: "beach again.jpg", bytes: Array.from(known) },
    ],
  );
  await expect(row(page, "dropped.jpg")).toHaveAttribute("data-status", "done", { timeout: 30_000 });
  await expect(row(page, "beach again.jpg")).toHaveAttribute("data-status", "duplicate");
  await expect(page.getByTestId("photo-upload-summary")).toContainText("1 file that isn't a photo skipped");
  expect(psql(`SELECT count(*) FROM family_photos WHERE family_id = '${famId}'`)).toBe("4");
  if (SHOTS) {
    await page.screenshot({ path: join(SHOTS, `${info.project.name}-390.png`), fullPage: true });
  }
  await page.context().close();
});
