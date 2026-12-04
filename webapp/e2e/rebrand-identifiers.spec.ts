import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildIcsCalendar } from "../src/lib/ics-export";
import { mainManifest, shoppingManifest } from "../src/lib/pwa-manifest";

/**
 * The product's visible name changes; these identifiers must not. Each one is
 * stored or configured somewhere this repository cannot reach, so renaming it
 * breaks an install that already exists:
 *
 * - the calendar UID suffix: every calendar app subscribed to the feed keys its
 *   copy of an event on the UID, so a new suffix duplicates every event once;
 * - the `KINBOARD_*` environment variables: they live in each install's own
 *   `.env`, compose overlay and kiosk, which an upgrade does not rewrite. They
 *   are `TIEDENWERK_*` now, and the old names are still read until 2.0;
 * - (no longer the Home Assistant domain: since the integration's 2.0 it is
 *   `tiedenwerk`, and the integration takes an old `kinboard` setup over
 *   itself; the test below pins that the docs name the new ids);
 * - the PWA's identity: a new manifest id or scope installs a second app.
 *
 * No stack needed.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

test("the calendar feed keeps its UID suffix; PRODID says Tiedenwerk", () => {
  const ics = buildIcsCalendar(
    [{
      id: "00000000-0000-0000-0000-000000000001",
      title: "Swimming",
      description: null,
      location: null,
      start_at: "2026-11-24T16:00:00Z",
      end_at: "2026-11-24T17:00:00Z",
      all_day: false,
    }],
    "Family",
    "Europe/Berlin",
  );
  // The UID is an event's identity in every subscribed calendar app: it keeps
  // its suffix for good. PRODID only says which program wrote the file.
  expect(ics).toContain("UID:00000000-0000-0000-0000-000000000001@kinboard\r\n");
  expect(ics).toContain("PRODID:-//Tiedenwerk//Calendar//EN\r\n");
});

test("the old KINBOARD_ environment variables are still read next to the new TIEDENWERK_ ones", () => {
  // New installs are written with TIEDENWERK_*; an existing .env, compose
  // overlay or kiosk keeps working with KINBOARD_* until 2.0 (env-rename.spec.ts
  // checks the fallback order itself).
  const where: [string, string[]][] = [
    ["docker/docker-compose.yml", ["${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}", "${TIEDENWERK_DEMO_FAMILY_CODE:-${KINBOARD_DEMO_FAMILY_CODE:-}}"]],
    ["docker/docker-compose.diun.yml", ["${TIEDENWERK_PROJECT_DIR:-${KINBOARD_PROJECT_DIR}}"]],
    ["src/app/api/demo/route.ts", ['envVar("DEMO_FAMILY_CODE")']],
    ["src/lib/safe-image-search.ts", ['envVar("IMAGE_SEARCH")']],
    ["src/lib/env.ts", ['"TIEDENWERK_"', '"KINBOARD_"']],
    ["../kiosk/presence-sensor.py", ['env_var("PRESENCE_TOKEN")', '"KINBOARD_" + name']],
    ["../hardware/presence-sensor.py", ['env_var("PRESENCE_TOKEN")', '"KINBOARD_" + name']],
    ["docker/start.sh", ["${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}"]],
    // The shell scripts read both through the one helper (env-rename.spec.ts).
    ["docker/tiedenwerk-self-update.sh", ['. "$TW_ENV_HELPER"', "tw_env_alias"]],
    ["docker/env-names.sh", ["TW_ENV_NEW=TIEDENWERK_", "TW_ENV_OLD=KINBOARD_"]],
    ["../setup.sh", ["${TIEDENWERK_URL:-${KINBOARD_URL:-}}"]],
    ["../install.sh", ["${TIEDENWERK_DIR:-${KINBOARD_DIR:-", "${TIEDENWERK_URL:-${KINBOARD_URL:-}}"]],
  ];
  for (const [file, names] of where) {
    const text = read(file);
    for (const name of names) expect(text, `${name} in ${file}`).toContain(name);
  }
  // The help text tells people which variable to set on the kiosk.
  for (const locale of ["en", "de", "fr", "zh"]) {
    expect(read(`messages/${locale}.json`), locale).toContain("<code>TIEDENWERK_PRESENCE_TOKEN</code>");
  }
});

test("the docs name the Home Assistant integration's tiedenwerk ids, not the old kinboard ones", () => {
  // The integration lives in its own repository, whose tests pin the domain
  // itself (`tiedenwerk` since its 2.0). The app's docs must use the new
  // entity, action and calendar ids; the old ones exist only in the one
  // sentence about taking over a setup from before the rename.
  const docs = ["../README.md", "../docs/wiki/Home-Assistant.md", "../docs/wiki/Creatures-and-Rewards.md"];
  for (const file of docs) {
    expect(read(file), file).not.toMatch(/\b(sensor|calendar|todo|binary_sensor)\.kinboard_|`kinboard\.[a-z_]+`/);
  }
  expect(read("../README.md")).toContain("sensor.tiedenwerk_school_tomorrow");
  expect(read("../docs/wiki/Home-Assistant.md")).toContain("calendar.tiedenwerk_family_calendar");
  expect(read("../docs/wiki/Creatures-and-Rewards.md")).toContain("`tiedenwerk.request_reward`");
});

test("the PWA keeps its identity", () => {
  // Served per language (lib/pwa-manifest.ts); German is what the files said.
  const de = JSON.parse(read("messages/de.json")).pwaManifest;
  const manifest = mainManifest((k) => de[k], "de-DE");
  expect([manifest.id, manifest.scope, manifest.start_url]).toEqual(["/", "/", "/"]);
  const shopping = shoppingManifest((k) => de[k], "de-DE");
  expect([shopping.id, shopping.scope, shopping.start_url]).toEqual(["/einkaufen", "/einkaufen", "/einkaufen"]);
  // The long name is for install prompts; the home-screen label is short_name
  // (Android) and the Apple web-app title (iOS), both one short word.
  expect(shopping.name).toBe("Tiedenwerk · Einkaufsliste");
  expect(shopping.short_name).toBe("Einkauf");
  expect(read("src/app/einkaufen/layout.tsx")).toContain('title: t("shoppingAppShortName"),');
  // Its icons keep their paths, so an installed shopping app updates in place.
  expect(shopping.icons.map((i: { src: string }) => i.src)).toEqual([
    "/icons/icon-shopping-192.png", "/icons/icon-shopping-512.png",
    "/icons/icon-shopping-maskable-192.png", "/icons/icon-shopping-maskable-512.png",
  ]);
});

test("the assistant-facing name and the session token's issuer are tiedenwerk; nothing checks either", () => {
  // MCP clients key a connector on its URL and the scopes it was granted, not
  // on serverInfo.name, so a connected ChatGPT or Claude keeps working. The
  // OAuth scopes carry no product name and are never renamed.
  expect(read("src/lib/mcp/server.ts")).toMatch(/name: "tiedenwerk",/);
  expect(read("src/lib/oauth/config.ts")).not.toMatch(/kinboard/i);
  // No code reads a family token's `iss`; PostgREST checks only the signature.
  expect(read("src/lib/family-jwt.ts")).toContain('iss: "tiedenwerk",');
  // The service-role key is derived from the JWT secret over a fixed payload:
  // its `iss` is part of the key's bytes, and the webapp, the images and an
  // older container during an update must all derive the same key.
  expect(read("src/lib/env.ts")).toContain('"iss":"kinboard"');
  expect(read("image/secrets-store.mjs")).toContain('iss: "kinboard"');
});
