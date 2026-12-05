import { test, expect, type Page } from "@playwright/test";
import { createThrowawayFamily, deleteThrowawayFamily, gotoAfterJoin } from "./throwaway-family";
import { BUILT_FESTIVALS, DRAWN_FESTIVALS, FESTIVAL_KITS } from "../src/lib/festivals/kits";
import { activeFestival } from "../src/lib/festivals";

/**
 * Festivals (RFC-020) end to end on a running stack, in a family of its own:
 * Settings -> Design -> Festivals, the preview on Home, the visitor flying
 * and taking one tap, what each Animations setting leaves (§4), the weather
 * effects unchanged with no festival on, and the dressing never over a
 * card's content at 320px and on a wall. The dates and rules are
 * festivals.spec.ts. Run it with --project=webkit too: WebKit is where
 * layout and `Intl` calendars differ.
 */

const FAMILY_CODE = process.env.FAMILY_CODE ?? "";

/**
 * A day no festival is on, whatever the family ticks: midday on a June
 * Wednesday. The preview test checks that a preview ends and leaves no
 * festival behind, which the real date cannot promise -- from the first
 * Sunday of Advent to 6 January Christmas is the family's own festival, and
 * the test went red on 29 November 2026. The browser's clock is pinned to it.
 */
const NO_FESTIVAL_DAY = new Date("2026-06-17T12:00:00Z");

const visitor = (page: Page) => page.getByTestId("festival-visitor");
const tap = (page: Page) => page.getByTestId("festival-visitor-tap");

async function putSetting(page: Page, familyId: string, key: string, value: unknown) {
  const status = await page.evaluate(
    async ({ familyId, key, value }) =>
      (await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ family_id: familyId, key, value }) })).status,
    { familyId, key, value },
  );
  expect(status).toBe(200);
}

/**
 * Every piece of dressing on Home's cards (each card's ::before and ::after)
 * that overlaps the card's own content -- its text, icons and controls --
 * with how many pieces there were at all. A piece's box comes from its
 * resolved position: top or bottom, left or right, width and height.
 */
