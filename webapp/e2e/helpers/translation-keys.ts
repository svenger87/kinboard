/**
 * Every translation key the code asks for by a literal, resolved against a
 * catalogue: the scanner behind e2e/translation-keys-resolve.spec.ts.
 *
 * next-intl shows a key it cannot find as the key itself, so a typo or a
 * string added to the code but never to the catalogues ships as
 * "settings.vehicles.saving" on a button, and i18n:check (which compares the
 * catalogues with each other) cannot see it.
 *
 * Read off the source, file by file: each `const t = useTranslations("ns")`
 * or `await getTranslations("ns" | { namespace: "ns" })` binds a name to a
 * namespace, and each `t("key")`, `t.rich("key")`, `t.markup("key")` or
 * `t.raw("key")` after it is `ns.key`. A template key with `${…}` in it is
 * dynamic: the part before the first `${` has to start at least one key.
 * `t.has(…)` asks, so it is not a use. A translator taken as a parameter, or
 * a namespace that is not a literal, is skipped rather than guessed at.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export interface KeyUse {
  file: string;
  line: number;
  /** The full key (namespace and key); for a dynamic one, the template as written. */
  key: string;
  /** For a dynamic key, the literal part before the first `${`. */
  prefix?: string;
}

export type Catalogue = Record<string, unknown>;

/** Leaf keys of a catalogue, dotted, and every prefix of them (a namespace or a nested object). */
export function catalogueKeys(catalogue: Catalogue): { leaves: Set<string>; prefixes: Set<string> } {
  const leaves = new Set<string>();
  const prefixes = new Set<string>();
  const walk = (node: Record<string, unknown>, path: string) => {
    for (const [k, v] of Object.entries(node)) {
      const full = path ? `${path}.${k}` : k;
      if (v && typeof v === "object") {
        prefixes.add(full);
        walk(v as Record<string, unknown>, full);
      } else {
        leaves.add(full);
      }
    }
  };
  walk(catalogue, "");
  return { leaves, prefixes };
}

/**
 * Comments that start a line are dropped, so a key quoted in one
 * ("labels via t(\"x.types.{id}\")") is not taken for a use. Only whole
 * comment lines: a `//` or `/*` inside a string ("https://…", "image/*")
 * must not eat the code after it.
 */
function withoutCommentLines(source: string): string {
  return source
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^[ \t]*\/\/.*$/gm, (m) => m.replace(/./g, " "));
}

const BINDING =
  /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?(?:useTranslations|getTranslations)\(\s*(\{[^}]*\}|["'`][^"'`]*["'`])?\s*\)/g;

export function keyUses(source: string, file = "<source>"): KeyUse[] {
  const text = withoutCommentLines(source);
  const bindings: { name: string; ns: string | null; pos: number }[] = [];
  for (const m of text.matchAll(BINDING)) {
    const arg = m[2];
    let ns: string | null = "";
    if (arg?.startsWith("{")) {
      const lit = /namespace\s*:\s*["'`]([^"'`$]*)["'`]/.exec(arg);
      ns = lit ? lit[1] : /namespace\s*:/.test(arg) ? null : "";
    } else if (arg) {
      ns = arg.includes("${") ? null : arg.slice(1, -1);
    }
    bindings.push({ name: m[1], ns, pos: m.index ?? 0 });
  }

  const uses: KeyUse[] = [];
  for (const name of new Set(bindings.map((b) => b.name))) {
    const call = new RegExp(`(?<![\\w.])${name}(?:\\.(rich|markup|raw))?\\(\\s*(["'\`])((?:(?!\\2)[^\\\\]|\\\\.)*)\\2\\s*(?:as\\s+\\w+\\s*)?[,)]`, "g");
    for (const c of text.matchAll(call)) {
      const at = c.index ?? 0;
      const own = bindings.filter((b) => b.name === name);
      const before = own.filter((b) => b.pos < at);
      const binding = before.length ? before[before.length - 1] : own[0];
      if (binding.ns === null) continue;
      const literal = c[3];
      const full = binding.ns ? `${binding.ns}.${literal}` : literal;
      const line = text.slice(0, at).split("\n").length;
      if (c[2] === "`" && literal.includes("${")) {
        const head = literal.slice(0, literal.indexOf("${"));
        uses.push({ file, line, key: full, prefix: binding.ns ? `${binding.ns}.${head}` : head });
      } else {
        uses.push({ file, line, key: full });
      }
    }
  }
  return uses;
}

/** The uses that name nothing in the catalogue. */
export function unresolved(uses: KeyUse[], catalogue: Catalogue): KeyUse[] {
  const { leaves, prefixes } = catalogueKeys(catalogue);
  const all = [...leaves, ...prefixes];
  return uses.filter((u) => {
    if (u.prefix !== undefined) {
      // `changes.${id}` against a `changes` object that is still empty is
      // fine: the object is there for the ids to land in.
      const p = u.prefix;
      if (p.endsWith(".") && prefixes.has(p.slice(0, -1))) return false;
      return !all.some((k) => k.startsWith(p));
    }
    // A nested object is a valid answer for t.raw and for a sub-translator's base.
    return !leaves.has(u.key) && !prefixes.has(u.key);
  });
}

/** Every use under `dir` (.ts and .tsx), with paths relative to `root`. */
export function keyUsesUnder(dir: string, root: string): KeyUse[] {
  const out: KeyUse[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(...keyUses(readFileSync(p, "utf8"), relative(root, p)));
      }
    }
  };
  walk(dir);
  return out;
}
