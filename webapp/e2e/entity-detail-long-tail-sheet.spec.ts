import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { createThrowawayFamily, deleteThrowawayFamily, gotoAfterJoin } from "./throwaway-family";

/**
 * The detail sheet for RFC-008's long tail, opened for real — §4.5's second
 * branch.
 *
 * `entity-detail-long-tail.spec.ts` settles the rules without a browser: the
 * feature bits, the service each control states, the words. What only a
 * rendered page can settle is that a tap on each new domain's tile opens a
 * sheet that *says* the right thing and *sends* the right body: that a
 * doorbell nobody has pressed still offers Press and asks before it fires,
 * that a gas valve asks and a water valve does not, that a password never
 * reaches the screen, and that a schedule — which reports on/off — is not
 * handed a switch Home Assistant would refuse.
 *
 * Home Assistant is answered from this file, with state objects shaped as
 * Home Assistant sends them (attributes, `supported_features` masks and all).
 * The same harness as `automation-layout.spec.ts`'s sheet tests and for the
 * same reasons: a household of its own (WebKit serves `/api/settings` from its
 * own cache, so a faked settings response does not survive it), a Home
 * Assistant URL at `.invalid` so nothing can reach a real instance,
 * `serviceWorkers: "block"` because the PWA worker answers routed fetches
 * before Playwright sees them, and every interception counted so a route that
 * never fired cannot be why a test is green.
 *
 * `SHEET_SHOTS=1` saves a screenshot of every sheet into the test's output
 * folder — how the layout was checked at desktop, phone and kitchen-portrait
 * sizes. Off by default; CI has no eyes.
 */

const FAMILY_CODE = process.env.FAMILY_CODE ?? "";
const SHOTS = process.env.SHEET_SHOTS === "1";

type StubEntity = {
  entity_id: string;
  domain: string;
  name: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
};

function entity(entityId: string, state: string, attributes: Record<string, unknown> = {}): StubEntity {
  return {
    entity_id: entityId,
    domain: entityId.split(".")[0],
    name: entityId,
    state,
    attributes,
    last_changed: new Date(Date.now() - 3_600_000).toISOString(),
  };
}

type House = {
  familyId: string;
  familyName: string;
  roomName: string;
  serviceCalls: Record<string, unknown>[];
  stateRequests: () => number;
  serviceRequests: () => number;
};

/** A household of its own with one room holding `devices`, and HA stubbed. */
async function stubbedHouse(
  page: Page,
  baseURL: string | undefined,
  testInfo: TestInfo,
  devices: { label: string; entity: StubEntity }[],
): Promise<House> {
  const stamp = `${testInfo.project.name}-${Date.now()}`;
  const familyName = `probe-longtail-${stamp}`;
  const roomName = `probe-room-${stamp}`;
  const states = new Map(devices.map(({ entity: e }) => [e.entity_id, e]));
  const serviceCalls: Record<string, unknown>[] = [];
  let stateRequests = 0;
  let serviceRequests = 0;

  await page.route(/\/api\/homeassistant\/states/, async (route) => {
    stateRequests += 1;
    const asked = new URL(route.request().url()).searchParams.get("entity_ids")?.split(",") ?? [];
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ entities: asked.filter((id) => states.has(id)).map((id) => states.get(id)) }),
    });
  });
  await page.route(/\/api\/homeassistant\/history/, async (route) => {
    const asked = new URL(route.request().url()).searchParams.get("entity_ids") ?? "";
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ histories: [{ entity_id: asked, history: [] }] }),
    });
  });
  await page.route(/\/api\/homeassistant\/services/, async (route) => {
    serviceRequests += 1;
    serviceCalls.push(JSON.parse(route.request().postData() ?? "{}"));
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ success: true, affected_entities: [] }),
    });
  });

  await page.context().addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" },
  ]);
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const familyId = await createThrowawayFamily(page, familyName);
  await gotoAfterJoin(page, "/home-automation");

  const seeded = await page.evaluate(
    async ({ familyId, roomName, devices }) => {
      const put = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          family_id: familyId,
          key: "home_assistant",
          value: { url: "http://home-assistant.invalid:8123", access_token: "e2e-not-a-real-token" },
        }),
      });
      if (!put.ok) return `settings ${put.status}`;
      const room = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ family_id: familyId, name: roomName }),
      });
      if (!room.ok) return `room ${room.status}`;
      const roomId = ((await room.json()) as { room: { id: string } }).room.id;
      for (const { label, entityId } of devices) {
        const res = await fetch("/api/catalogue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            family_id: familyId, kind: "ha_entity", entity_id: entityId, name: label, room_id: roomId,
          }),
        });
        if (!res.ok) return `catalogue ${label} ${res.status}`;
      }
      return null;
    },
    {
      familyId,
      roomName,
      devices: devices.map(({ label, entity: e }) => ({ label, entityId: e.entity_id })),
    },
  );
  if (seeded) throw new Error(`seeding: ${seeded}`);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1, name: "Home automation" })).toBeVisible({
    timeout: 30_000,
  });
  return {
    familyId, familyName, roomName, serviceCalls,
    stateRequests: () => stateRequests,
    serviceRequests: () => serviceRequests,
  };
}

