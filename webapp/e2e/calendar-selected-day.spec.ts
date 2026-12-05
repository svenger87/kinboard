import { test, expect } from "@playwright/test";
import { format } from "date-fns";
import { enUS } from "date-fns/locale";
import { navigateCalendarDate } from "../src/lib/calendar-navigation";
import { establishSession } from "./session";

// Pure behavior guard runs without a stack; browser assertions run with one.
test("navigation moves the selected day with the displayed period", () => {
  const oct31 = new Date(2026, 9, 31);
  const november = navigateCalendarDate(oct31, "month", 1);
  expect(format(november, "yyyy-MM-dd")).toBe("2026-11-30");
  expect(format(navigateCalendarDate(november, "month", -1), "yyyy-MM-dd")).toBe("2026-10-30");
  expect(format(navigateCalendarDate(oct31, "week", 1), "yyyy-MM-dd")).toBe("2026-11-07");
});

const FAMILY_CODE = process.env.FAMILY_CODE ?? "";

test.describe("calendar selected day", () => {
  test.skip(!FAMILY_CODE, "needs a running stack");

  test("navigation, selection, view switch, and Today keep the panel in the displayed period", async ({ page, baseURL }, testInfo) => {
    await establishSession(page, FAMILY_CODE, `calendar-selected-day-${testInfo.project.name}`);
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
    await page.goto("/calendar?date=2026-10-15");

    const panel = page.locator(".xl\\:col-span-1 h2");
    // The heading is written the way the family's region writes a date
    // (#688): "Thursday, October 15" in the US, "Thursday 15 October" in
    // Britain. What this test is about is which day it names, not the order.
    const spelled = (date: Date) => {
      const weekday = format(date, "EEEE", { locale: enUS });
      const monthName = format(date, "MMMM", { locale: enUS });
      const day = date.getDate();
      return `${weekday},? (?:${day} ${monthName}|${monthName} ${day})`;
    };
    const label = (year: number, month: number, day: number) => new RegExp(`^${spelled(new Date(year, month - 1, day))}$`);
    const next = page.getByRole("button", { name: "Next", exact: true });
    const previous = page.getByRole("button", { name: "Previous", exact: true });
    await expect(panel).toHaveText(label(2026, 10, 15));
    await next.click();
    await expect(panel).toHaveText(label(2026, 11, 15));
    await expect(page.getByRole("button", { name: new RegExp("^" + format(new Date(2026, 10, 15), "PPPP", { locale: enUS })) })).toHaveAttribute("aria-pressed", "true");
    await previous.click();
    await expect(panel).toHaveText(label(2026, 10, 15));

    // A directly chosen day should anchor the week when the view changes.
    await page.getByRole("button", { name: format(new Date(2026, 9, 20), "PPPP", { locale: enUS }) }).click();
    await expect(panel).toHaveText(label(2026, 10, 20));
    await page.getByRole("radio", { name: "Week", exact: true }).click();
    await expect(panel).toHaveText(label(2026, 10, 20));
    await expect(page.getByRole("button", { name: new RegExp("^" + format(new Date(2026, 9, 20), "PPPP", { locale: enUS })) })).toHaveAttribute("aria-pressed", "true");
    await next.click();
    await expect(panel).toHaveText(label(2026, 10, 27));
    await page.getByRole("radio", { name: "Month", exact: true }).click();
    await expect(panel).toHaveText(label(2026, 10, 27));
    await page.getByRole("button", { name: "Today", exact: true }).click();
    // Today is the family's day, in its own time zone, which near midnight
    // is not the runner's (CI's runner is on UTC): the day before, the day
    // itself or the day after, any of which is far from October 27.
    const now = new Date();
    const around = [-1, 0, 1].map((d) => spelled(new Date(now.getFullYear(), now.getMonth(), now.getDate() + d)));
    await expect(panel).toHaveText(new RegExp(`^(?:${around.join("|")})$`));
  });
});
