/**
 * Reading a route file as code rather than as text, for the source scans in
 * e2e/api-route-auth.spec.ts.
 *
 * A plain `source.includes("requireSession")` is satisfied by a comment that
 * talks about requireSession, and a route with one guarded handler passes for
 * all of them. This splits a file into its exported handlers and looks only
 * at code: comments are blanked out, and string contents are blanked out for
 * the identifier searches. Blanking keeps every offset, so a position found
 * in one view can be read in another.
 *
 * It is a tokenizer, not a parser: enough for the shapes route files take
 * (functions, arrow functions, `export { x as GET }`), and conservative
 * where it cannot tell.
 */

export interface Views {
  /** Comments replaced by spaces; strings intact. */
  noComments: string;
  /** Comments and the contents of strings, templates and regexes replaced by spaces. */
  code: string;
}

const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_AFTER_WORD = /(?:^|[^\w$])(?:return|typeof|case|in|of|void|delete|throw|yield|await)$/;

export function views(source: string): Views {
  const noComments = source.split("");
  const code = source.split("");
  const blank = (arr: string[], from: number, to: number) => {
    for (let k = from; k < to; k++) if (arr[k] !== "\n") arr[k] = " ";
  };

  // Each entry is the brace depth at which a template's `${` was opened.
  const templates: number[] = [];
  let depth = 0;
  let i = 0;
  let lastSignificant = "";
  let lastIndex = -1;

  const readTemplate = (start: number): number => {
    // From just after a backtick or a closing `}` of `${...}`, to the end of
    // this template chunk. Returns the index after the closing backtick, or
    // after `${` (with the template pushed on the stack).
    let k = start;
    while (k < source.length) {
      const c = source[k];
      if (c === "\\") { k += 2; continue; }
      if (c === "`") { blank(code, start, k); return k + 1; }
      if (c === "$" && source[k + 1] === "{") {
        blank(code, start, k);
        templates.push(depth);
        depth++;
        return k + 2;
      }
      k++;
    }
    blank(code, start, k);
    return k;
  };

  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];

    if (c === "/" && n === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      blank(noComments, i, stop);
      blank(code, i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(noComments, i, stop);
      blank(code, i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < source.length && source[k] !== c && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
      blank(code, i + 1, k);
      i = k + 1;
      lastSignificant = c;
      lastIndex = k;
      continue;
    }
    if (c === "`") {
      i = readTemplate(i + 1);
      lastSignificant = "`";
      lastIndex = i - 1;
      continue;
    }
    if (c === "/") {
      const before = source.slice(Math.max(0, lastIndex - 10), lastIndex + 1);
      const isRegex = lastIndex === -1 || REGEX_AFTER.has(lastSignificant) || REGEX_AFTER_WORD.test(before);
      if (isRegex) {
        let k = i + 1;
        let inClass = false;
        while (k < source.length && source[k] !== "\n") {
          const r = source[k];
          if (r === "\\") { k += 2; continue; }
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
          k++;
        }
        blank(code, i + 1, k);
        i = k + 1;
        lastSignificant = "/";
        lastIndex = k;
        continue;
      }
    }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (templates.length && templates[templates.length - 1] === depth) {
        templates.pop();
        i = readTemplate(i + 1);
        lastSignificant = "`";
        lastIndex = i - 1;
        continue;
      }
    }
    if (!/\s/.test(c)) {
      lastSignificant = c;
      lastIndex = i;
    }
    i++;
  }

  return { noComments: noComments.join(""), code: code.join("") };
}

/** Index just past the bracket matching the one at `open`, in blanked code. */
function matchBracket(code: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let k = open; k < code.length; k++) {
    const c = code[k];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "}" || c === "]") {
      stack.pop();
      if (stack.length === 0) return k + 1;
    }
  }
  return code.length;
}

