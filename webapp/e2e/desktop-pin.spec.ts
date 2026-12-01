import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

/**
 * The desktop app's PIN prompt (RFC-025 §5.4) asks /api/desktop/pin itself.
 * It must be the same check as Settings, behind the same rate limit, and a
 * right PIN there opens the app's menu, not the webapp's Settings.
 */
const route = readFileSync("src/app/api/desktop/pin/route.ts", "utf8");

test("only a signed-in device of the family asks, for its own family", () => {
  expect(route.match(/await requireSession\(request\)/g)).toHaveLength(2);
  expect(route).toContain("auth.session.familyId");
  expect(route).not.toMatch(/family_id/);
});

test("the same check and rate limit as Settings, not a second budget of guesses", () => {
  expect(route).toMatch(/import \{[^}]*verifySettingsPin[^}]*\} from "@\/lib\/settings-pin"/);
  expect(route).not.toMatch(/timingSafeEqual|loadStoredPin|===\s*stored/);
});

test("a right PIN does not unlock Settings for the session", () => {
  expect(route).not.toContain("unlockSettings");
});

test("a failed lookup fails closed, and nothing is cached", () => {
  // A 503 makes the app keep asking for the PIN it knows of; `{ set: false }`
  // on an error would turn the prompt into a plain confirm.
  expect(route).toMatch(/catch[^]*status: 503/);
  expect(route.match(/NO_STORE/g)!.length).toBeGreaterThanOrEqual(6);
});
