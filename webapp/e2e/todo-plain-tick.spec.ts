import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOnly } from "./source-helpers";

/**
 * The task list's side of migrations/117_todo_plain_tick.sql: a plain
 * repeating task that is not due can still be ticked -- it counts as done --
 * and its tooltip says the points come once per repeat.
 * todo-plain-tick-db.spec.ts covers the database.
 */
const page = codeOnly(readFileSync(join(process.cwd(), "src/app/todos/page.tsx"), "utf8"));

test("a tap on a plain repeating task that is not due still ticks it", () => {
  const handler = /const handleToggleTask = \(task: Todo\) => \{[\s\S]*?\n {2}\};/.exec(page)?.[0] ?? "";
  expect(handler.length).toBeGreaterThan(100);
  expect(handler).not.toContain("isRecurringTaskDue");
  expect(page).not.toContain("aria-disabled={notDue");
});

test("its tooltip says it is not due and how its points come", () => {
  expect(page).toContain("const notDue = Boolean(isRecurring) && !isScheduled(task) && !isDue;");
  expect(page).toContain('notDue ? t("toggleTooltipNotDue")');
  for (const locale of ["en", "de", "fr", "zh"]) {
    const messages = JSON.parse(readFileSync(join(process.cwd(), `messages/${locale}.json`), "utf8"));
    expect(messages.todos.toggleTooltipNotDue, locale).toBeTruthy();
  }
});
