import type { KeyboardEvent, SyntheticEvent } from "react";

/**
 * Props that make a clickable card or row behave like a button for a
 * keyboard and a screen reader, where the element cannot be a <button>
 * itself (it holds other controls, a heading, or a block layout a button
 * would not take): announced as a button, reachable with Tab, and pressed
 * with Enter or Space as well as a click.
 *
 *   <div {...pressable(() => setDetailOpen(true))} className="…">
 *
 * A key press that starts on a control inside the element (a switch, a
 * menu button) belongs to that control and does not press the element too.
 * Override `role` after the spread for a row that toggles a choice
 * (`role="checkbox" aria-checked={…}`). Guarded by
 * e2e/clickable-elements-keyboard.spec.ts.
 */
export function pressable(onPress: (event: SyntheticEvent<HTMLElement>) => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: onPress,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      // Space would scroll the page; Enter would submit a surrounding form.
      event.preventDefault();
      onPress(event);
    },
  };
}
