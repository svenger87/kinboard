import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeOnly } from "./source-helpers";

/**
 * The task list's side of migrations/117_todo_plain_tick.sql: a plain
 * repeating task that is not due has nothing to tick -- the database would
 * turn the tick back and pay nothing -- so the tap does nothing and the
 * tooltip says why. todo-plain-tick-db.spec.ts covers the database.
 */
const page = codeOnly(readFileSync(join(process.cwd(), "src/app/todos/page.tsx"), "utf8"));

test("a tap on a plain repeating task that is not due does nothing", () => {
  const handler = /const handleToggleTask = \(task: Todo\) => \{[\s\S]*?\n {2}\};/.exec(page)?.[0] ?? "";
  expect(handler).toContain("if (recurring && !isScheduled(task) && !isRecurringTaskDue(task, new Date(), timeZone)) return;");
  // Before anything else: no "who did it?" question for a tick that cannot take.
  expect(handler.indexOf("return;")).toBeLessThan(handler.indexOf("asksWhoDidIt"));
});

test("its tick says it is not due, and stays focusable so the tooltip shows", () => {
  expect(page).toContain("const notDue = Boolean(isRecurring) && !isScheduled(task) && !isDue;");
  expect(page).toContain("aria-disabled={notDue || undefined}");
  expect(page).toContain('notDue ? t("toggleTooltipNotDue")');
  expect(page).not.toContain("disabled={updateTodo.isPending || notDue}");
  for (const locale of ["en", "de", "fr", "zh"]) {
    const messages = JSON.parse(readFileSync(join(process.cwd(), `messages/${locale}.json`), "utf8"));
    expect(messages.todos.toggleTooltipNotDue, locale).toBeTruthy();
  }
});
