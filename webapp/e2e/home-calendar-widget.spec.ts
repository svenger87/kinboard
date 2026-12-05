import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { HOME_WIDGETS } from "../src/lib/layouts/widgets";
import { homeMin } from "../src/lib/layouts/home-size";
import { homeDataNeeds } from "../src/lib/home-data";

/**
 * The Calendar widget of a designed Home (#612): the Calendar page's week in
 * a box. Source guards that it is the page's WeekView and not a copy, drawn
 * to fit (no scrolling, the hours shared out), from Home's shared events,
 * and that it opens what it shows in the calendar. How it looks is checked
 * on real screens before a merge (1080x1920 and a landscape panel).
 */

const read = (p: string) => readFileSync(p, "utf8");
/** Source without comments, so a guard cannot be satisfied by prose. */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const WIDGET = "src/components/layouts/home-widgets/calendar.tsx";
const WEEK = "src/components/calendar/week-view.tsx";

test("it is a fixed Home widget with a component, and Settings -> Widgets does not list it", () => {
  expect(HOME_WIDGETS.calendar.kind).toBe("fixed");
  const index = code("src/components/layouts/home-widgets/index.ts");
  expect(index).toContain('import { CalendarHomeWidget } from "./calendar";');
  expect(index).toMatch(/^\s+calendar: CalendarHomeWidget,$/m);
  expect(read("src/types/widgets.ts")).not.toMatch(/\bcalendar:/);
});

test("its seven days fit half a portrait wall screen at M, and need more than a quarter of a landscape one", () => {
  expect(homeMin("calendar", "M", 1080, 1847).w).toBeLessThanOrEqual(24);
  expect(homeMin("calendar", "M", 1920, 1007).w).toBeGreaterThan(12);
});

test("it reads Home's shared events, people and tasks, and asks for no events of its own", () => {
  expect(homeDataNeeds(["calendar"])).toEqual({ events: true, todos: true, people: true, birthdays: false });
  const src = code(WIDGET);
  expect(src).toContain("useHomeDataContext()");
  expect(src).not.toMatch(/\buseEvents\(/);
});

test("it draws the page's WeekView, fitted, from today, and maps rows as the page does", () => {
  const src = code(WIDGET);
  expect(src).toMatch(/import \{ WeekView \} from "@\/components\/calendar"/);
  expect(src).toMatch(/<WeekView\s+fit\s+firstDay=\{first\}/);
  expect(src).toContain("toCalendarEvent(row, home.people, ");
  expect(code("src/app/calendar/page.tsx")).toContain("rowToCalendarEvent(event, people, familyZone)");
});

test("it opens events, days and tasks where they live, and is inert in the designer", () => {
  const src = code(WIDGET);
  expect(src).toContain("`/calendar?event=${encodeURIComponent(event.id)}`");
  expect(src).toContain('`/calendar?date=${format(day, "yyyy-MM-dd")}`');
  expect(src).toContain('isTaskEventId(event.id) ? "/todos"');
  expect(src).toContain("editing={editing}");
});

test("fitted, the week neither scrolls nor uses the page's sizes; the page keeps both", () => {
  const src = code(WEEK);
  // The page's grid scrolls at 60px an hour; a box shares out the height it has.
  expect(src).toContain('<ScrollArea className="h-[calc(100vh-400px)]">{grid}</ScrollArea>');
  expect(src).toMatch(/return fit \? \(\s*<div ref=\{gridRef\}/);
  expect(src).toContain("const PAGE_HOUR_HEIGHT = 60;");
  // In a box the text takes the box's roles, the day heads are 48px targets.
  const fitLook = src.slice(src.indexOf("const FIT_LOOK"), src.indexOf("};", src.indexOf("const FIT_LOOK")));
  expect(fitLook).not.toMatch(/\btext-(?:3xs|2xs|xs|sm|base|lg)\b/);
  expect(fitLook).toContain("min-h-[48px]");
});
