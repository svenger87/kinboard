import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_BEDTIME } from "../src/lib/creature-mood";
import {
  displayPolicyFor,
  parseDisplayPolicyInput,
  readStoredDisplayPolicy,
  samePolicy,
  type DisplayPolicyInputs,
} from "../src/lib/desktop-display-policy";
import { layoutSizeToMatch } from "../src/lib/desktop-bridge";
import { presenceAuthPath, presenceDeviceForSession } from "../src/lib/presence-auth";

/**
 * The webapp's half of the desktop app's wall-screen chain (RFC-025 §7.2,
 * §8.1, §8.2; desktop/README.md, "The contract between webapp and
 * app"): the display rules the page hands the app, the layout size it zooms
 * to, the presence route taking the device's own session, and the migration
 * that stores the rules.
 */

const read = (rel: string) => readFileSync(rel, "utf8");
/** Source without comments, so a guard is not satisfied by prose. */
const codeOnly = (src: string) => src.replace(/\/\*[^]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

const base: DisplayPolicyInputs = {
  stored: null,
  screensaverNight: false,
  bedtime: DEFAULT_BEDTIME,
  timeZone: "Europe/Berlin",
  hasPresenceSensor: false,
};

test.describe("the display policy the app is sent", () => {
  test("defaults: display off at night, the family's bedtime and time zone, always on without a sensor", () => {
    expect(displayPolicyFor(base)).toEqual({
      night: "off",
      from: "20:00",
      to: "06:30",
      timeZone: "Europe/Berlin",
      dayOffAfter: null,
    });
  });

  test("defaults: the night clock when the family's screensaver night is on", () => {
    expect(displayPolicyFor({ ...base, screensaverNight: true }).night).toBe("clock");
    // Unknown is not on.
    expect(displayPolicyFor({ ...base, screensaverNight: undefined }).night).toBe("off");
  });

  test("defaults: 30 s without presence with a sensor", () => {
    expect(displayPolicyFor({ ...base, hasPresenceSensor: true }).dayOffAfter).toBe(30);
    expect(displayPolicyFor({ ...base, hasPresenceSensor: null }).dayOffAfter).toBeNull();
  });

  test("defaults: the times follow the family's own bedtime", () => {
    const p = displayPolicyFor({ ...base, bedtime: { sleep: 21 * 60 + 15, wake: 7 * 60 } });
    expect([p.from, p.to]).toEqual(["21:15", "07:00"]);
  });

  test("stored choices win over the defaults, field by field", () => {
    const p = displayPolicyFor({
      ...base,
      screensaverNight: true,
      hasPresenceSensor: true,
      stored: { night: "normal", from: "22:00", to: "05:45", dayOffAfter: 120 },
    });
    expect(p).toEqual({ night: "normal", from: "22:00", to: "05:45", timeZone: "Europe/Berlin", dayOffAfter: 120 });
    // Only the night stored: times and day still follow the family.
    const q = displayPolicyFor({ ...base, hasPresenceSensor: true, stored: { night: "clock" } });
    expect(q).toEqual({ night: "clock", from: "20:00", to: "06:30", timeZone: "Europe/Berlin", dayOffAfter: 30 });
  });

  test("always on by day, stored, with a sensor; and no timeout without one whatever was stored", () => {
    expect(displayPolicyFor({ ...base, hasPresenceSensor: true, stored: { dayOffAfter: null } }).dayOffAfter).toBeNull();
    expect(displayPolicyFor({ ...base, hasPresenceSensor: false, stored: { dayOffAfter: 60 } }).dayOffAfter).toBeNull();
  });

  test("a broken stored row falls back per field, and half a pair of times is no times", () => {
    expect(readStoredDisplayPolicy({ night: "dim", from: "25:00", to: "06:00", dayOffAfter: 2 })).toEqual({});
    expect(readStoredDisplayPolicy("clock")).toEqual({});
    expect(readStoredDisplayPolicy([1])).toEqual({});
    const p = displayPolicyFor({ ...base, stored: { from: "22:00" } });
    expect([p.from, p.to]).toEqual(["20:00", "06:30"]);
  });

  test("the shape is exactly the contract's", () => {
    const p = displayPolicyFor({ ...base, hasPresenceSensor: true });
    expect(Object.keys(p).sort()).toEqual(["dayOffAfter", "from", "night", "timeZone", "to"]);
    expect(p.from).toMatch(/^\d\d:\d\d$/);
    expect(samePolicy(p, { ...p })).toBe(true);
    expect(samePolicy(p, { ...p, dayOffAfter: 31 })).toBe(false);
    expect(samePolicy(null, p)).toBe(false);
  });
});

test.describe("what PUT /api/devices/[id]/display accepts", () => {
  test("null, and objects of the known fields", () => {
    expect(parseDisplayPolicyInput(null)).toEqual({ ok: true, policy: null });
    expect(parseDisplayPolicyInput({})).toEqual({ ok: true, policy: {} });
    expect(parseDisplayPolicyInput({ night: "clock", from: "21:00", to: "06:30", dayOffAfter: null })).toEqual({
      ok: true,
      policy: { night: "clock", from: "21:00", to: "06:30", dayOffAfter: null },
    });
  });

  for (const [what, body] of [
    ["an unknown field", { night: "off", brightness: 3 }],
    ["an unknown night", { night: "dim" }],
    ["one time without the other", { from: "21:00" }],
    ["a time that is not HH:MM", { from: "9pm", to: "06:00" }],
    ["a delay too short", { dayOffAfter: 1 }],
    ["a delay too long", { dayOffAfter: 7200 }],
    ["a fractional delay", { dayOffAfter: 30.5 }],
    ["a string delay", { dayOffAfter: "30" }],
    ["an array", []],
    ["a string", "off"],
  ] as const) {
    test(`refuses ${what}`, () => {
      expect(parseDisplayPolicyInput(body).ok).toBe(false);
    });
  }

  test("the route checks the session and the settings PIN, and writes only display_policy of the family's device", () => {
    const src = codeOnly(read("src/app/api/devices/[id]/display/route.ts"));
    expect(src).toContain("await requireSession(request)");
    expect(src.indexOf("requireSettingsUnlock(auth.session)")).toBeGreaterThan(0);
    expect(src.indexOf("requireSettingsUnlock(auth.session)")).toBeLessThan(src.indexOf(".update("));
    expect(src).toMatch(/\.update\(\{ display_policy: parsed\.policy \}\)/);
    expect(src).toMatch(/\.eq\("family_id", familyId\)/);
    expect(src).toContain("const familyId = auth.session.familyId");
    expect(src).toContain("parseDisplayPolicyInput(");
  });
});

test.describe("the layout size the app zooms to", () => {
  test("the running layout's design size, or null", () => {
    expect(layoutSizeToMatch({ width: 1080, height: 1920 })).toEqual({ width: 1080, height: 1920 });
    expect(layoutSizeToMatch({ width: 1279.6, height: 800.2 })).toEqual({ width: 1280, height: 800 });
    expect(layoutSizeToMatch(null)).toBeNull();
    expect(layoutSizeToMatch(undefined)).toBeNull();
    expect(layoutSizeToMatch({ width: 0, height: 800 })).toBeNull();
  });
});

test.describe("the provider calls only what the app has", () => {
  const src = codeOnly(read("src/components/desktop-bridge-provider.tsx"));
  test("displayPolicy and matchLayout behind a typeof check, the policy from the pure function", () => {
    expect(src).toContain('typeof bridge.displayPolicy !== "function"');
    expect(src).toContain('typeof bridge.matchLayout !== "function"');
    expect(src).toContain("displayPolicyFor(");
    expect(src).toContain("bridge.matchLayout(size)");
    // The same resolution as the screensaver and the designed Home.
    expect(src).toContain("resolveLayout(");
  });
  test("the exit and fullscreen buttons appear only with the app's methods", () => {
    const controls = codeOnly(read("src/components/settings/desktop-app-controls.tsx"));
    expect(controls).toContain('typeof bridge?.exitApp === "function"');
    expect(controls).toContain('typeof bridge?.leaveFullscreen === "function"');
    expect(controls).toContain("if (!can.exit && !can.leave) return null;");
  });
});

test.describe("POST /api/presence with the device's own session", () => {
  const OWN = "c1a0de00-0025-4000-8000-00000000d001";
  const OTHER = "c1a0de00-0025-4000-8000-00000000d002";

  test("the session path only without an Authorization header", () => {
    expect(presenceAuthPath(false, true)).toBe("session");
    expect(presenceAuthPath(true, true)).toBe("bearer");
    expect(presenceAuthPath(true, false)).toBe("bearer");
    // Neither: the token path, which answers as it always did.
    expect(presenceAuthPath(false, false)).toBe("bearer");
  });

  test("reports for its own device, named or left out", () => {
    expect(presenceDeviceForSession(OWN, OWN)).toEqual({ ok: true, deviceId: OWN });
    expect(presenceDeviceForSession(OWN, OWN.toUpperCase())).toEqual({ ok: true, deviceId: OWN });
    expect(presenceDeviceForSession(OWN, undefined)).toEqual({ ok: true, deviceId: OWN });
    expect(presenceDeviceForSession(OWN, null)).toEqual({ ok: true, deviceId: OWN });
  });

  test("refuses another device of the family, and a session with no device", () => {
    expect(presenceDeviceForSession(OWN, OTHER)).toEqual({ ok: false, status: 401, error: "not authenticated" });
    expect(presenceDeviceForSession(null, OWN)).toMatchObject({ ok: false, status: 401 });
    expect(presenceDeviceForSession(null, undefined)).toMatchObject({ ok: false, status: 401 });
    expect(presenceDeviceForSession(OWN, 42)).toMatchObject({ ok: false, status: 400 });
  });

  test("the route: the session path records the decided device; the bearer path is unchanged", () => {
    const src = codeOnly(read("src/app/api/presence/route.ts"));
    const post = src.slice(src.indexOf("export async function POST"), src.indexOf("function record("));
    const sessionPath = post.slice(0, post.indexOf("let expected"));
    expect(sessionPath).toContain('request.headers.has("authorization")');
    expect(sessionPath).toContain("await requireSession(request)");
    expect(sessionPath).toContain("presenceDeviceForSession(auth.session.deviceId, body.device_id)");
    expect(sessionPath).toContain("record(own.deviceId,");
    expect(sessionPath).not.toMatch(/record\(body\.device_id|record\(device_id/);
    // The token path: the family's or the server's token, constant-time, device_id required.
    const bearer = post.slice(post.indexOf("let expected"));
    expect(bearer).toContain("presenceSensorToken(body?.device_id)");
    expect(bearer).toContain("tokensMatch(supplied, expected)");
    expect(bearer).toContain("device_id and presence (boolean) required");
    expect(bearer.indexOf("tokensMatch(")).toBeLessThan(bearer.indexOf("record(device_id"));
  });
});

test.describe("migration 099", () => {
  const FILE = "docker/migrations/099_device_display_policy.sql";
  const sql = read(FILE);
  const code = sql.replace(/--.*$/gm, "");

  test("idempotent: the column if not exists, the trigger dropped before it is made again", () => {
    expect(code).toMatch(/ALTER TABLE public\.devices\s+ADD COLUMN IF NOT EXISTS display_policy JSONB;/);
    expect(code.indexOf("DROP TRIGGER IF EXISTS kinboard_change_feed ON public.devices")).toBeGreaterThan(0);
    expect(code.indexOf("DROP TRIGGER IF EXISTS")).toBeLessThan(code.indexOf("CREATE TRIGGER"));
    // Nullable, no default: NULL is "the defaults".
    expect(code).not.toMatch(/display_policy JSONB[^;]*(NOT NULL|DEFAULT)/i);
  });

  test("the browser roles get no write on it, and a running app hears of a change", () => {
    expect(code).not.toMatch(/GRANT/i);
    expect(code).toMatch(/UPDATE OF is_kiosk, layout_id, has_presence_sensor, display_policy ON public\.devices/);
  });

  test("passes the additive-migrations lint on its own", () => {
    const dir = mkdtempSync(join(tmpdir(), "mig099-"));
    try {
      const mig = join(dir, "migrations");
      mkdirSync(mig);
      writeFileSync(join(mig, "099_device_display_policy.sql"), sql);
      const allow = join(dir, "allow.json");
      writeFileSync(allow, JSON.stringify({ entries: [] }));
      const script = resolve(__dirname, "../../scripts/ci/check-additive-migrations.mjs");
      const r = spawnSync(process.execPath, [script, "--dir", mig, "--allowlist", allow], { encoding: "utf8" });
      expect(r.status, (r.stdout ?? "") + (r.stderr ?? "")).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the generated types know the column", () => {
    expect(read("src/types/database.generated.ts").match(/display_policy\??: Json \| null/g)).toHaveLength(3);
  });
});
