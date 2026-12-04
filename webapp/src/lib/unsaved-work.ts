/**
 * Whether reloading the page now would throw away something a person is in
 * the middle of. The update applies itself after five idle minutes
 * (pwa-provider.tsx), and "idle" only means no input for that long: a note
 * half written before the phone was put down, or a dialog left open, was
 * reloaded away with it.
 *
 * Counted as work in progress:
 * - an open dialog, sheet or alert dialog (Radix marks them data-state="open");
 * - text in a textarea or an editable region (a note, a message);
 * - text in the field that has the focus (a task title typed, not yet added).
 *
 * A filled single-line field that is not focused does not count: the search
 * box on a list keeps its text all day, and a wall screen that never
 * reloaded because of it would never update.
 */
const OPEN_DIALOG = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]';
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number", "password"]);

function editable(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") return TEXT_INPUT_TYPES.has(((el as HTMLInputElement).getAttribute("type") ?? "").toLowerCase());
  return false;
}

function hasText(el: Element): boolean {
  if (editable(el)) return !el.readOnly && !el.disabled && el.value.trim().length > 0;
  if ((el as HTMLElement).isContentEditable || el.getAttribute("contenteditable") === "true" || el.getAttribute("contenteditable") === "") {
    return (el.textContent ?? "").trim().length > 0;
  }
  return false;
}

export function hasUnsavedWork(doc: Document): boolean {
  if (doc.querySelector(OPEN_DIALOG)) return true;
  for (const el of Array.from(doc.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]'))) {
    if (hasText(el)) return true;
  }
  const active = doc.activeElement;
  return !!active && active !== doc.body && hasText(active);
}
