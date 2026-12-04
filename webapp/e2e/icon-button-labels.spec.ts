import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * A button whose only content is an icon has no accessible name — a screen
 * reader announces "button" and nothing else. On a kiosk a family shares,
 * that's the difference between "remove NVDA from the watchlist" and an
 * unlabelled control next to a row of them.
 *
 * This reads every .tsx under src/app, src/components and src/plugins with
 * the TypeScript parser and asks of each <button>/<Button> whether anything
 * in it could be read out. The guard before it was a regular expression
 * whose attribute pattern ended at the `>` of the first `=>`, so any button
 * with an inline arrow onClick was never looked at; it also skipped
 * src/plugins and a body that switched between two icons. Twenty-one
 * buttons had slipped through that way.
 */

const SRC = join(__dirname, "..", "src");
const NAMING_ATTRS = new Set(["aria-label", "aria-labelledby", "title"]);
const BUTTON_TAGS = new Set(["button", "Button", "motion.button"]);

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsxFiles(full));
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

type Opening = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function attr(el: Opening, name: string): ts.JsxAttribute | undefined {
  return el.attributes.properties.find(
    (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name,
  );
}

/**
 * A name the button gets from itself: a naming attribute, or one it cannot
 * be judged without (spread props, asChild). A button hidden from assistive
 * technology (aria-hidden: the festival visitor's tap target, a decorative
 * surprise kept out of the tab order on purpose) needs none.
 */
function namedByAttributes(el: Opening): boolean {
  return el.attributes.properties.some(
    (p) =>
      ts.isJsxSpreadAttribute(p) ||
      NAMING_ATTRS.has(p.name.getText()) ||
      p.name.getText() === "asChild" ||
      p.name.getText() === "aria-hidden",
  );
}

/**
 * Whether this piece of JSX can put text in front of a screen reader. Text,
 * any expression that is not JSX (a t() call, a count, a variable), an
 * element carrying a name of its own (alt, aria-label, sr-only text). A
 * capitalised self-closing element is an icon. Conditional expressions are
 * text if either branch is.
 */
function speaks(node: ts.Node): boolean {
  if (ts.isJsxText(node)) return node.getText().trim() !== "";
  if (ts.isJsxExpression(node)) return node.expression ? speaks(node.expression) : false;
  if (ts.isParenthesizedExpression(node)) return speaks(node.expression);
  if (ts.isConditionalExpression(node)) return speaks(node.whenTrue) || speaks(node.whenFalse);
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return speaks(node.right);
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return speaks(node.left) || speaks(node.right);
    return true;
  }
  if (ts.isJsxFragment(node)) return node.children.some(speaks);
  // An icon, or an empty element: nothing to read unless it names itself.
  if (ts.isJsxSelfClosingElement(node)) return namedHere(node);
  if (ts.isJsxElement(node)) {
    if (namedHere(node.openingElement)) return true;
    return node.children.some(speaks);
  }
  // null, false, undefined say nothing; anything else (a call, a variable) is assumed to.
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(node) && node.text === "undefined") return false;
  return true;
}

/** An element inside a button that names itself: alt text, an aria-label, or sr-only. */
function namedHere(el: Opening): boolean {
  if (attr(el, "aria-label") || attr(el, "aria-labelledby")) return true;
  const alt = attr(el, "alt");
  if (alt && !(alt.initializer && ts.isStringLiteral(alt.initializer) && alt.initializer.text === "")) return true;
  const cls = attr(el, "className");
  return !!cls?.initializer && /\bsr-only\b/.test(cls.initializer.getText());
}

function unlabelledButtons(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const where = (n: ts.Node) => `${relative(SRC, file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n) && BUTTON_TAGS.has(n.openingElement.tagName.getText())) {
      if (!namedByAttributes(n.openingElement) && !n.children.some(speaks)) {
        out.push(`${where(n)} <${n.openingElement.tagName.getText()}>`);
      }
    } else if (ts.isJsxSelfClosingElement(n) && BUTTON_TAGS.has(n.tagName.getText())) {
      if (!namedByAttributes(n)) out.push(`${where(n)} <${n.tagName.getText()} />`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("the scanner sees the buttons the old pattern missed", () => {
  const check = (src: string) => unlabelledButtons(join(SRC, "x.tsx"), `const a = (${src});`);
  // an arrow-function onClick, which ended the old pattern's attribute match
  expect(check(`<Button onClick={() => go()}><X /></Button>`)).toHaveLength(1);
  // a body that is one of two icons
  expect(check(`<button onClick={() => m()}>{muted ? <VolumeX /> : <Volume2 />}</button>`)).toHaveLength(1);
  expect(check(`<button onClick={() => m()} />`)).toHaveLength(1);
  // and leaves the named ones alone
  expect(check(`<Button onClick={() => go()} aria-label={t("x")}><X /></Button>`)).toEqual([]);
  expect(check(`<Button>{busy ? <Loader2 /> : t("save")}</Button>`)).toEqual([]);
  expect(check(`<Button><Plus />{t("add")}</Button>`)).toEqual([]);
  expect(check(`<button><img src={u} alt={name} /></button>`)).toEqual([]);
  expect(check(`<button><Heart /><span className="sr-only">{t("fav")}</span></button>`)).toEqual([]);
  expect(check(`<Button asChild><Link href="/">{t("home")}</Link></Button>`)).toEqual([]);
});

test("no icon-only button ships without an accessible name", () => {
  const files = ["app", "components", "plugins"].flatMap((d) => tsxFiles(join(SRC, d)));
  // If this ever finds nothing, the walk is broken, not the codebase.
  expect(files.length).toBeGreaterThan(400);
  const unlabelled = files.flatMap((f) => unlabelledButtons(f, readFileSync(f, "utf8")));
  expect(unlabelled).toEqual([]);
});

test("the two that had slipped through first are labelled, and translated", () => {
  const messages = (locale: string) =>
    JSON.parse(readFileSync(join(__dirname, "..", "messages", `${locale}.json`), "utf8"));

  for (const locale of ["en", "de", "fr"]) {
    expect(messages(locale).settings.stonks.deleteAria, locale).toBeTruthy();
    expect(messages(locale).components.locationAutocomplete.clearAria, locale).toBeTruthy();
  }

  // The watchlist label names the ticker, so a row of delete buttons is
  // distinguishable rather than three identical "Remove" controls.
  expect(messages("en").settings.stonks.deleteAria).toContain("{symbol}");
});
