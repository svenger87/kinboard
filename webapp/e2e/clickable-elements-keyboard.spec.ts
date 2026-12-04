import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { pressable } from "../src/lib/pressable";

/**
 * A card or a row that does something when clicked must also do it for a
 * keyboard, and say what it is to a screen reader. A <div onClick> does
 * neither: Tab skips it, Enter does nothing, and a screen reader reads its
 * text with no hint that it can be pressed. Eighteen of them did that — the
 * Home Assistant cards, the task row that opens the editor, a meal in the
 * week, a recipe search result, the new-recipe choices, a timetable subject.
 *
 * Every non-interactive element with an onClick either spreads
 * `pressable(…)` (src/lib/pressable.ts) or has its own role and key
 * handling, or is on the commented list below.
 */

const SRC = join(__dirname, "..", "src");

/** Elements a browser already makes focusable and pressable. */
const INTERACTIVE = new Set([
  "a", "button", "input", "select", "textarea", "summary", "label", "option",
  "Button", "Link", "Input", "Textarea", "Switch", "Checkbox", "SelectTrigger",
  "DropdownMenuItem", "DropdownMenuCheckboxItem", "DropdownMenuRadioItem", "CommandItem",
  "motion.button", "motion.a",
]);

/**
 * Files whose clicks are not a control, each with why. By file, not by
 * line, so an edit elsewhere in the file does not move the entry.
 */
const ALLOWED: Record<string, string> = {
  // The layout editor's boxes are a drag surface: a click selects the box
  // the pointer pressed, and the keyboard selects through the inspector's
  // list. (Being reworked separately; not this guard's to change.)
  "components/layouts/editor/canvas.tsx": "drag surface",
};

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsxFiles(full));
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** An onClick that only stops the event (a panel inside a backdrop) is not a control. */
function onlyStopsEvents(init: ts.JsxAttributeValue | undefined): boolean {
  if (!init || !ts.isJsxExpression(init) || !init.expression) return false;
  const text = init.expression.getText().replace(/\s+/g, "");
  return /^\(?\w*\)?=>\{?(\w+\.(stopPropagation|preventDefault)\(\);?)+\}?$/.test(text);
}

function clickableWithoutKeyboard(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText();
      const props = n.attributes.properties;
      const names = new Set(props.filter(ts.isJsxAttribute).map((p) => p.name.getText()));
      const onClick = props.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "onClick");
      const spreadsPressable = props.some(
        (p) => ts.isJsxSpreadAttribute(p) && /^pressable\(/.test(p.expression.getText()),
      );
      const keyboard = names.has("role") && (names.has("onKeyDown") || names.has("onKeyUp"));
      // A dialog's backdrop (tap outside to close; Escape closes it for a
      // keyboard) and a group that only keeps a slider's clicks from
      // reaching the card around it are containers, not controls.
      const role = props.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "role");
      const containerRole = !!role?.initializer && /^"(dialog|group|presentation|none)"$/.test(role.initializer.getText());
      // A capitalised component other than the layout primitives may be a
      // control of its own (it gets the onClick as a prop); only the plain
      // containers are judged.
      const container = /^[a-z]/.test(tag) || /^(Card|CardContent|CardHeader|motion\.\w+)$/.test(tag);
      if (onClick && container && !INTERACTIVE.has(tag) && !spreadsPressable && !keyboard && !containerRole && !onlyStopsEvents(onClick.initializer)) {
        out.push(`${relative(SRC, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} <${tag} onClick>`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("the scanner catches a clickable div and accepts the ways to fix one", () => {
  const check = (src: string) => clickableWithoutKeyboard(join(SRC, "x.tsx"), `const a = (${src});`);
  expect(check(`<div onClick={() => open()}>x</div>`)).toHaveLength(1);
  expect(check(`<Card className="p-4" onClick={onSelect}>x</Card>`)).toHaveLength(1);
  expect(check(`<div role="button" onClick={open}>x</div>`)).toHaveLength(1);
  expect(check(`<div {...pressable(() => open())}>x</div>`)).toEqual([]);
  expect(check(`<div role="button" tabIndex={0} onClick={open} onKeyDown={k}>x</div>`)).toEqual([]);
  expect(check(`<button onClick={open}>x</button>`)).toEqual([]);
  expect(check(`<div onClick={(e) => e.stopPropagation()}>x</div>`)).toEqual([]);
  expect(check(`<div role="dialog" onClick={close}>x</div>`)).toEqual([]);
});

test("pressable answers Enter and Space on itself, and leaves keys on a control inside it alone", () => {
  let pressed = 0;
  const props = pressable(() => { pressed++; });
  expect(props.role).toBe("button");
  expect(props.tabIndex).toBe(0);
  const el = {};
  const key = (k: string, target: object = el) => {
    let prevented = false;
    props.onKeyDown({ key: k, target, currentTarget: el, preventDefault: () => { prevented = true; } } as never);
    return prevented;
  };
  expect(key("Enter")).toBe(true);
  expect(key(" ")).toBe(true);
  expect(key("a")).toBe(false);
  expect(key("Enter", {})).toBe(false); // from a switch inside the card
  expect(pressed).toBe(2);
});

test("every clickable element in src works from a keyboard", () => {
  const files = ["app", "components", "plugins"].flatMap((d) => tsxFiles(join(SRC, d)));
  expect(files.length).toBeGreaterThan(400);
  const found = files
    .filter((f) => !(relative(SRC, f) in ALLOWED))
    .flatMap((f) => clickableWithoutKeyboard(f, readFileSync(f, "utf8")));
  expect(found).toEqual([]);
});