/** From `start`, the end of the statement: a `;` or a newline at depth 0 that ends it. */
function statementEnd(code: string, start: number): number {
  let depth = 0;
  for (let k = start; k < code.length; k++) {
    const c = code[k];
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (depth === 0 && c === ";") return k + 1;
    else if (depth === 0 && c === "\n" && /^\n\s*(?:export|const|let|function|async|import|\/\/|$)/.test(code.slice(k, k + 40))) return k;
  }
  return code.length;
}

export interface Region {
  name: string;
  start: number;
  end: number;
}

/** Every named function in the file: declarations and `const x = (...) =>` / `function`. */
export function functions(code: string): Region[] {
  const found: Region[] = [];
  for (const m of code.matchAll(/(?:^|[^\w$.])(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(/g)) {
    const paren = m.index! + m[0].length - 1;
    const afterParams = matchBracket(code, paren);
    const brace = code.indexOf("{", afterParams);
    if (brace === -1) continue;
    found.push({ name: m[1], start: m.index!, end: matchBracket(code, brace) });
  }
  for (const m of code.matchAll(/(?:^|[^\w$.])(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=/g)) {
    found.push({ name: m[1], start: m.index!, end: statementEnd(code, m.index! + m[0].length) });
  }
  return found;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** The exported HTTP handlers, each with the region of code that implements it. */
export function handlers(code: string): Region[] {
  const all = functions(code);
  const out: Region[] = [];
  for (const m of code.matchAll(/export\s+(?:async\s+)?function\s+([A-Z]+)\s*\(/g)) {
    if (!METHODS.includes(m[1])) continue;
    const region = all.find((f) => f.name === m[1] && f.start >= m.index! - 1 && f.start < m.index! + m[0].length);
    if (region) out.push(region);
  }
  for (const m of code.matchAll(/export\s+const\s+([A-Z]+)\b/g)) {
    if (!METHODS.includes(m[1])) continue;
    const region = all.find((f) => f.name === m[1]);
    if (region) out.push(region);
  }
  for (const m of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const alias = part.trim().match(/^([\w$]+)\s+as\s+([A-Z]+)$/);
      if (!alias || !METHODS.includes(alias[2])) continue;
      const local = all.find((f) => f.name === alias[1]);
      out.push({ name: alias[2], start: local?.start ?? 0, end: local?.end ?? 0 });
    }
  }
  return out;
}

/**
 * Which exported handlers satisfy `holds`, directly or through a function in
 * the same file that they call (to any depth).
 */
export function handlersWhere(
  source: string,
  holds: (v: Views, region: Region) => boolean,
): Array<{ method: string; ok: boolean }> {
  const v = views(source);
  const fns = functions(v.code);
  const good = new Set<string>();
  // Fixpoint: a function holds if its own code does, or it calls one that does.
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns) {
      if (good.has(f.name)) continue;
      if (holds(v, f) || calls(v.code, f, good)) {
        good.add(f.name);
        changed = true;
      }
    }
  }
  return handlers(v.code).map((h) => ({
    method: h.name,
    ok: h.end > h.start && (holds(v, h) || calls(v.code, h, good)),
  }));
}

function calls(code: string, region: Region, names: Set<string>): boolean {
  const body = code.slice(region.start, region.end);
  for (const name of names) {
    if (name === region.name) continue;
    if (new RegExp(`(?:^|[^\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`).test(body)) return true;
  }
  return false;
}

const CONDITIONAL_HEAD = /(?:^|[^\w$.])(?:if|for|while|switch|catch|with)\s*$/;
const FUNCTION_HEAD = /(?:^|[^\w$.])function\s*\*?\s*[\w$]*\s*$/;

/**
 * Whether the code at `pos` runs every time the function `region` runs, as
 * far as its shape says: not inside an `if`/`else`/loop/`switch`/`catch`
 * block, not in a nested function or callback, and not on the far side of a
 * `?`, `&&`, `||` or `??` in its own statement, nor in a braceless `if`.
 * An early `return` before it is not considered.
 *
 * `if (familyId) { const auth = await requireSession(request); … }` is the
 * case this exists for: the call is in the handler, so a search of the text
 * finds it, and a request without a family id never reaches it.
 */
export function reachedUnconditionally(code: string, region: Region, pos: number): boolean {
  const stack: Array<{ open: string; conditional: boolean }> = [];
  // Where the statement around the current position began, per brace level.
  const statementStart: number[] = [region.start];
  let ownBodySeen = false;

  for (let k = region.start; k < pos; k++) {
    const c = code[k];
    if (c === "(" || c === "[") {
      stack.push({ open: c, conditional: false });
    } else if (c === "{") {
      const before = code.slice(region.start, k).trimEnd();
      let conditional = false;
      let fnBody = false;
      if (before.endsWith("=>")) fnBody = true;
      else if (/(?:^|[^\w$.])(?:else|do)$/.test(before)) conditional = true;
      else if (before.endsWith(")")) {
        // Find the `(` this `)` closes, then look at what precedes it.
        let depth = 0;
        let open = before.length - 1;
        for (; open >= 0; open--) {
          if (before[open] === ")") depth++;
          else if (before[open] === "(" && --depth === 0) break;
        }
        const head = before.slice(0, Math.max(0, open));
        if (CONDITIONAL_HEAD.test(head)) conditional = true;
        else if (FUNCTION_HEAD.test(head) || /[\w$]\s*$/.test(head)) fnBody = true;
      }
      if (/\)\s*:\s*[^(){};=]*$/.test(before)) fnBody = true; // `): Promise<Response> {`
      if (!ownBodySeen && stack.length === 0) {
        // The first block outside any parentheses is the function's own body.
        ownBodySeen = true;
        conditional = false;
      } else if (fnBody) {
        // A callback or a nested function, which may never be called.
        conditional = true;
      }
      stack.push({ open: c, conditional });
      statementStart.push(k + 1);
    } else if (c === ")" || c === "]" || c === "}") {
      const top = stack.pop();
      if (top?.open === "{") {
        statementStart.pop();
        statementStart[statementStart.length - 1] = k + 1;
      }
    } else if (c === ";" && (stack.length === 0 || stack[stack.length - 1].open === "{")) {
      statementStart[statementStart.length - 1] = k + 1;
    }
  }

  if (stack.some((s) => s.conditional)) return false;
  const statement = code.slice(statementStart[statementStart.length - 1], pos);
  if (/^\s*(?:if|else|while|for|case|default)\b/.test(statement)) return false;
  if (/&&|\|\||\?\?|\?(?!\.)/.test(statement)) return false;
  return true;
}

/**
 * Like `handlersWhere`, but a call only counts where it is reached
 * unconditionally: `call` is the pattern of the call that must hold
 * (matched in blanked code), and a call to a helper that holds counts only
 * when that call is itself unconditional.
 */
export function handlersCallingUnconditionally(
  source: string,
  call: RegExp,
  extra: (v: Views, region: Region) => boolean = () => false,
): Array<{ method: string; ok: boolean }> {
  const v = views(source);
  const fns = functions(v.code);
  const global = new RegExp(call.source, call.flags.includes("g") ? call.flags : `${call.flags}g`);
  const holdsIn = (region: Region, names: Set<string>): boolean => {
    if (extra(v, region)) return true;
    const body = v.code.slice(region.start, region.end);
    const patterns = [global];
    for (const name of names) {
      if (name === region.name) continue;
      patterns.push(new RegExp(`(?:^|[^\\w$.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`, "g"));
    }
    for (const re of patterns) {
      for (const m of body.matchAll(re)) {
        if (reachedUnconditionally(v.code, region, region.start + m.index!)) return true;
      }
    }
    return false;
  };
  const good = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of fns) {
      if (good.has(f.name)) continue;
      if (holdsIn(f, good)) {
        good.add(f.name);
        changed = true;
      }
    }
  }
  return handlers(v.code).map((h) => ({ method: h.name, ok: h.end > h.start && holdsIn(h, good) }));
}
