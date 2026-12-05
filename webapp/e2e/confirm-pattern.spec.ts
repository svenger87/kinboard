import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * There is one way to ask "are you sure?": ConfirmDialog
 * (src/components/confirm-dialog.tsx), or ConfirmDestructive for the red
 * variant. Before it, about thirty screens each inlined their own copy of
 * Radix's AlertDialog, and they drifted: some confirm buttons red and some
 * not for the same kind of delete, a spinner that replaced the label in one
 * place and sat next to it in another, a cancel button with its own wording.
 *
 * This reads every .ts/.tsx under src and fails on:
 *   - the AlertDialog primitives used outside the shared component,
 *   - the browser's own confirm() (no translation, no styling, and on the
 *     wall panel's kiosk browser it may not show at all),
 *   - a plain Dialog whose footer carries a red button: a confirmation
 *     built by hand on the wrong primitive (no alertdialog role, and
 *     nothing puts focus on Cancel).
 *
 * Undo toasts are a different, legitimate pattern for deletes you can take
 * back (the shopping list, todos, meals) and are not looked at here.
 */

const SRC = join(__dirname, "..", "src");

/**
 * Files that may use the primitives, and why. Keep the reason honest: an
 * entry here is a second pattern on purpose.
 */
const ALLOWED: Record<string, string> = {
  "components/ui/alert-dialog.tsx": "the primitive itself",
  "components/confirm-dialog.tsx": "the shared confirmation",
  // Not a yes/no: "this event / this and following / all events" for a
  // repeating event, two or three actions plus Cancel. A different question.
  "app/calendar/page.tsx": "series scope chooser",
  // The delete asks for the settings PIN and shows the server's answer in
  // the dialog; it is a form that has to stay open on a wrong PIN.
  "components/settings/old-database-notice.tsx": "PIN form",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const ALERT_DIALOG_MODULES = new Set(["@/components/ui/alert-dialog", "@radix-ui/react-alert-dialog"]);

function tagName(n: ts.Node): string | null {
  if (ts.isJsxElement(n)) return n.openingElement.tagName.getText();
  if (ts.isJsxSelfClosingElement(n)) return n.tagName.getText();
  return null;
}

function isDestructiveButton(n: ts.Node): boolean {
  const el = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
  if (!el || !/^(Button|button)$/.test(el.tagName.getText())) return false;
  return el.attributes.properties.some(
    (p) =>
      ts.isJsxAttribute(p) &&
      p.name.getText() === "variant" &&
      !!p.initializer &&
      /destructive/.test(p.initializer.getText()),
  );
}

/** Every hand-built confirmation in one file, as "file:line what". */
export function handBuiltConfirms(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const where = (n: ts.Node) => `${relative(SRC, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  // A file that declares its own `confirm` (a local function) calls that, not the browser's.
  const ownConfirm = /\b(?:const|let|function)\s+confirm\b/.test(source);
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && ALERT_DIALOG_MODULES.has(n.moduleSpecifier.text)) {
      out.push(`${where(n)} imports ${n.moduleSpecifier.text}`);
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "confirm" &&
        /^(window|globalThis|self)$/.test(callee.expression.getText())
      ) {
        out.push(`${where(n)} ${callee.getText()}()`);
      } else if (ts.isIdentifier(callee) && callee.text === "confirm" && !ownConfirm) {
        out.push(`${where(n)} confirm()`);
      }
    }
    if (tagName(n) === "DialogFooter") {
      let found = false;
      const inside = (c: ts.Node) => {
        if (isDestructiveButton(c)) found = true;
        else ts.forEachChild(c, inside);
      };
      ts.forEachChild(n, inside);
      if (found) out.push(`${where(n)} Dialog with a destructive button`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("the scanner sees each kind of hand-built confirmation", () => {
  const check = (src: string) => handBuiltConfirms(join(SRC, "x.tsx"), src);
  expect(check(`import { AlertDialog, AlertDialogAction } from "@/components/ui/alert-dialog";`)).toHaveLength(1);
  expect(check(`import * as A from "@radix-ui/react-alert-dialog";`)).toHaveLength(1);
  expect(check(`const go = () => { if (window.confirm("Delete?")) remove(); };`)).toHaveLength(1);
  expect(check(`const go = () => { if (confirm("Delete?")) remove(); };`)).toHaveLength(1);
  expect(
    check(`const a = (<DialogFooter><Button variant="outline">{t("cancel")}</Button><Button variant="destructive" onClick={go}>{t("delete")}</Button></DialogFooter>);`),
  ).toHaveLength(1);
  // and leaves the shared component, a local confirm() and a plain form dialog alone
  expect(check(`import { ConfirmDialog } from "@/components/confirm-dialog";`)).toEqual([]);
  expect(check(`const confirm = async () => save(); const b = () => void confirm();`)).toEqual([]);
  expect(check(`const a = (<DialogFooter><Button type="submit">{t("save")}</Button></DialogFooter>);`)).toEqual([]);
  expect(check(`const ok = dialog.confirm(); const v = { confirm: 1 };`)).toEqual([]);
});

test("every confirmation goes through the shared ConfirmDialog", () => {
  const files = sourceFiles(SRC);
  // If this ever finds nothing, the walk is broken, not the codebase.
  expect(files.length).toBeGreaterThan(800);
  const found = files
    .filter((f) => !(relative(SRC, f).split("\\").join("/") in ALLOWED))
    .flatMap((f) => handBuiltConfirms(f, readFileSync(f, "utf8")));
  expect(found).toEqual([]);
});

test("every allow-listed file still needs its exception", () => {
  // An entry that no longer finds anything has outlived its reason; drop it
  // so it can't quietly cover a new hand-built dialog in the same file.
  for (const rel of Object.keys(ALLOWED)) {
    if (rel === "components/confirm-dialog.tsx" || rel === "components/ui/alert-dialog.tsx") continue;
    const file = join(SRC, rel);
    expect(handBuiltConfirms(file, readFileSync(file, "utf8")), rel).not.toEqual([]);
  }
});

test("the shared confirmation keeps what makes it the right one", () => {
  const src = readFileSync(join(SRC, "components/confirm-dialog.tsx"), "utf8");
  // Radix's alertdialog: focus trapped, Cancel focused on open, Escape closes.
  expect(src).toContain('from "@/components/ui/alert-dialog"');
  expect(src).toMatch(/<AlertDialogCancel[^>]*>\{cancelLabel \?\? t\("cancel"\)\}<\/AlertDialogCancel>/);
  // The confirm button says what it does; there is no "OK" default.
  expect(src).toContain('{confirmLabel ?? t("delete")}');
  expect(src).not.toMatch(/t\("ok"\)/);
  expect(src).toContain("bg-destructive");
});
