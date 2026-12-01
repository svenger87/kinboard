import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventTypeFor, parseEventNames, storedEventType } from "../src/lib/event-names";

/**
 * The Integration API's event types are `tiedenwerk_*` now, and a consumer
 * from before the rename (Home Assistant integration 1.x, openHAB rules,
 * scripts) keeps getting the `kinboard_*` names it matches until 2.0, unless
 * it asks for the new ones (lib/event-names.ts). The database keeps the old
 * names, so a rolled-back older webapp serves what its consumers know.
 */

test("a consumer that asks for nothing gets the old names; one that asks for tiedenwerk gets the new ones", () => {
  expect(parseEventNames(null)).toEqual({ ok: true, value: "kinboard" });
  expect(parseEventNames("")).toEqual({ ok: true, value: "kinboard" });
  expect(parseEventNames("kinboard")).toEqual({ ok: true, value: "kinboard" });
  expect(parseEventNames("tiedenwerk")).toEqual({ ok: true, value: "tiedenwerk" });
  expect(parseEventNames("Tiedenwerk")).toEqual({ ok: false });
  expect(parseEventNames("both")).toEqual({ ok: false });

  // Stored rows carry the old name (the triggers of 053/082 write them).
  expect(eventTypeFor("kinboard_task_completed", "kinboard")).toBe("kinboard_task_completed");
  expect(eventTypeFor("kinboard_task_completed", "tiedenwerk")).toBe("tiedenwerk_task_completed");
  // A row written under the new name (none yet) reads the same both ways.
  expect(eventTypeFor("tiedenwerk_device_joined", "kinboard")).toBe("kinboard_device_joined");
  expect(eventTypeFor("tiedenwerk_device_joined", "tiedenwerk")).toBe("tiedenwerk_device_joined");
  // Anything else passes through untouched.
  expect(eventTypeFor("something_else", "tiedenwerk")).toBe("something_else");
});

test("the app stores its own event under the name the triggers use, so a rollback and the dedupe both still find it", () => {
  expect(storedEventType("tiedenwerk_context_changed")).toBe("kinboard_context_changed");
  const runner = readFileSync(join(__dirname, "..", "src", "lib", "attention", "runner.ts"), "utf8");
  expect(runner).toContain('storedEventType("tiedenwerk_context_changed")');
  expect(runner).not.toMatch(/"(kinboard|tiedenwerk)_context_changed",?\s*$/m);
});

test("the feed maps every event it sends, and refuses a names value it doesn't know", () => {
  const route = readFileSync(join(__dirname, "..", "src", "app", "api", "integration", "v1", "events", "route.ts"), "utf8");
  expect(route).toContain('parseEventNames(url.searchParams.get("names"))');
  expect(route).toContain("event_type: eventTypeFor(e.event_type, names.value)");
  expect(route).toContain("status: 400");
});