/** One device's card, by its (unique, generated) name. */
function tile(page: Page, name: string): Locator {
  return page.locator(
    `xpath=//p[normalize-space(.)="${name}"]/ancestor::div[contains(@class,"rounded-2xl")][1]`,
  );
}

/** Open a tile's sheet; wait for the poll to have delivered its state first. */
async function openSheet(page: Page, name: string, testInfo: TestInfo): Promise<Locator> {
  await expect(tile(page, name)).toBeVisible({ timeout: 20_000 });
  await tile(page, name).getByRole("button", { name, exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible({ timeout: 10_000 });
  await expect(sheet.getByRole("heading", { name })).toBeVisible();
  if (SHOTS) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: testInfo.outputPath(`${name.replace(/-\d+$/, "")}.png`) });
  }
  return sheet;
}

async function closeSheet(page: Page, sheet: Locator): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
}

/** The next service call, after `count` have already arrived. */
async function nthCall(house: House, count: number): Promise<Record<string, unknown>> {
  await expect
    .poll(() => house.serviceCalls.length, { timeout: 10_000, message: "service calls" })
    .toBe(count + 1);
  return house.serviceCalls[count];
}

/** Confirm the §6 question naming `title`, and nothing else. */
async function confirm(page: Page, title: string, button: string): Promise<void> {
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(title)).toBeVisible();
  await dialog.getByRole("button", { name: button, exact: true }).click();
  await expect(dialog).toBeHidden();
}