async function dressingOverContent(page: Page) {
  return page.evaluate(() => {
    const hits: string[] = [];
    let pieces = 0;
    // A full-bleed card, whose content starts on its very first pixel row and
    // ends on its last (a camera, a photo). CI's demo has one and the devbox
    // families do not, so three decorations passed here and failed there,
    // one CI round each. This one card makes every stack the strictest case.
    // It says so (`data-full-bleed`), as the real ones do, so dressing that
    // hangs over a card's face (Christmas's icicles) leaves it out.
    const grid = document.querySelector<HTMLElement>(".festival-grid");
    const model = grid?.firstElementChild as HTMLElement | null;
    if (grid && model && !grid.querySelector("[data-test-full-bleed]")) {
      const card = document.createElement("div");
      card.className = model.className;
      card.setAttribute("data-test-full-bleed", "");
      card.setAttribute("data-full-bleed", "");
      card.style.padding = "0";
      card.style.overflow = "hidden";
      card.innerHTML = '<img alt="" style="display:block;width:100%;height:220px;margin:0" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">';
      grid.appendChild(card);
      // And a card that is one big link, its text padded inside it (CI's demo
      // family has one, a wrapper round a clickable card): the link starts on
      // the card's first row, so nothing may hang over it either.
      const link = document.createElement("div");
      link.setAttribute("data-test-whole-link", "");
      link.innerHTML = `<a href="#" class="${model.className}" style="display:block;padding:16px"><span>Whole-card link</span></a>`;
      grid.appendChild(link);
    }
    const cards = Array.from(document.querySelectorAll<HTMLElement>(".festival-grid > *, .festival-tasks"));
    for (const card of cards) {
      const box = card.getBoundingClientRect();
      if (box.height === 0) continue;
      // The other cards, whole: a piece in the gap that reaches the next card
      // is too big for the gap, whatever that card shows where it lands
      // (St Martin's 28px lanterns in a 16px gap, which content alone missed).
      const others = cards
        .filter((c) => c !== card && !c.contains(card) && !card.contains(c))
        .map((c) => c.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
      const content = Array.from(card.querySelectorAll<HTMLElement>("h1, h2, h3, h4, p, button, a, input, img, svg, li, [role=button]"))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
      for (const pseudo of ["::before", "::after"]) {
        const st = getComputedStyle(card, pseudo);
        if (st.content === "none" || st.backgroundImage === "none" || st.position !== "absolute") continue;
        pieces++;
        const w = parseFloat(st.width);
        const h = parseFloat(st.height);
        // Offsets count from inside the card's border (its padding box), as CSS places them.
        const cs = getComputedStyle(card);
        const [bt, br, bb, bl] = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map(parseFloat);
        const top = st.top !== "auto" ? bt + parseFloat(st.top) : box.height - bb - parseFloat(st.bottom) - h;
        const left = st.left !== "auto" ? bl + parseFloat(st.left) : box.width - br - parseFloat(st.right) - w;
        const p = { x: box.left + left, y: box.top + top, w, h };
        const over = (r: DOMRect) => Math.min(p.x + p.w, r.right) - Math.max(p.x, r.left) > 0.5 && Math.min(p.y + p.h, r.bottom) - Math.max(p.y, r.top) > 0.5;
        const at = (r: DOMRect) => JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
        for (const r of content) if (over(r)) hits.push(`${card.className.slice(0, 40)} ${pseudo} ${JSON.stringify(p)} over ${at(r)}`);
        // Into another card by more than its border line: a card without a border of
        // its own (a wrapper) puts an offset meant for a 1px border on that line.
        const into = (r: DOMRect) => Math.min(p.x + p.w, r.right) - Math.max(p.x, r.left) > 1.5 && Math.min(p.y + p.h, r.bottom) - Math.max(p.y, r.top) > 1.5;
        for (const r of others) if (into(r)) hits.push(`${card.className.slice(0, 40)} ${pseudo} ${JSON.stringify(p)} into the next card ${at(r)}`);
      }
    }
    return { pieces, hits };
  });
}

/**
 * Where Christmas's snow lies on each card, in CSS px from the card's top
 * edge (its border's outer line; positive is down, over the card): the
 * underside of the band of snow, and the icicles' top and tips. Measured
 * from the drawings themselves, drawn on a canvas at the size the card's
 * pseudo-elements draw them: the band's underside is the median of each
 * pixel column's lowest opaque row (an icicle is a few columns), the
 * icicles' top and tip the highest and lowest opaque rows of their layer.
 * Also whether the page measured the card to have room above its content
 * for the icicles (`data-dress-room`, lib/festivals/dressing-room.ts), and
 * for a card with a picture, how far any snow reaches over it.
 */
async function snowOnCards(page: Page) {
  return page.evaluate(async () => {
    const SCALE = 4;
    const opaque = async (url: string, w: number, h: number) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(w * SCALE);
      canvas.height = Math.round(h * SCALE);
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      // Per column: the lowest and highest opaque row, in CSS px from the layer's top.
      const lows: number[] = [];
      const highs: number[] = [];
      for (let x = 0; x < canvas.width; x++) {
        let low = -1;
        let high = -1;
        for (let y = 0; y < canvas.height; y++) {
          if (data[(y * canvas.width + x) * 4 + 3] > 127) {
            if (high < 0) high = y;
            low = y + 1;
          }
        }
        if (low >= 0) {
          lows.push(low / SCALE);
          highs.push(high / SCALE);
        }
      }
      lows.sort((a, b) => a - b);
      return { median: lows[Math.floor(lows.length / 2)], bottom: lows[lows.length - 1], top: Math.min(...highs) };
    };
    const out: Array<{ card: string; fullBleed: boolean; room: boolean; base: number | null; icicles: { top: number; tip: number } | null; overPicture: number | null }> = [];
    for (const card of Array.from(document.querySelectorAll<HTMLElement>(".festival-grid > *"))) {
      const box = card.getBoundingClientRect();
      if (box.height === 0) continue;
      const cs = getComputedStyle(card);
      const bt = parseFloat(cs.borderTopWidth);
      // Each pseudo-element's drawing: its top in px from the card's top edge, and its rows.
      const layers: Array<{ pseudo: string; at: number; rows: { median: number; bottom: number; top: number } }> = [];
      for (const pseudo of ["::before", "::after"]) {
        const st = getComputedStyle(card, pseudo);
        const url = /url\("?([^")]+)"?\)/.exec(st.backgroundImage)?.[1];
        if (st.content === "none" || !url || !url.includes("/festivals/christmas/") || st.position !== "absolute") continue;
        const [w, h] = st.backgroundSize.split(" ").map(parseFloat);
        const at = bt + parseFloat(st.top) + (parseFloat(st.backgroundPositionY) || 0);
        layers.push({ pseudo, at, rows: await opaque(url, w, h || parseFloat(st.height)) });
      }
      if (!layers.length) continue;
      const band = layers[0];
      const icicles = layers[1];
      const lowest = Math.max(...layers.map((l) => l.at + l.rows.bottom));
      const picture = card.querySelector("img")?.getBoundingClientRect();
      out.push({
        card: (card.getAttribute("data-testid") ?? card.className).slice(0, 48),
        fullBleed: card.hasAttribute("data-full-bleed"),
        room: card.hasAttribute("data-dress-room"),
        base: Math.round((band.at + band.rows.median) * 100) / 100,
        icicles: icicles ? { top: Math.round((icicles.at + icicles.rows.top) * 100) / 100, tip: Math.round((icicles.at + icicles.rows.bottom) * 100) / 100 } : null,
        overPicture: picture ? Math.round((box.top + lowest - picture.top) * 100) / 100 : null,
      });
    }
    return out;
  });
}

