import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOnly } from "./source-helpers";
import {
  CAMERA_STATES,
  LAWN_MOWER_ACTIVITIES,
  TIMER_STATES,
  WATER_HEATER_OPERATIONS,
  WEATHER_CONDITIONS,
  classifyEntityHistory,
  inputDatetimeData,
  isRestingUnknown,
  isSecretText,
  longTailStateWord,
  numberControlKind,
  parseHaDuration,
  personNameFromEntityId,
  restingUnknownCopyKey,
  textValueAllowed,
  timerSecondsLeft,
  withSeconds,
} from "../src/lib/ha-entity-display";
import {
  CAMERA_FEATURE,
  LAWN_MOWER_FEATURE,
  REMOTE_FEATURE,
  SIREN_FEATURE,
  UPDATE_FEATURE,
  VALVE_FEATURE,
  WATER_HEATER_FEATURE,
  supportsFeature,
} from "../src/lib/ha-features";
import { DANGEROUS_ACTIONS, dangerousAction } from "../src/lib/ha-dangerous-actions";

/**
 * The long tail of RFC-008 — §4.5's second branch.
 *
 * Phase one gave sixteen domains their own controls and left the rest to the
 * shape-based fallback of §5. This branch gives the helpers (`number`,
 * `select`, `text`, the date/time family, `counter`, `timer`, `button`), the
 * remaining devices (`siren`, `remote`, `valve`, `lawn_mower`,
 * `water_heater`, `update`, `camera`) and the read-only domains their own
 * words and, where the matrix says so, their own controls.
 *
 * What these settle without a browser: that every feature bit is the number
 * the matrix read off `home-assistant/core`, that every control states exactly
 * the service and data Home Assistant documents for it, that the state a
 * household reads is a word in all four locales, and that the read-only
 * domains get no button at all. What a rendered page settles — that each
 * sheet opens, that a press sends that body, that the gas valve asks and the
 * water valve does not — is in `entity-detail-long-tail-sheet.spec.ts`.
 */

const root = join(__dirname, "..");
const actionsSource = codeOnly(
  readFileSync(join(root, "src/components/home-assistant/entity-actions.tsx"), "utf8"),
);
const sheetSource = codeOnly(
  readFileSync(join(root, "src/components/home-assistant/entity-detail-sheet.tsx"), "utf8"),
);
const matrix = readFileSync(join(root, "../docs/rfc/008-entity-detail-coverage.md"), "utf8").replace(
  /\s*=\s*/g,
  "=",
);
const LOCALES = ["en", "de", "fr", "zh"] as const;
const messages = Object.fromEntries(
  LOCALES.map((locale) => [
    locale,
    JSON.parse(readFileSync(join(root, "messages", `${locale}.json`), "utf8")).homeAutomation,
  ]),
) as Record<(typeof LOCALES)[number], Record<string, unknown>>;

/** `homeAutomation.<a>.<b>` in one locale, or undefined. */
function lookup(locale: (typeof LOCALES)[number], key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages[locale]);
}