test.describe("the long tail's detail sheets — RFC-008 §4.5", () => {
  test.skip(!FAMILY_CODE, "needs a running stack");
  test.use({ serviceWorkers: "block" });
  // A household per test (rate-limited to five a minute per IP) and a dozen
  // sheets opened in each.
  test.describe.configure({ timeout: 180_000 });

  test("the helpers: press, set, choose, count, time, edit — and a password nobody sees", async ({
    page,
    baseURL,
  }, testInfo) => {
    const n = Date.now();
    const names = {
      button: `probe-doorbell-${n}`,
      number: `probe-target-${n}`,
      select: `probe-mode-${n}`,
      counter: `probe-glasses-${n}`,
      timer: `probe-tea-${n}`,
      time: `probe-alarm-${n}`,
      text: `probe-note-${n}`,
      secret: `probe-wifi-${n}`,
    };
    const id = (domain: string, slug: string) => `${domain}.probe_${slug}_${testInfo.project.name}_${n}`;
    const ids = {
      button: id("button", "doorbell"),
      number: id("number", "target"),
      select: id("input_select", "mode"),
      counter: id("counter", "glasses"),
      timer: id("timer", "tea"),
      time: id("input_datetime", "alarm"),
      text: id("text", "note"),
      secret: id("input_text", "wifi"),
    };
    const finishes = new Date(Date.now() + 4 * 60_000).toISOString();
    const house = await stubbedHouse(page, baseURL, testInfo, [
      // R1: a button nobody has pressed rests at `unknown`.
      { label: names.button, entity: entity(ids.button, "unknown", { friendly_name: "Doorbell" }) },
      {
        label: names.number,
        entity: entity(ids.number, "21.5", {
          min: 5, max: 30, step: 0.5, mode: "box", unit_of_measurement: "°C",
          device_class: "temperature", friendly_name: "Target",
        }),
      },
      {
        label: names.select,
        entity: entity(ids.select, "Eco", { options: ["Eco", "Comfort", "Off"], editable: true }),
      },
      {
        label: names.counter,
        entity: entity(ids.counter, "3", { initial: 0, step: 1, minimum: null, maximum: null, editable: true }),
      },
      {
        label: names.timer,
        entity: entity(ids.timer, "active", {
          duration: "0:05:00", remaining: "0:05:00", finishes_at: finishes, editable: true, restore: false,
        }),
      },
      {
        label: names.time,
        entity: entity(ids.time, "07:15:00", {
          has_date: false, has_time: true, hour: 7, minute: 15, second: 0, timestamp: 26100, editable: true,
        }),
      },
      { label: names.text, entity: entity(ids.text, "Milk", { mode: "text", min: 0, max: 100, pattern: null }) },
      {
        label: names.secret,
        entity: entity(ids.secret, "hunter2-not-for-walls", { mode: "password", min: 0, max: 100, pattern: null, editable: true }),
      },
    ]);

    try {
      await expect(tile(page, names.select).getByText("Eco", { exact: true })).toBeVisible({ timeout: 20_000 });
      expect(house.stateRequests(), "the states poll was never intercepted").toBeGreaterThan(0);

      // A password-mode text never reaches the screen: not the tile, not the sheet.
      await expect(tile(page, names.secret).getByText("Hidden", { exact: true })).toBeVisible();
      let sheet = await openSheet(page, names.secret, testInfo);
      await expect(sheet.getByText("Hidden", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Edit" })).toHaveCount(0);
      await expect(page.getByText("hunter2-not-for-walls")).toHaveCount(0);
      await closeSheet(page, sheet);

      // A doorbell nobody pressed: its own words, a live Press, and a question.
      sheet = await openSheet(page, names.button, testInfo);
      await expect(sheet.getByText("Not pressed yet", { exact: true })).toBeVisible();
      await sheet.getByRole("button", { name: "Press", exact: true }).click();
      await confirm(page, `Press ${names.button}?`, "Press");
      expect(await nthCall(house, 0)).toMatchObject({ domain: "button", service: "press", entity_id: ids.button });
      await closeSheet(page, sheet);

      // `mode: box` is a stepper, stepping by `step` from the reading.
      sheet = await openSheet(page, names.number, testInfo);
      await expect(sheet.getByText("21.5 °C", { exact: true })).toBeVisible();
      await sheet.getByRole("button").filter({ has: page.locator("svg.lucide-plus") }).click();
      expect(await nthCall(house, 1)).toMatchObject({
        domain: "number", service: "set_value", entity_id: ids.number, service_data: { value: 22 },
      });
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.select, testInfo);
      await sheet.getByRole("button", { name: "Comfort", exact: true }).click();
      expect(await nthCall(house, 2)).toMatchObject({
        domain: "input_select", service: "select_option", entity_id: ids.select, service_data: { option: "Comfort" },
      });
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.counter, testInfo);
      await sheet.getByRole("button").filter({ has: page.locator("svg.lucide-plus") }).click();
      expect(await nthCall(house, 3)).toMatchObject({ domain: "counter", service: "increment", entity_id: ids.counter });
      // The screen shows the count it asked for before the poll catches up.
      await expect(sheet.getByText("4", { exact: true })).toBeVisible();
      await closeSheet(page, sheet);

      // A running timer counts down from `finishes_at`, in the timer widget's format.
      sheet = await openSheet(page, names.timer, testInfo);
      await expect(sheet.getByText("Running", { exact: true })).toBeVisible();
      // M:SS under the 4:00 it was seeded with (the clock started at seeding,
      // and a cold dev server can take minutes to get here), and ticking.
      const countdown = sheet.getByTestId("timer-countdown");
      await expect(countdown).toHaveText(/^[0-3]:\d{2}$/);
      const first = await countdown.textContent();
      await expect.poll(() => countdown.textContent(), { timeout: 5_000 }).not.toBe(first);
      await sheet.getByRole("button", { name: "Pause", exact: true }).click();
      expect(await nthCall(house, 4)).toMatchObject({ domain: "timer", service: "pause", entity_id: ids.timer });
      await closeSheet(page, sheet);

      // A time-only helper: one time input, and `set_datetime {time}` with seconds.
      sheet = await openSheet(page, names.time, testInfo);
      await expect(sheet.getByLabel("Date")).toHaveCount(0);
      // Opening the sheet must not open the platform's time picker.
      await expect(sheet.getByLabel("Time")).not.toBeFocused();
      await sheet.getByLabel("Time").fill("07:30");
      await sheet.getByRole("button", { name: "Set", exact: true }).click();
      expect(await nthCall(house, 5)).toMatchObject({
        domain: "input_datetime", service: "set_datetime", entity_id: ids.time, service_data: { time: "07:30:00" },
      });
      await closeSheet(page, sheet);

      // Editing is behind Edit, not a field that grabs a keyboard on open.
      sheet = await openSheet(page, names.text, testInfo);
      await expect(sheet.getByRole("textbox")).toHaveCount(0);
      await sheet.getByRole("button", { name: "Edit", exact: true }).click();
      await sheet.getByRole("textbox").fill("Bread");
      await sheet.getByRole("button", { name: "Save", exact: true }).click();
      expect(await nthCall(house, 6)).toMatchObject({
        domain: "text", service: "set_value", entity_id: ids.text, service_data: { value: "Bread" },
      });
      await closeSheet(page, sheet);

      expect(house.serviceRequests(), "every call went through the stub").toBe(7);
    } finally {
      await deleteThrowawayFamily(page, house.familyId, house.familyName);
    }
  });

  test("the devices: the ones that ask, the ones that do not, and what each sends", async ({
    page,
    baseURL,
  }, testInfo) => {
    const n = Date.now();
    const id = (domain: string, slug: string) => `${domain}.probe_${slug}_${testInfo.project.name}_${n}`;
    const names = {
      update: `probe-firmware-${n}`,
      siren: `probe-siren-${n}`,
      remote: `probe-tv-${n}`,
      water: `probe-garden-${n}`,
      gas: `probe-gas-${n}`,
      mower: `probe-mower-${n}`,
      heater: `probe-boiler-${n}`,
      camera: `probe-doorcam-${n}`,
    };
    const ids = {
      update: id("update", "firmware"),
      siren: id("siren", "garden"),
      remote: id("remote", "tv"),
      water: id("valve", "garden"),
      gas: id("valve", "boiler_gas"),
      mower: id("lawn_mower", "mower"),
      heater: id("water_heater", "boiler"),
      camera: id("camera", "door"),
    };
    const house = await stubbedHouse(page, baseURL, testInfo, [
      {
        label: names.update,
        entity: entity(ids.update, "on", {
          // INSTALL | BACKUP
          supported_features: 9, installed_version: "1.2.0", latest_version: "1.3.0",
          title: "Hallway sensor firmware", release_summary: "Fixes the battery reading.",
          release_url: "https://example.invalid/releases/1.3.0", in_progress: false,
          update_percentage: null, auto_update: false, skipped_version: null, display_precision: 0,
        }),
      },
      // TURN_ON | TURN_OFF | TONES — tones are not offered.
      { label: names.siren, entity: entity(ids.siren, "off", { supported_features: 7, available_tones: ["fire", "alarm"] }) },
      {
        label: names.remote,
        entity: entity(ids.remote, "on", {
          supported_features: 4, current_activity: "Watch TV", activity_list: ["Watch TV", "Play Xbox", "Radio"],
        }),
      },
      { label: names.water, entity: entity(ids.water, "closed", { supported_features: 15, device_class: "water", current_position: 0 }) },
      { label: names.gas, entity: entity(ids.gas, "closed", { supported_features: 3, device_class: "gas" }) },
      { label: names.mower, entity: entity(ids.mower, "docked", { supported_features: 7 }) },
      {
        label: names.heater,
        entity: entity(ids.heater, "eco", {
          // TARGET_TEMPERATURE | OPERATION_MODE | AWAY_MODE — HA's demo heater.
          supported_features: 7, min_temp: 43.3, max_temp: 60, current_temperature: 47, temperature: 50,
          target_temp_high: null, target_temp_low: null,
          operation_list: ["eco", "electric", "performance", "heat_pump", "off"], operation_mode: "eco", away_mode: "off",
        }),
      },
      {
        label: names.camera,
        entity: entity(ids.camera, "idle", {
          supported_features: 3, access_token: "not-for-walls-token", frontend_stream_type: "hls",
          entity_picture: "/api/camera_proxy/camera.door?token=not-for-walls-token", motion_detection: false,
        }),
      },
    ]);

    try {
      // The tile and the sheet read from one table: never `docked` on either.
      await expect(tile(page, names.mower).getByText("In its station", { exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.getByText("docked", { exact: true })).toHaveCount(0);
      expect(house.stateRequests(), "the states poll was never intercepted").toBeGreaterThan(0);

      // An update names both versions, pre-ticks the backup, and asks.
      let sheet = await openSheet(page, names.update, testInfo);
      await expect(sheet.getByText("Update available", { exact: true })).toBeVisible();
      await expect(sheet.getByText("1.2.0 → 1.3.0", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("checkbox")).toBeChecked();
      await expect(sheet.getByRole("link", { name: "Release notes" })).toHaveAttribute(
        "href", "https://example.invalid/releases/1.3.0",
      );
      await sheet.getByRole("button", { name: "Install", exact: true }).click();
      await confirm(page, `Install the update for ${names.update}?`, "Install");
      expect(await nthCall(house, 0)).toMatchObject({
        domain: "update", service: "install", entity_id: ids.update, service_data: { backup: true },
      });
      await closeSheet(page, sheet);

      // A siren asks before it sounds; dismissal sends nothing; silencing never asks.
      sheet = await openSheet(page, names.siren, testInfo);
      await sheet.getByRole("button", { name: "Sound", exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog.getByText(`Sound ${names.siren}?`)).toBeVisible();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      await page.waitForTimeout(1_000);
      expect(house.serviceCalls, "dismissal sent something").toHaveLength(1);
      await sheet.getByRole("button", { name: "Silence", exact: true }).click();
      expect(await nthCall(house, 1)).toMatchObject({ domain: "siren", service: "turn_off", entity_id: ids.siren });
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.remote, testInfo);
      await expect(sheet.getByText("Watch TV").first()).toBeVisible();
      await sheet.getByRole("button", { name: "Play Xbox", exact: true }).click();
      expect(await nthCall(house, 2)).toMatchObject({
        domain: "remote", service: "turn_on", entity_id: ids.remote, service_data: { activity: "Play Xbox" },
      });
      await closeSheet(page, sheet);

      // A water valve opens on one tap…
      sheet = await openSheet(page, names.water, testInfo);
      await expect(sheet.getByText("Closed", { exact: true }).first()).toBeVisible();
      await sheet.getByRole("button", { name: "Open", exact: true }).click();
      expect(await nthCall(house, 3)).toMatchObject({ domain: "valve", service: "open_valve", entity_id: ids.water });
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await closeSheet(page, sheet);

      // …a gas valve asks first, and has no slider it does not support.
      sheet = await openSheet(page, names.gas, testInfo);
      await expect(sheet.getByRole("slider")).toHaveCount(0);
      await sheet.getByRole("button", { name: "Open", exact: true }).click();
      await confirm(page, `Open ${names.gas}?`, "Open");
      expect(await nthCall(house, 4)).toMatchObject({ domain: "valve", service: "open_valve", entity_id: ids.gas });
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.mower, testInfo);
      await expect(sheet.getByText("In its station", { exact: true })).toBeVisible();
      await sheet.getByRole("button", { name: "Start mowing", exact: true }).click();
      await confirm(page, `Start ${names.mower}?`, "Start mowing");
      expect(await nthCall(house, 5)).toMatchObject({
        domain: "lawn_mower", service: "start_mowing", entity_id: ids.mower,
      });
      await closeSheet(page, sheet);

      // A water heater's state *is* its operation mode, as a word.
      sheet = await openSheet(page, names.heater, testInfo);
      await expect(sheet.getByText("Eco", { exact: true }).first()).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Turn on", exact: true })).toHaveCount(0);
      await sheet.getByRole("button", { name: "Heat pump", exact: true }).click();
      expect(await nthCall(house, 6)).toMatchObject({
        domain: "water_heater", service: "set_operation_mode", entity_id: ids.heater,
        service_data: { operation_mode: "heat_pump" },
      });
      await closeSheet(page, sheet);

      // A camera: on/off and a link to the live view — never the token.
      sheet = await openSheet(page, names.camera, testInfo);
      await expect(sheet.getByText("Idle", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("link", { name: "Open the cameras" })).toHaveAttribute("href", "/cameras");
      await expect(page.getByText("not-for-walls-token")).toHaveCount(0);
      await sheet.getByRole("button", { name: "Turn off", exact: true }).click();
      expect(await nthCall(house, 7)).toMatchObject({ domain: "camera", service: "turn_off", entity_id: ids.camera });
      await closeSheet(page, sheet);

      expect(house.serviceRequests(), "every call went through the stub").toBe(8);
    } finally {
      await deleteThrowawayFamily(page, house.familyId, house.familyName);
    }
  });

  test("the read-only domains: words, no switch Home Assistant would refuse, and a group's one pair", async ({
    page,
    baseURL,
  }, testInfo) => {
    const n = Date.now();
    const id = (domain: string, slug: string) => `${domain}.probe_${slug}_${testInfo.project.name}_${n}`;
    const names = {
      person: `probe-anna-${n}`,
      sun: `probe-sun-${n}`,
      zone: `probe-home-${n}`,
      schedule: `probe-heating-${n}`,
      calendar: `probe-family-${n}`,
      event: `probe-bell-${n}`,
      group: `probe-downstairs-${n}`,
    };
    const ids = {
      person: id("person", "anna"),
      sun: id("sun", "sun"),
      zone: id("zone", "home"),
      schedule: id("schedule", "heating"),
      calendar: id("calendar", "family"),
      event: id("event", "bell"),
      group: id("group", "downstairs"),
    };
    const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const house = await stubbedHouse(page, baseURL, testInfo, [
      {
        label: names.person,
        entity: entity(ids.person, "not_home", {
          editable: true, id: "anna", device_trackers: ["device_tracker.anna_phone"],
          latitude: 52.520008, longitude: 13.404954, gps_accuracy: 12, source: "device_tracker.anna_phone",
          user_id: "abc123",
        }),
      },
      {
        label: names.sun,
        entity: entity(ids.sun, "above_horizon", {
          next_dawn: inHours(20), next_dusk: inHours(5), next_midnight: inHours(9), next_noon: inHours(21),
          next_rising: inHours(20.5), next_setting: inHours(4.5), elevation: 12.4, azimuth: 201.3, rising: false,
        }),
      },
      {
        label: names.zone,
        entity: entity(ids.zone, "2", {
          latitude: 52.52, longitude: 13.4, radius: 100, passive: false,
          persons: ["person.anna", "person.ben"], editable: true,
        }),
      },
      { label: names.schedule, entity: entity(ids.schedule, "on", { next_event: inHours(2), editable: true }) },
      {
        label: names.calendar,
        entity: entity(ids.calendar, "on", {
          message: "Swimming lesson", all_day: false, start_time: "2026-12-03 16:00:00",
          end_time: "2026-12-03 17:00:00", location: "Pool", description: "",
        }),
      },
      {
        label: names.event,
        entity: entity(ids.event, "2026-12-03T17:42:10.123+00:00", {
          event_types: ["ring"], event_type: "ring", device_class: "doorbell",
        }),
      },
      {
        label: names.group,
        entity: entity(ids.group, "on", {
          entity_id: ["light.hall", "light.kitchen", "light.stairs"], order: 0,
        }),
      },
    ]);

    try {
      await expect(tile(page, names.zone)).toBeVisible({ timeout: 20_000 });
      expect(house.stateRequests(), "the states poll was never intercepted").toBeGreaterThan(0);

      let sheet = await openSheet(page, names.person, testInfo);
      await expect(sheet.getByText("Away", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("heading", { name: "Actions" })).toHaveCount(0);
      // No coordinates on a hallway wall.
      await expect(sheet.getByText("52.52", { exact: false })).toHaveCount(0);
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.sun, testInfo);
      await expect(sheet.getByText("The sun is up", { exact: true })).toBeVisible();
      await expect(sheet.getByText(/Rises .+ · Sets .+/)).toBeVisible();
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.zone, testInfo);
      await expect(sheet.getByText("2 people here", { exact: true })).toBeVisible();
      await expect(sheet.getByText("Anna, Ben").first()).toBeVisible();
      await closeSheet(page, sheet);

      // A schedule reports on/off and still gets no switch: HA refuses one.
      sheet = await openSheet(page, names.schedule, testInfo);
      await expect(sheet.getByText("On now", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: /Turn (on|off)/ })).toHaveCount(0);
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.calendar, testInfo);
      await expect(sheet.getByText("Something's on now", { exact: true })).toBeVisible();
      await expect(sheet.getByText(/^Swimming lesson · /)).toBeVisible();
      await expect(sheet.getByRole("link", { name: "Open the calendar" })).toHaveAttribute("href", "/calendar");
      await expect(sheet.getByRole("button", { name: /Turn (on|off)/ })).toHaveCount(0);
      await closeSheet(page, sheet);

      sheet = await openSheet(page, names.event, testInfo);
      await expect(sheet.getByText(/^Last event /)).toBeVisible();
      await expect(sheet.getByText("Ring", { exact: true }).first()).toBeVisible();
      await closeSheet(page, sheet);

      // A group: its member count, and the one pair that works across members.
      sheet = await openSheet(page, names.group, testInfo);
      await expect(sheet.getByText("3 members", { exact: true })).toBeVisible();
      await sheet.getByRole("button", { name: "Turn off", exact: true }).click();
      await expect
        .poll(() => house.serviceCalls.length, { timeout: 10_000, message: "service calls" })
        .toBe(1);
      expect(house.serviceCalls[0]).toMatchObject({
        domain: "homeassistant", service: "turn_off", entity_id: ids.group,
      });
      await closeSheet(page, sheet);

      expect(house.serviceRequests(), "only the group sent anything").toBe(1);
    } finally {
      await deleteThrowawayFamily(page, house.familyId, house.familyName);
    }
  });
});