test.describe("festivals on Home", () => {
  test.skip(!FAMILY_CODE, "needs a running stack");
  test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  // 33 kits and their stages, twice: the dressing tests walk all of them.
  test.describe.configure({ timeout: 900_000 });

  test("Settings -> Design, a preview on Home, the visitor's one tap, and what each Animations setting leaves", async ({ page, baseURL }) => {
    const familyName = `probe-family-festivals-${Date.now()}`;
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
    await page.goto("/join", { waitUntil: "domcontentloaded" });
    const familyId = await createThrowawayFamily(page, familyName);
    try {
      // The premise: on the pinned day not one festival is on, in any zone a stack runs in.
      for (const zone of ["Pacific/Kiritimati", "UTC", "Europe/Berlin", "Pacific/Pago_Pago"]) {
        expect(activeFestival(NO_FESTIVAL_DAY, BUILT_FESTIVALS, zone), zone).toBeNull();
      }
      // After the join, as schedule-page-holidays-ui does: only Date is fixed, the timers and the visitor run.
      await page.clock.setFixedTime(NO_FESTIVAL_DAY);
      // On by default, with the country's festivals: no region yet, so Christmas.
      await gotoAfterJoin(page, "/settings/theme");
      await expect(page.locator("#festivals-enabled")).toHaveAttribute("aria-checked", "true", { timeout: 60_000 });
      await expect(page.locator("#festival-christmas")).toHaveAttribute("aria-checked", "true");
      await expect(page.locator("#festival-st-martin")).toHaveAttribute("aria-checked", "false");
      // Ticking one makes the list the family's own, kept across a reload.
      const saved = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PUT");
      await page.locator("#festival-st-martin").click();
      expect((await saved).ok()).toBe(true);
      await page.reload();
      await expect(page.locator("#festival-st-martin")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Back to your country's festivals" })).toBeVisible();

      // Preview in place, over the settings page: the wash and the visitor, whatever the date.
      await page.getByTestId("festival-preview-christmas").click();
      await expect(page.locator("html")).toHaveAttribute("data-festival", "christmas");
      await expect(visitor(page)).toHaveAttribute("data-state", "flying", { timeout: 20_000 });
      await page.getByTestId("festival-preview-christmas").click();
      await expect(page.locator("html")).not.toHaveAttribute("data-festival", "christmas");
      // A festival with no visitor previews here too: its dressing on sample cards under its row (St Nicholas's boot).
      await page.getByTestId("festival-preview-st-nicholas").click();
      const boot = page.getByTestId("festival-preview-card-tasks");
      await expect(boot).toBeVisible();
      await expect.poll(() => boot.evaluate((el) => getComputedStyle(el, "::after").backgroundImage)).toContain("st-nicholas/boot");
      await boot.locator("xpath=ancestor::li[1]").screenshot({ path: test.info().outputPath("st-nicholas-preview.png") });
      await page.getByTestId("festival-preview-st-nicholas").click();
      await expect(boot).toBeHidden();

      // On Home: the lantern walk flies, takes one tap, and the button is gone for the rest of the pass.
      await gotoAfterJoin(page, "/?festival-preview=st-martin");
      await expect(page.locator("html")).toHaveAttribute("data-festival", "st-martin", { timeout: 30_000 });
      await expect(visitor(page)).toHaveAttribute("data-state", "flying", { timeout: 20_000 });
      await page.waitForTimeout(2_500);
      await expect(tap(page)).toBeVisible();
      const box = await tap(page).boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await expect(tap(page)).toBeHidden();
      // The preview outlives taking the parameter out of the address.
      expect(new URL(page.url()).search).toBe("");
      await expect(page.locator("html")).toHaveAttribute("data-festival", "st-martin");

      // The wash's two colours, on every setting; Christmas's snow on the cards.
      const state = () =>
        page.evaluate(() => {
          const card = document.querySelector(".festival-grid > div");
          const before = card ? getComputedStyle(card, "::before") : null;
          return {
            top: getComputedStyle(document.documentElement).getPropertyValue("--festival-top").trim(),
            snow: !!before && before.content !== "none" && before.backgroundImage.includes("snow-cap"),
            visitors: document.querySelectorAll('[data-testid="festival-visitor"]').length,
            taps: document.querySelectorAll('[data-testid="festival-visitor-tap"]').length,
          };
        });
      const levels: Record<string, { snow: boolean; visitors: number }> = {
        auto: { snow: true, visitors: 1 },
        reduced: { snow: true, visitors: 0 },
        off: { snow: false, visitors: 0 },
      };
      for (const [motion, expected] of Object.entries(levels)) {
        await page.evaluate((m) => localStorage.setItem("tiedenwerk_motion", m), motion);
        await gotoAfterJoin(page, "/?festival-preview=christmas");
        await expect(page.locator("html")).toHaveAttribute("data-festival", "christmas", { timeout: 30_000 });
        await expect(page.locator(".festival-grid > div").first()).toBeVisible({ timeout: 30_000 });
        await expect.poll(state, { message: motion }).toEqual({ top: expect.stringMatching(/^355 /), snow: expected.snow, visitors: expected.visitors, taps: expected.visitors });
      }
    } finally {
      await deleteThrowawayFamily(page, familyId, familyName);
    }
  });

  test("with no festival on, the weather effects are what they were", async ({ page, baseURL }) => {
    const familyName = `probe-family-festivals-off-${Date.now()}`;
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
    await page.goto("/join", { waitUntil: "domcontentloaded" });
    const familyId = await createThrowawayFamily(page, familyName);
    try {
      await putSetting(page, familyId, "festivals", { enabled: false, chosen: null });
      await gotoAfterJoin(page, "/?weather-preview=snow");
      const overlay = page.getByTestId("weather-effects");
      await expect(overlay).toHaveAttribute("data-effects", "snow", { timeout: 30_000 });
      await page.waitForTimeout(3_000);
      await expect(page.getByTestId("weather-effects-motion")).toHaveCount(1);
      await expect(overlay).not.toHaveAttribute("data-visitor", /.*/);
      await expect(visitor(page)).toHaveCount(0);
      await expect(tap(page)).toHaveCount(0);
      await expect(page.getByTestId("festival-scene")).toHaveCount(0);
      await expect(page.locator("html")).not.toHaveAttribute("data-festival", /.*/);
      // The wash is the month's.
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--festival-top").trim())).toBe("");
    } finally {
      await deleteThrowawayFamily(page, familyId, familyName);
    }
  });

  test("Christmas's snow rests on every card: the band on its top edge, icicles over a padded card's face, none over a picture", async ({ page, baseURL }) => {
    const familyName = `probe-family-festivals-snow-${Date.now()}`;
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
    await page.goto("/join", { waitUntil: "domcontentloaded" });
    const familyId = await createThrowawayFamily(page, familyName);
    try {
      await page.evaluate(() => localStorage.setItem("tiedenwerk_motion", "reduced"));
      // A portrait wall, a landscape wall and a phone.
      for (const viewport of [{ width: 1080, height: 1920 }, { width: 1920, height: 1080 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await gotoAfterJoin(page, "/?festival-preview=christmas");
        await expect(page.locator("html")).toHaveAttribute("data-festival", "christmas", { timeout: 30_000 });
        await expect(page.locator(".festival-grid > div").first()).toBeVisible({ timeout: 30_000 });
        await expect(page.getByText("Loading today")).toHaveCount(0, { timeout: 30_000 });
        await page.waitForTimeout(1_500);
        // The full-bleed card, beside the family's own; then a frame for the page to measure it.
        await dressingOverContent(page);
        await page.waitForTimeout(300);
        const cards = await snowOnCards(page);
        const at = `${viewport.width}x${viewport.height}`;
        expect(cards.filter((c) => c.fullBleed).length, at).toBe(1);
        // The full-bleed card is measured as having no room; the family's ordinary cards have it.
        expect(cards.find((c) => c.fullBleed)?.room, at).toBe(false);
        expect(cards.filter((c) => c.room).length, at).toBeGreaterThan(2);
        for (const c of cards) {
          const name = `${at} ${c.card}: ${JSON.stringify(c)}`;
          // The band's underside on the card's edge: within the border's own pixel, not hovering over it.
          expect.soft(Math.abs(c.base ?? 99), name).toBeLessThanOrEqual(1.05);
          if (c.fullBleed) expect.soft(c.overPicture ?? 99, name).toBeLessThanOrEqual(0.5);
          if (!c.room) {
            // Content at its top edge: a plain cap, no icicles.
            expect.soft(c.icicles, name).toBeNull();
          } else {
            // Icicles hanging from the band, over the card's face (and, by the test below, over none of its content).
            expect.soft(c.icicles, name).not.toBeNull();
            expect.soft(c.icicles?.top ?? 99, name).toBeLessThanOrEqual((c.base ?? 0) + 0.5);
            expect.soft(c.icicles?.tip ?? -99, name).toBeGreaterThan(3);
          }
        }
        // Nothing over any card's content.
        expect.soft((await dressingOverContent(page)).hits, at).toEqual([]);
      }
    } finally {
      await deleteThrowawayFamily(page, familyId, familyName);
    }
  });

  for (const viewport of [{ width: 320, height: 700 }, { width: 1920, height: 1080 }]) {
    test(`no festival's dressing covers a card's content, at ${viewport.width}px`, async ({ page, baseURL }) => {
      const familyName = `probe-family-festivals-dress-${viewport.width}-${Date.now()}`;
      await page.setViewportSize(viewport);
      await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
      await page.goto("/join", { waitUntil: "domcontentloaded" });
      const familyId = await createThrowawayFamily(page, familyName);
      try {
        // Reduced: the dressing without a visitor flying over the measurements.
        await page.evaluate(() => localStorage.setItem("tiedenwerk_motion", "reduced"));
        // Drafts too: they preview, and the owner reviews them on the household.
        for (const id of DRAWN_FESTIVALS.filter((f) => FESTIVAL_KITS[f]?.dressing)) {
          for (const stage of FESTIVAL_KITS[id]?.stages ?? [null]) {
            await gotoAfterJoin(page, `/?festival-preview=${id}${stage ? `&festival-stage=${stage}` : ""}`);
            await expect(page.locator("html")).toHaveAttribute("data-festival", id, { timeout: 30_000 });
            await expect(page.locator(".festival-grid > div").first()).toBeVisible({ timeout: 30_000 });
            // The cards' content, loaded: the empty states and their buttons are what sit nearest the edges.
            await expect(page.getByText("Loading today")).toHaveCount(0, { timeout: 30_000 });
            await page.waitForTimeout(1_500);
            const { pieces, hits } = await dressingOverContent(page);
            // Soft: one run names every festival that fails, not just the first.
            expect.soft(pieces, `${id} ${stage ?? ""}: some dressing`).toBeGreaterThan(0);
            expect.soft(hits, `${id} ${stage ?? ""}`).toEqual([]);
            // Nothing sticks out sideways.
            expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), id).toBeLessThanOrEqual(0);
          }
        }
      } finally {
        await deleteThrowawayFamily(page, familyId, familyName);
      }
    });
  }
});

test.describe("the engine", () => {
  // The stack jobs install the browsers; the pure Specs job has none to launch.
  // Skipped here, at describe level, because a skip inside the test comes
  // after the page fixture has already tried to start a browser.
  test.skip(!FAMILY_CODE, "runs in the e2e jobs, with Chromium and WebKit");

  test("this browser has the calendars the dates come from", async ({ page }) => {
    // A missing calendar would silently mean no festival (RFC-020 §3.1): check the engine itself.
    // (The Chinese and Umm al-Qura days are tables in lib/festivals.ts, not `Intl`.)
    const parts = await page.evaluate(() => {
      const at = (cal: string, day: string, month: "numeric" | "long") =>
        new Intl.DateTimeFormat(`en-US-u-ca-${cal}`, { timeZone: "UTC", month, day: "numeric" })
          .formatToParts(new Date(`${day}T12:00:00Z`))
          .filter((p) => p.type === "month" || p.type === "day")
          .map((p) => p.value)
          .join("/");
      return {
        hebrew: at("hebrew", "2026-12-05", "long"),
        persian: at("persian", "2026-03-21", "numeric"),
        // Purim in a leap year: Adar II, by that name (lib/festivals.ts looks for it).
        adarII: at("hebrew", "2027-03-23", "long"),
      };
    });
    expect(parts).toEqual({ hebrew: "25/Kislev", persian: "1/1", adarII: "14/Adar II" });
  });
});