/** The body of one component in `entity-actions.tsx`. */
function component(name: string): string {
  const start = actionsSource.indexOf(`function ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const end = actionsSource.indexOf("\nfunction ", start + 1);
  return actionsSource.slice(start, end === -1 ? undefined : end);
}

/**
 * Every `run({ … })` descriptor in a piece of source, brace-balanced, as
 * `domain.service[data keys]`. A shorthand `domain` (the components that serve
 * two domains, `button` / `input_button`) resolves to `fallbackDomain`.
 */
function serviceCalls(source: string, fallbackDomain: string): string[] {
  const calls: string[] = [];
  for (let i = source.indexOf("run({"); i !== -1; i = source.indexOf("run({", i + 1)) {
    let depth = 0;
    let end = i + 3;
    for (; end < source.length; end++) {
      if (source[end] === "{") depth += 1;
      else if (source[end] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const descriptor = source.slice(i + 4, end + 1);
    const domain = descriptor.match(/domain:\s*"([a-z_]+)"/)?.[1] ?? fallbackDomain;
    const service = descriptor.match(/service:\s*"([a-z_]+)"/)?.[1];
    const data = descriptor.match(/service_data:\s*(?:[a-zA-Z]+\s*\?\s*)?\{([^}]*)\}/)?.[1];
    const keys = data
      ? data
          .split(",")
          .map((part) => part.split(":")[0].trim())
          .filter(Boolean)
          .sort()
      : [];
    if (service) calls.push(`${domain}.${service}${keys.length ? `[${keys.join(",")}]` : ""}`);
  }
  return calls.sort();
}

/* ────────────────────────────────────────────────────────────────────────
   Feature bits — RFC-008 R2, for the seven new tables.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("supported_features for the long tail", () => {
  test("every constant is the number the matrix read off home-assistant/core", () => {
    const tables: [string, Record<string, number>][] = [
      ["water_heater", WATER_HEATER_FEATURE],
      ["valve", VALVE_FEATURE],
      ["lawn_mower", LAWN_MOWER_FEATURE],
      ["siren", SIREN_FEATURE],
      ["remote", REMOTE_FEATURE],
      ["update", UPDATE_FEATURE],
      ["camera", CAMERA_FEATURE],
    ];
    for (const [domain, table] of tables) {
      for (const [name, bit] of Object.entries(table)) {
        expect(Number.isInteger(Math.log2(bit)), `${domain}.${name}=${bit}`).toBe(true);
        expect(matrix, `${domain}.${name}`).toContain(`${name}=${bit}`);
      }
    }
  });

  test("the bits the matrix leaves out are not defined, so nothing can offer them", () => {
    // A wall panel is not a siren console, an IR learning station or a
    // firmware version picker — RFC-008 §4.1/§4.2.
    expect(Object.keys(SIREN_FEATURE)).toEqual(["TURN_ON", "TURN_OFF"]);
    expect(Object.keys(REMOTE_FEATURE)).toEqual(["ACTIVITY"]);
    expect(Object.keys(UPDATE_FEATURE)).not.toContain("SPECIFIC_VERSION");
    expect(Object.keys(UPDATE_FEATURE)).not.toContain("RELEASE_NOTES");
    expect(Object.keys(CAMERA_FEATURE)).not.toContain("STREAM");
  });

  test("a real entity's mask reads the way Home Assistant meant it", () => {
    // A Rachio-style irrigation valve: OPEN|CLOSE, no position, no stop.
    expect(supportsFeature({ supported_features: 3 }, VALVE_FEATURE.SET_POSITION)).toBe(false);
    expect(supportsFeature({ supported_features: 3 }, VALVE_FEATURE.OPEN)).toBe(true);
    // A Husqvarna Automower reports 7: start, pause and dock.
    for (const bit of Object.values(LAWN_MOWER_FEATURE)) {
      expect(supportsFeature({ supported_features: 7 }, bit)).toBe(true);
    }
    // HA's demo water heater: TARGET_TEMPERATURE|OPERATION_MODE|AWAY_MODE = 7,
    // and no ON_OFF — so no power buttons.
    expect(supportsFeature({ supported_features: 7 }, WATER_HEATER_FEATURE.ON_OFF)).toBe(false);
    // Supervisor add-on updates: INSTALL|SPECIFIC_VERSION|BACKUP|RELEASE_NOTES = 27.
    expect(supportsFeature({ supported_features: 27 }, UPDATE_FEATURE.BACKUP)).toBe(true);
    expect(supportsFeature({ supported_features: 27 }, UPDATE_FEATURE.PROGRESS)).toBe(false);
  });
});

/* ────────────────────────────────────────────────────────────────────────
   The services each control sends — domain, service and data keys, exactly
   as Home Assistant's services.yaml documents them.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("the services each long-tail control states", () => {
  const expected: [component: string, fallbackDomain: string, calls: string[]][] = [
    ["ButtonActions", "button", ["button.press"]],
    ["NumberActions", "number", ["number.set_value[value]"]],
    ["SelectActions", "select", ["select.select_option[option]"]],
    // The +/− is one `run` with a computed service, checked on its own below.
    ["CounterActions", "counter", ["counter.reset"]],
    ["TimerActions", "timer", []],
    ["TextActions", "text", ["text.set_value[value]"]],
    [
      "UpdateActions",
      "update",
      ["update.clear_skipped", "update.install[backup]", "update.skip"],
    ],
    ["SirenActions", "siren", ["siren.turn_off", "siren.turn_on"]],
    [
      "RemoteActions",
      "remote",
      ["remote.turn_off", "remote.turn_on", "remote.turn_on[activity]"],
    ],
    [
      "ValveActions",
      "valve",
      [
        "valve.close_valve", "valve.open_valve", "valve.set_valve_position[position]",
        "valve.stop_valve",
      ],
    ],
    [
      "LawnMowerActions",
      "lawn_mower",
      ["lawn_mower.dock", "lawn_mower.pause", "lawn_mower.start_mowing"],
    ],
    ["CameraActions", "camera", ["camera.turn_off", "camera.turn_on"]],
  ];

  for (const [name, fallbackDomain, calls] of expected) {
    test(`${name} states ${calls.length ? calls.join(", ") : "its services through a helper"}`, () => {
      const found = serviceCalls(component(name), fallbackDomain);
      expect(found).toEqual([...calls].sort());
    });
  }

  test("the counter steps with increment and decrement, not set_value", () => {
    // Relative calls, so two panels tapping at once both count.
    const body = component("CounterActions");
    expect(body).toContain('service: direction > 0 ? "increment" : "decrement"');
    expect(body).not.toContain('"set_value"');
  });

  test("the timer calls start, pause, cancel and finish and nothing else", () => {
    const body = component("TimerActions");
    expect(body).toContain('run({ domain: "timer", service, entity_id: id })');
    const services = [...body.matchAll(/call\("([a-z_]+)"\)/g)].map((m) => m[1]).sort();
    expect([...new Set(services)]).toEqual(["cancel", "finish", "pause", "start"]);
  });

  test("the water heater sends HA's own field names", () => {
    const body = component("WaterHeaterActions");
    expect(body).toContain('run({ domain: "water_heater", service, entity_id: id, service_data })');
    for (const call of [
      'call("turn_on")',
      'call("turn_off")',
      'call("set_temperature", { temperature: next })',
      'call("set_operation_mode", { operation_mode })',
      'call("set_away_mode", { away_mode: !away })',
    ]) {
      expect(body, call).toContain(call);
    }
  });

  test("the date/time picker sends the field each domain's set_value wants", () => {
    const body = component("DateTimeActions");
    // `date.set_value {date}`, `time.set_value {time}`, `datetime.set_value
    // {datetime}` and `input_datetime.set_datetime` — the helper's service
    // has a different name from the entity domains' one, and that is the
    // mistake that compiles, renders and 400s.
    expect(body).toContain('service: "set_value", entity_id: id, service_data: { date }');
    expect(body).toContain('service_data: { time: withSeconds(time) }');
    expect(body).toContain("service_data: { datetime: new Date(`${date}T${time}`).toISOString() }");
    expect(body).toContain('domain: "input_datetime", service: "set_datetime"');
  });

  test("a number or select serving two domains sends to the entity's own domain", () => {
    // `input_number.set_value` and `number.set_value` share a field name; the
    // descriptor must take the domain from the entity, not hard-code one.
    for (const name of ["NumberActions", "SelectActions", "TextActions", "ButtonActions"]) {
      const body = component(name);
      expect(body, name).toContain('const domain = entity.entity_id.split(".")[0]');
      expect(body, name).not.toMatch(/domain: "(number|input_number|select|input_select|text|input_text|button|input_button)"/);
    }
  });

  test("the excluded services are nowhere", () => {
    for (const service of [
      "send_command", "learn_command", "delete_command", // remote
      "set_value\", entity_id: id, service_data: { tone", // siren tones
    ]) {
      expect(actionsSource, service).not.toContain(`"${service}"`);
    }
    // update.install never names a version: there is no picker on a wall.
    expect(component("UpdateActions")).not.toContain("version:");
  });

  test("every new component gates on its own domain's table", () => {
    const pairs: [string, string][] = [
      ["WaterHeaterActions", "WATER_HEATER_FEATURE"],
      ["ValveActions", "VALVE_FEATURE"],
      ["LawnMowerActions", "LAWN_MOWER_FEATURE"],
      ["SirenActions", "SIREN_FEATURE"],
      ["RemoteActions", "REMOTE_FEATURE"],
      ["UpdateActions", "UPDATE_FEATURE"],
      ["CameraActions", "CAMERA_FEATURE"],
    ];
    const tables = [
      ...pairs.map(([, table]) => table),
      "COVER_FEATURE", "LIGHT_FEATURE", "FAN_FEATURE", "CLIMATE_FEATURE",
    ];
    for (const [name, table] of pairs) {
      const body = component(name);
      expect(body, `${name} reads ${table}`).toContain(table);
      for (const other of tables) {
        if (other !== table) expect(body, `${name} must not read ${other}`).not.toContain(other);
      }
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────
   Which domains get which component — and which get none.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("the dispatcher", () => {
  const dispatcher = actionsSource.slice(actionsSource.indexOf("function domainControls("));

  test("every long-tail domain has a case of its own", () => {
    for (const [domains, componentName] of [
      [["button", "input_button"], "ButtonActions"],
      [["number", "input_number"], "NumberActions"],
      [["select", "input_select"], "SelectActions"],
      [["counter"], "CounterActions"],
      [["timer"], "TimerActions"],
      [["date", "time", "datetime", "input_datetime"], "DateTimeActions"],
      [["text", "input_text"], "TextActions"],
      [["update"], "UpdateActions"],
      [["siren"], "SirenActions"],
      [["remote"], "RemoteActions"],
      [["valve"], "ValveActions"],
      [["lawn_mower"], "LawnMowerActions"],
      [["water_heater"], "WaterHeaterActions"],
      [["camera"], "CameraActions"],
    ] as const) {
      for (const domain of domains) {
        const at = dispatcher.indexOf(`case "${domain}":`);
        expect(at, domain).toBeGreaterThan(-1);
        const returned = dispatcher.slice(at).match(/return <(\w+)/)?.[1];
        expect(returned, domain).toBe(componentName);
      }
    }
  });

  test("the read-only domains get no actions — not even the fallback's on/off", () => {
    /*
      `schedule` and `calendar` report on/off, so without their own case the
      fallback would hand them `homeassistant.turn_on`, which Home Assistant
      answers with an error: a schedule follows its timetable. `group` is
      deliberately absent from this list — its on/off *is* the generic pair.
    */
    const readOnly = [
      "sensor", "binary_sensor", "person", "device_tracker", "weather", "sun", "calendar",
      "event", "image", "zone", "schedule", "air_quality", "todo",
    ];
    for (const domain of readOnly) {
      const at = dispatcher.indexOf(`case "${domain}":`);
      expect(at, domain).toBeGreaterThan(-1);
      expect(dispatcher.slice(at).match(/return (\w+|<\w+)/)?.[1], domain).toBe("null");
    }
    expect(dispatcher).not.toContain('case "group":');
  });
});

/* ────────────────────────────────────────────────────────────────────────
   State → the words a household reads (RFC-008 R5), with states and
   attributes as Home Assistant actually sends them.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("the state a household reads", () => {
  test("devices with their own vocabulary", () => {
    expect(longTailStateWord("water_heater", "heat_pump")).toEqual({ key: "waterHeaterOperation.heat_pump" });
    expect(longTailStateWord("water_heater", "eco")).toEqual({ key: "waterHeaterOperation.eco" });
    // The valve's four states are the cover's four — §4.1 says reuse.
    expect(longTailStateWord("valve", "closing")).toEqual({ key: "coverState.closing" });
    expect(longTailStateWord("lawn_mower", "docked")).toEqual({ key: "lawnMowerActivity.docked" });
    expect(longTailStateWord("timer", "active")).toEqual({ key: "timerState.active" });
    expect(longTailStateWord("camera", "streaming")).toEqual({ key: "cameraState.streaming" });
    expect(longTailStateWord("weather", "partlycloudy")).toEqual({ key: "weatherCondition.partlycloudy" });
    // A vendor's extra state is left to the shape reading, not thrown away.
    expect(longTailStateWord("water_heater", "boost_vendor")).toBeNull();
  });

  test("an update says available, up to date, or installing", () => {
    const attrs = { installed_version: "2026.11.3", latest_version: "2026.12.0", in_progress: false };
    expect(longTailStateWord("update", "on", attrs)).toEqual({ key: "entityDetail.updateAvailable" });
    expect(longTailStateWord("update", "off", { ...attrs, latest_version: "2026.11.3" })).toEqual({
      key: "entityDetail.upToDate",
    });
    // Both shapes HA has used for `in_progress`: a bool, and (before 2024.12)
    // the percentage itself.
    expect(longTailStateWord("update", "on", { ...attrs, in_progress: true })).toEqual({
      key: "entityDetail.installing",
    });
    expect(longTailStateWord("update", "on", { ...attrs, in_progress: 42 })).toEqual({
      key: "entityDetail.installing",
    });
  });

  test("on/off becomes the word each domain means by it", () => {
    expect(longTailStateWord("script", "on")).toEqual({ key: "entityDetail.running" });
    expect(longTailStateWord("script", "off")).toEqual({ key: "entityDetail.scriptIdle" });
    expect(longTailStateWord("automation", "off")).toEqual({ key: "entityDetail.automationDisabled" });
    expect(longTailStateWord("schedule", "on")).toEqual({ key: "entityDetail.scheduleOnNow" });
    // "Off" is already the right word for a schedule; the shape reading says it.
    expect(longTailStateWord("schedule", "off")).toBeNull();
    expect(longTailStateWord("calendar", "on")).toEqual({ key: "entityDetail.calendarEventNow" });
    expect(longTailStateWord("calendar", "off")).toEqual({ key: "entityDetail.calendarNothingOn" });
    // A siren and a remote have no words of their own: On/Off is honest.
    expect(longTailStateWord("siren", "on")).toBeNull();
    expect(longTailStateWord("remote", "off")).toBeNull();
  });

  test("presence: home and away are words, a zone name is already one", () => {
    expect(longTailStateWord("person", "home")).toEqual({ key: "presenceState.home" });
    expect(longTailStateWord("device_tracker", "not_home")).toEqual({ key: "presenceState.away" });
    expect(longTailStateWord("person", "Office")).toBeNull();
    expect(longTailStateWord("sun", "above_horizon")).toEqual({ key: "sunState.above_horizon" });
    expect(longTailStateWord("sun", "below_horizon")).toEqual({ key: "sunState.below_horizon" });
  });

  test("a zone's state is a head count, pluralised", () => {
    expect(longTailStateWord("zone", "2", { persons: ["person.anna", "person.ben"] })).toEqual({
      key: "entityDetail.peopleHere",
      count: 2,
    });
    expect(longTailStateWord("zone", "0")).toEqual({ key: "entityDetail.peopleHere", count: 0 });
    expect(personNameFromEntityId("person.anna_maria")).toBe("Anna maria");
  });

  test("a group reads like its members would", () => {
    expect(longTailStateWord("group", "not_home")).toEqual({ key: "presenceState.away" });
    expect(longTailStateWord("group", "closed")).toEqual({ key: "coverState.closed" });
    expect(longTailStateWord("group", "locked")).toEqual({ key: "lockState.locked" });
    expect(longTailStateWord("group", "on")).toBeNull();
  });

  test("a timestamp state is when something last happened", () => {
    const at = "2026-12-03T17:42:10.123456+00:00";
    for (const [domain, key] of [
      ["button", "entityDetail.lastPressed"],
      ["input_button", "entityDetail.lastPressed"],
      ["scene", "entityDetail.lastActivated"],
      ["event", "entityDetail.eventLastAt"],
      ["image", "entityDetail.imageUpdated"],
    ] as const) {
      const word = longTailStateWord(domain, at, {});
      expect(word?.key, domain).toBe(key);
      expect(word?.time?.toISOString(), domain).toBe("2026-12-03T17:42:10.123Z");
    }
    // `unknown` is R1's business, not a timestamp.
    expect(longTailStateWord("button", "unknown")).toBeNull();
  });

  test("R1: a button nobody pressed, an event that never fired, say so in their own words", () => {
    expect(restingUnknownCopyKey("button")).toBe("neverPressed");
    expect(restingUnknownCopyKey("input_button")).toBe("neverPressed");
    expect(restingUnknownCopyKey("event")).toBe("eventNever");
    expect(restingUnknownCopyKey("scene")).toBe("neverActivated");
    expect(restingUnknownCopyKey("number")).toBe("noValueYet");
    // `number` and `text` joined R1 with their controls; the helpers did not.
    expect(isRestingUnknown("number", "unknown")).toBe(true);
    expect(isRestingUnknown("text", "unknown")).toBe(true);
    expect(isRestingUnknown("input_number", "unknown")).toBe(false);
    expect(isRestingUnknown("number", "unavailable")).toBe(false);
  });

  test("a password is never the state anybody reads", () => {
    const secret = { mode: "password", min: 0, max: 100, pattern: null };
    expect(isSecretText("text", secret)).toBe(true);
    expect(isSecretText("input_text", secret)).toBe(true);
    expect(isSecretText("text", { mode: "text" })).toBe(false);
    expect(isSecretText("sensor", secret)).toBe(false);
    expect(longTailStateWord("input_text", "hunter2", secret)).toEqual({ key: "entityDetail.hiddenValue" });
    // Both surfaces ask: the tile prints `state` too.
    const page = codeOnly(readFileSync(join(root, "src/app/home-automation/page.tsx"), "utf8"));
    expect(page).toContain('if (isSecretText(domain, entity?.attributes)) return tDetail("hiddenValue")');
    expect(component("TextActions")).toContain("if (isSecretText(domain, attrs)) return null;");
  });

  test("the sheet asks the long-tail table for any domain it has no case for", () => {
    expect(sheetSource).toContain("longTailStateWord(domain, entity.state, entity.attributes)");
  });
});

/* ────────────────────────────────────────────────────────────────────────
   The pure helpers the controls lean on.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("helpers", () => {
  test("a timer counts down to finishes_at, or holds remaining while paused", () => {
    const now = new Date("2026-12-03T17:00:00Z");
    expect(
      timerSecondsLeft("active", { finishes_at: "2026-12-03T17:04:30+00:00", remaining: "0:05:00" }, now),
    ).toBe(270);
    expect(timerSecondsLeft("paused", { remaining: "0:01:05" }, now)).toBe(65);
    // Never negative: a timer whose end the clock has passed reads 0:00.
    expect(timerSecondsLeft("active", { finishes_at: "2026-12-03T16:59:00+00:00" }, now)).toBe(0);
    expect(timerSecondsLeft("idle", { duration: "0:05:00", remaining: "0:05:00" }, now)).toBeUndefined();
    expect(parseHaDuration("1:02:03")).toBe(3723);
    expect(parseHaDuration("0:00:10.5")).toBe(10);
    expect(parseHaDuration("ten minutes")).toBeUndefined();
  });

  test("number: HA's own slider-or-box rule", () => {
    expect(numberControlKind({ mode: "slider", min: 0, max: 100000, step: 1 })).toBe("slider");
    expect(numberControlKind({ mode: "box", min: 0, max: 10, step: 1 })).toBe("stepper");
    expect(numberControlKind({ mode: "auto", min: 0, max: 100, step: 1 })).toBe("slider");
    // 0–1000 in steps of 1 is 1000 positions: more than a thumb can place.
    expect(numberControlKind({ mode: "auto", min: 0, max: 1000, step: 1 })).toBe("stepper");
    expect(numberControlKind({ mode: "auto", min: 0, max: 1000, step: 5 })).toBe("slider");
  });

  test("input_datetime gets the shape its has_date / has_time asks for", () => {
    expect(inputDatetimeData({ has_date: true, has_time: true }, "2026-12-24", "18:30")).toEqual({
      datetime: "2026-12-24 18:30:00",
    });
    expect(inputDatetimeData({ has_date: true, has_time: false }, "2026-12-24", "18:30")).toEqual({
      date: "2026-12-24",
    });
    expect(inputDatetimeData({ has_date: false, has_time: true }, "", "07:15")).toEqual({ time: "07:15:00" });
    expect(inputDatetimeData({ has_date: true, has_time: true }, "2026-12-24", "")).toBeNull();
    expect(withSeconds("07:15")).toBe("07:15:00");
    expect(withSeconds("07:15:30")).toBe("07:15:30");
  });

  test("text: Save is offered only for a value HA will take", () => {
    const attrs = { min: 2, max: 8, pattern: "[A-Z]+", mode: "text" };
    expect(textValueAllowed("ABC", attrs)).toBe(true);
    expect(textValueAllowed("A", attrs)).toBe(false);
    expect(textValueAllowed("ABCDEFGHI", attrs)).toBe(false);
    expect(textValueAllowed("abc", attrs)).toBe(false);
    // HA matches the whole value; `[A-Z]+` is not satisfied by "ABc".
    expect(textValueAllowed("ABc", attrs)).toBe(false);
    expect(textValueAllowed("anything", { min: 0, max: 255, pattern: null })).toBe(true);
    // A pattern JavaScript cannot compile is HA's to enforce.
    expect(textValueAllowed("x", { pattern: "(?<" })).toBe(true);
  });

  test("history stays honest for the new domains", () => {
    expect(classifyEntityHistory("counter", "3")).toBe("area");
    expect(classifyEntityHistory("number", "21.5")).toBe("area");
    expect(classifyEntityHistory("siren", "off")).toBe("band");
    expect(classifyEntityHistory("schedule", "on")).toBe("band");
    for (const domain of ["update", "timer", "lawn_mower", "water_heater", "zone", "event", "sun"]) {
      expect(classifyEntityHistory(domain, "whatever"), domain).toBe("none");
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────
   §6 — the gas valve, and the long-tail rows that now have controls.
   ──────────────────────────────────────────────────────────────────────── */

test.describe("confirmations for the long tail — RFC-008 §6", () => {
  test("a gas valve asks before it opens; a water valve does not", () => {
    const gas = { device_class: "gas", supported_features: 15 };
    const water = { device_class: "water", supported_features: 15 };
    for (const service of ["open_valve", "set_valve_position"]) {
      const call = { domain: "valve", service, entity_id: "valve.boiler" };
      expect(dangerousAction(call, gas)?.copy, service).toBe(DANGEROUS_ACTIONS["valve.open_valve"].copy);
      expect(dangerousAction(call, water), service).toBeUndefined();
    }
    // Closing a gas valve is how you make it safe: never ask.
    expect(dangerousAction({ domain: "valve", service: "close_valve" }, gas)).toBeUndefined();
    // Without attributes the row is assumed to apply — asking once too often
    // is the safe side of not knowing.
    expect(dangerousAction({ domain: "valve", service: "open_valve" })).toBeDefined();
  });

  test("the sheet's gate hands the entity's attributes to the lookup", () => {
    const gate = codeOnly(
      readFileSync(join(root, "src/components/home-assistant/dangerous-action-gate.tsx"), "utf8"),
    );
    expect(gate).toContain("const attributes = defaults?.entity?.attributes;");
    expect(gate).toContain("dangerousAction(call, attributes)");
  });

  test("every row registered ahead of its control is now stated by one", () => {
    // The rows the first branch registered for controls that did not exist.
    // Each must now appear as a literal descriptor — a row nobody states is a
    // confirmation that cannot fire.
    expect(component("SirenActions")).toContain('run({ domain: "siren", service: "turn_on", entity_id: id })');
    expect(component("UpdateActions")).toContain('domain: "update",\n                service: "install"');
    expect(component("LawnMowerActions")).toContain(
      'run({ domain: "lawn_mower", service: "start_mowing", entity_id: id })',
    );
    expect(component("ValveActions")).toContain('run({ domain: "valve", service: "open_valve", entity_id: id })');
    // `button` / `input_button` share one component, so the domain is the
    // entity's own — and the press sends its descriptor with nothing behind it.
    expect(component("ButtonActions")).toMatch(
      /run\(\{ domain, service: "press", entity_id: entity\.entity_id \}\)\}/,
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────
   Copy — every word the long tail uses, in all four locales (CI checks key
   parity; this checks the keys exist and say something).
   ──────────────────────────────────────────────────────────────────────── */

test.describe("copy in en, de, fr and zh", () => {
  test("every key the state table can return exists and is not the identifier", () => {
    const keys = new Set<string>();
    const sample: [string, string, Record<string, unknown>?][] = [
      ...WATER_HEATER_OPERATIONS.map((s) => ["water_heater", s] as [string, string]),
      ...LAWN_MOWER_ACTIVITIES.map((s) => ["lawn_mower", s] as [string, string]),
      ...TIMER_STATES.map((s) => ["timer", s] as [string, string]),
      ...CAMERA_STATES.map((s) => ["camera", s] as [string, string]),
      ...WEATHER_CONDITIONS.map((s) => ["weather", s] as [string, string]),
      ["valve", "open"], ["valve", "closed"], ["update", "on"], ["update", "off"],
      ["update", "on", { in_progress: true }], ["script", "on"], ["script", "off"],
      ["automation", "on"], ["automation", "off"], ["schedule", "on"], ["calendar", "on"],
      ["calendar", "off"], ["sun", "above_horizon"], ["sun", "below_horizon"], ["person", "home"],
      ["person", "not_home"], ["zone", "3"], ["button", "2026-12-03T17:00:00+00:00"],
      ["scene", "2026-12-03T17:00:00+00:00"], ["event", "2026-12-03T17:00:00+00:00"],
      ["image", "2026-12-03T17:00:00+00:00"], ["text", "x", { mode: "password" }],
    ];
    for (const [domain, state, attrs] of sample) {
      const word = longTailStateWord(domain, state, attrs ?? {});
      expect(word, `${domain}:${state}`).not.toBeNull();
      keys.add(word!.key);
    }
    for (const locale of LOCALES) {
      for (const key of keys) {
        const text = lookup(locale, key);
        expect(typeof text, `${locale}.${key}`).toBe("string");
        expect(text, `${locale}.${key}`).not.toBe("");
        expect(text, `${locale}.${key}`).not.toBe(key.split(".").pop());
      }
    }
  });

  test("every entityDetail key the new controls and sheet ask for exists", () => {
    const used = new Set<string>();
    const body = actionsSource.slice(actionsSource.indexOf("RFC-008 §4.5, second branch"));
    for (const m of body.matchAll(/\bt\("([a-zA-Z.]+)"/g)) used.add(`entityDetail.${m[1]}`);
    for (const m of body.matchAll(/tAttr\("([a-z_0-9]+)"/g)) used.add(`entityDetail.attributes.${m[1]}`);
    for (const m of sheetSource.matchAll(/\bt\("([a-zA-Z.]+)"/g)) used.add(`entityDetail.${m[1]}`);
    for (const key of [
      "entityDetail.openInCalendar", "entityDetail.openInTodos", "entityDetail.openInCameras",
      "entityDetail.neverPressed", "entityDetail.eventNever",
    ]) {
      used.add(key);
    }
    // A scan that silently matched nothing would pass against any catalogue.
    expect(used.size).toBeGreaterThan(20);
    for (const locale of LOCALES) {
      for (const key of used) {
        const text = lookup(locale, key);
        expect(typeof text, `${locale}.${key}`).toBe("string");
        expect(text, `${locale}.${key}`).not.toBe("");
      }
    }
  });

  test("placeholders survive translation", () => {
    for (const [key, placeholder] of [
      ["entityDetail.lastPressed", "{time}"],
      ["entityDetail.lastActivated", "{time}"],
      ["entityDetail.eventLastAt", "{time}"],
      ["entityDetail.imageUpdated", "{time}"],
      ["entityDetail.nextChange", "{time}"],
      ["entityDetail.sunRises", "{time}"],
      ["entityDetail.sunSets", "{time}"],
      ["entityDetail.versionChange", "{latest}"],
      ["entityDetail.peopleHere", "{count, plural,"],
      ["entityDetail.memberCount", "{count, plural,"],
      ["entityDetail.confirm.openGasValve.title", "{name}"],
    ] as const) {
      for (const locale of LOCALES) {
        expect(lookup(locale, key), `${locale}.${key}`).toEqual(expect.stringContaining(placeholder));
      }
    }
  });

  test("every new domain has a label, so the entity browser never shows a raw id", () => {
    for (const domain of [
      "button", "input_button", "number", "input_number", "select", "input_select", "text",
      "input_text", "valve", "siren", "remote", "lawn_mower", "update", "sun", "timer",
      "counter", "date", "time", "datetime", "input_datetime", "todo", "calendar", "event",
      "image", "group", "zone", "schedule", "air_quality",
    ]) {
      for (const locale of LOCALES) {
        expect(typeof lookup(locale, `domainLabels.${domain}`), `${locale}.${domain}`).toBe("string");
      }
    }
  });

  test("no coordinates and no access tokens reach the attribute list", () => {
    const block = sheetSource.slice(
      sheetSource.indexOf("const IMPORTANT_ATTRIBUTES"),
      sheetSource.indexOf("const RELATED_PAGES"),
    );
    for (const domain of ["person", "device_tracker", "zone", "image", "camera"]) {
      const list = block.match(new RegExp(`\\n  ${domain}: \\[([^\\]]*)\\]`))?.[1];
      expect(list, domain).toBeDefined();
      for (const secret of ["latitude", "longitude", "gps_accuracy", "access_token"]) {
        expect(list, `${domain} lists ${secret}`).not.toContain(`"${secret}"`);
      }
    }
  });
});
