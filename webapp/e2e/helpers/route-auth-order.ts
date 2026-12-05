import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Whether each exported handler of a route file checks its caller BEFORE it
 * does anything worth protecting, read with the TypeScript compiler's parser.
 *
 * e2e/helpers/route-source.ts answers "does every handler call a boundary,
 * on every request"; it does not look at order, so a handler that returns
 * data, reads the database or fetches upstream and only then calls
 * requireSession passed. Here each handler's statements are walked in order
 * until the first one that is the check: any statement before it that can
 * answer with data (a `return` of anything but a constant refusal) or reach
 * the database or the network (a call that does, directly, through a
 * function of the same file, or through an imported function) is a finding.
 *
 * What counts as "the check" is the caller's: the boundary functions
 * (`requireSession`, `withIntegrationAuth`), the cron secret's shape
 * (`const x = await requireCronAuth(request); if (x) return x;`), or, for a
 * route with its own mechanism, the call that checks that mechanism.
 *
 * Conservative where it cannot tell: an imported function it cannot read
 * counts as reaching the database when its module does anything of the kind.
 */

export interface AuthRules {
  /** Calls that are the check: reached unconditionally, they guard what follows. */
  boundaries: string[];
  /** Accept the cron secret's shape as the check. */
  cronBoundary?: boolean;
  /** Calls that reach the database or the network wherever they appear. */
  directIo: string[];
  /**
   * Calls that build a database client without using it (createAdminClient):
   * not a read by themselves, but a variable they initialise is the database,
   * and calling a method on it or passing it to a function reaches it.
   */
  clientFactories: string[];
  /** Resolves an import specifier to a file, or null for a package. */
  resolve: (specifier: string) => string | null;
  /** Whether a module this cannot follow function by function reaches the database or the network. */
  moduleIo: (file: string) => boolean;
}

/** A route's own mechanism, for the routes that are not behind a boundary. */
export interface Mechanism {
  /** The calls that are its check. */
  checks?: string[];
  /**
   * Calls that may come before the check: reading the credential it compares
   * against (a stored feed token), or a gate that can only refuse. A value
   * one of them returns may be returned as it is.
   */
  before?: string[];
  /** It answers anyone (a cookie, a constant); only reading or fetching must wait for the check. */
  publicAnswer?: boolean;
}

export interface HandlerVerdict {
  method: string;
  ok: boolean;
  /** "checked first", or what comes before the check (with its line), or "no check". */
  why: string;
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
type Fn = ts.FunctionLikeDeclaration;

interface FileInfo {
  sf: ts.SourceFile;
  /** Top-level functions by name. */
  locals: Map<string, Fn>;
  /** Imported names: local name -> module specifier and the name it exports. */
  imports: Map<string, { specifier: string; name: string }>;
  /** Variables initialised by a client factory or a call that reaches the database or network. */
  ioVars: Set<string>;
  /** The file, for relative imports; "" when unknown. */
  file: string;
}

const fileCache = new Map<string, FileInfo>();

function parse(source: string, fileName = "route.ts"): FileInfo {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const locals = new Map<string, Fn>();
  const imports = new Map<string, { specifier: string; name: string }>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) locals.set(st.name.text, st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          locals.set(d.name.text, d.initializer);
        }
      }
    } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.importClause && !st.importClause.isTypeOnly) {
      const specifier = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (clause.name) imports.set(clause.name.text, { specifier, name: "default" });
      const nb = clause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) if (!el.isTypeOnly) imports.set(el.name.text, { specifier, name: (el.propertyName ?? el.name).text });
      } else if (nb && ts.isNamespaceImport(nb)) imports.set(nb.name.text, { specifier, name: "*" });
    }
  }
  return { sf, locals, imports, ioVars: new Set(), file: fileName };
}

function line(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function calleeName(call: ts.CallExpression): string | null {
  let e: ts.Expression = call.expression;
  while (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isIdentifier(e)) return e.text;
  // globalThis.fetch(…), window.fetch(…)
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && ["globalThis", "global", "window", "self"].includes(e.expression.text)) {
    return e.name.text;
  }
  return null;
}

/** The identifier a property chain starts from: `supabase` in `supabase.from("x").select()`. */
function receiverRoot(call: ts.CallExpression): string | null {
  let e: ts.Expression = call.expression;
  while (true) {
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = e.expression;
    else if (ts.isCallExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e)) e = e.expression;
    else break;
  }
  return ts.isIdentifier(e) && e !== call.expression ? e.text : null;
}

const isFunctionLike = (n: ts.Node) =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isClassLike(n);

/** A value that carries nothing from the server: literals, and objects and arrays of them. */
function constant(e: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return true;
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(e) && e.text === "undefined") return true;
  if (ts.isPrefixUnaryExpression(e)) return constant(e.operand);
  if (ts.isArrayLiteralExpression(e)) return e.elements.every(constant);
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((p) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && constant(p.initializer));
  }
  return false;
}

/** `NextResponse.json({ error: "…" }, { status: 400 })` and the like: a refusal that says nothing. */
function constantResponse(e: ts.Expression | undefined): boolean {
  if (!e) return true;
  while (ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e)) e = e.expression;
  const isResponse = (x: ts.Expression) => ts.isIdentifier(x) && (x.text === "NextResponse" || x.text === "Response");
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && isResponse(e.expression.expression) && e.expression.name.text === "json") {
    const [body, init] = e.arguments;
    return (!body || constant(body)) && (!init || ts.isObjectLiteralExpression(init));
  }
  if (ts.isNewExpression(e) && isResponse(e.expression)) {
    const [body, init] = e.arguments ?? [];
    return (!body || constant(body)) && (!init || ts.isObjectLiteralExpression(init));
  }
  return false;
}

export class RouteAuthOrder {
  private ioMemo = new Map<string, boolean>();
  constructor(private rules: AuthRules) {}

  private info(file: string): FileInfo | null {
    if (!fileCache.has(file)) {
      try {
        fileCache.set(file, parse(readFileSync(file, "utf8"), file));
      } catch {
        return null;
      }
    }
    return fileCache.get(file)!;
  }

  private resolveFrom(fi: FileInfo, specifier: string): string | null {
    if (specifier.startsWith(".") && fi.file.includes("/")) {
      const base = join(dirname(fi.file), specifier);
      for (const c of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) if (existsSync(c)) return c;
      return null;
    }
    return this.rules.resolve(specifier);
  }

  /** Whether an imported function is itself checked first (a route handler another forwards to). */
  private importGuards(fi: FileInfo, name: string, checks: Set<string>, depth = 2): boolean {
    const imp = fi.imports.get(name);
    if (!imp || depth <= 0) return false;
    const file = this.resolveFrom(fi, imp.specifier);
    if (!file) return false;
    const key = `guard:${file}#${imp.name}#${[...checks].join(",")}`;
    const memo = this.ioMemo.get(key);
    if (memo !== undefined) return memo;
    this.ioMemo.set(key, false);
    const other = this.info(file);
    const fn = other?.locals.get(imp.name);
    let ok = false;
    if (other && fn?.body) {
      this.markIoVars(other);
      ok = this.bodyVerdict(other, fn, checks, (n) => this.importGuards(other, n, checks, depth - 1) || this.localGuards(other, n, checks), {}) === "check";
    }
    this.ioMemo.set(key, ok);
    return ok;
  }

  private localGuardMemo = new Map<string, boolean>();
  private localGuards(fi: FileInfo, name: string, checks: Set<string>): boolean {
    const fn = fi.locals.get(name);
    if (!fn || !fn.body) return false;
    const key = `${fi.file}#${name}#${[...checks].join(",")}`;
    if (this.localGuardMemo.has(key)) return this.localGuardMemo.get(key)!;
    this.localGuardMemo.set(key, false);
    const r = this.bodyVerdict(fi, fn, checks, (n) => this.localGuards(fi, n, checks) || this.importGuards(fi, n, checks), {}) === "check";
    this.localGuardMemo.set(key, r);
    return r;
  }

  private markIoVars(fi: FileInfo): void {
    let grew = true;
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !fi.ioVars.has(n.name.text)) {
        let init: ts.Expression = n.initializer;
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isNonNullExpression(init)) init = init.expression;
        const name = ts.isCallExpression(init) ? calleeName(init) : null;
        // A client from the factory, or another name for one (`const db = supabase as any`).
        if ((name && (this.rules.clientFactories.includes(name) || this.rules.directIo.includes(name))) || (ts.isIdentifier(init) && fi.ioVars.has(init.text))) {
          fi.ioVars.add(n.name.text);
          grew = true;
        }
      }
      ts.forEachChild(n, visit);
    };
    while (grew) {
      grew = false;
      visit(fi.sf);
    }
  }

  /** Whether calling `name` as imported into a file reaches the database or the network. */
  private importIo(fi: FileInfo, specifier: string, name: string, depth: number): boolean {
    const file = this.resolveFrom(fi, specifier);
    if (!file) return false; // a package: next/server, node:crypto, …
    const key = `${file}#${name}#${depth}`;
    const memo = this.ioMemo.get(key);
    if (memo !== undefined) return memo;
    this.ioMemo.set(key, false); // cycles: assume not, until shown otherwise
    let io: boolean;
    const other = this.info(file);
    const fn = other?.locals.get(name);
    if (!other || !fn || depth <= 0 || name === "default" || name === "*") io = this.rules.moduleIo(file);
    else {
      this.markIoVars(other);
      io = this.fnIo(other, fn, depth - 1, new Set());
    }
    this.ioMemo.set(key, io);
    return io;
  }

  /** Whether a function reaches the database or network anywhere in its body. */
  private fnIo(fi: FileInfo, fn: Fn, depth: number, seen: Set<Fn>): boolean {
    if (seen.has(fn) || !fn.body) return false;
    seen.add(fn);
    // A dependency handed in with a default (`{ load = loadFamilyKey } = {}`)
    // is called through the parameter: the default is what runs.
    let injected = false;
    const visitParam = (n: ts.Node) => {
      if (injected) return;
      if ((ts.isBindingElement(n) || ts.isParameter(n)) && n.initializer && ts.isIdentifier(n.initializer)) {
        const name = n.initializer.text;
        if (this.rules.directIo.includes(name)) injected = true;
        else if (fi.locals.has(name) && this.fnIo(fi, fi.locals.get(name)!, depth, seen)) injected = true;
        else if (fi.imports.has(name)) {
          const imp = fi.imports.get(name)!;
          if (this.importIo(fi, imp.specifier, imp.name, depth)) injected = true;
        }
      }
      ts.forEachChild(n, visitParam);
    };
    for (const p of fn.parameters) visitParam(p);
    return injected || this.firstIo(fi, fn.body, depth, seen, true) !== null;
  }

  /**
   * The first call under `node` that reaches the database or the network, as
   * a description, or null. Nested functions are not entered unless `deep`
   * (a callback may run later, or never; a function's own IO counts).
   */
  private firstIo(fi: FileInfo, node: ts.Node, depth: number, seen: Set<Fn>, deep = false, allow: string[] = []): string | null {
    let found: string | null = null;
    const visit = (n: ts.Node) => {
      if (found) return;
      // A callback handed to a call (`items.map(x => …)`, `Promise.all`) runs
      // there and then; one stored for later is not entered.
      const callback = n.parent && ts.isCallExpression(n.parent) && n.parent.arguments.includes(n as ts.Expression);
      if (!deep && n !== node && isFunctionLike(n) && !callback) return;
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && !allow.includes(name) && !this.rules.clientFactories.includes(name)) {
          if (this.rules.directIo.includes(name)) found = `calls ${name}`;
          else if (fi.locals.has(name) && this.fnIo(fi, fi.locals.get(name)!, depth, new Set(seen))) found = `calls ${name}, which reaches the database or network`;
          else if (fi.imports.has(name)) {
            const imp = fi.imports.get(name)!;
            if (this.importIo(fi, imp.specifier, imp.name, depth)) found = `calls ${name} (${imp.specifier}), which reaches the database or network`;
          }
        }
        const root = receiverRoot(n);
        if (!found && root && (fi.ioVars.has(root) || this.rules.clientFactories.includes(root))) found = `uses ${root}`;
        if (!found) {
          const arg = n.arguments.find((a) => ts.isIdentifier(a) && fi.ioVars.has(a.text));
          if (arg && name && !allow.includes(name)) found = `calls ${name} with ${(arg as ts.Identifier).text}`;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found ? `${found} (line ${line(fi.sf, findLineNode(node, found) ?? node)})` : null;
  }

  /** Whether `expr` calls one of the check functions where every evaluation reaches it. */
  private callsCheck(fi: FileInfo, expr: ts.Node, checks: Set<string>, guardingLocals: (n: string) => boolean): boolean {
    let found = false;
    const visit = (n: ts.Node) => {
      if (found || isFunctionLike(n)) return;
      if (ts.isConditionalExpression(n)) return visit(n.condition);
      if (ts.isBinaryExpression(n) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)) {
        return visit(n.left);
      }
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        if (name && (checks.has(name) || guardingLocals(name))) {
          found = true;
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(expr);
    return found;
  }

  private cronCheck(st: ts.Statement, next: ts.Statement | undefined): boolean {
    if (!this.rules.cronBoundary || !ts.isVariableStatement(st) || !next || !ts.isIfStatement(next)) return false;
    const d = st.declarationList.declarations;
    if (d.length !== 1 || !ts.isIdentifier(d[0].name) || !d[0].initializer) return false;
    let init: ts.Expression = d[0].initializer;
    if (ts.isAwaitExpression(init)) init = init.expression;
    if (!ts.isCallExpression(init) || calleeName(init) !== "requireCronAuth") return false;
    const v = d[0].name.text;
    if (!ts.isIdentifier(next.expression) || next.expression.text !== v) return false;
    let then: ts.Statement = next.thenStatement;
    if (ts.isBlock(then) && then.statements.length === 1) then = then.statements[0];
    return ts.isReturnStatement(then) && !!then.expression && ts.isIdentifier(then.expression) && then.expression.text === v;
  }

  /** The first thing a return under `node` gives away before the check, or null. */
  private firstDataReturn(fi: FileInfo, node: ts.Node, mech: Mechanism): string | null {
    if (mech.publicAnswer) return null;
    let found: string | null = null;
    const visit = (n: ts.Node) => {
      if (found || (n !== node && isFunctionLike(n))) return;
      if (ts.isReturnStatement(n) && !constantResponse(n.expression) && !this.fromBefore(fi, n.expression, mech)) {
        found = `returns before the check (line ${line(fi.sf, n)})`;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }

  /** `return off;` where `const off = await assistantsGate();`: a value one of the allowed-before calls gave. */
  private fromBefore(fi: FileInfo, e: ts.Expression | undefined, mech: Mechanism): boolean {
    if (!e || !ts.isIdentifier(e) || !mech.before?.length) return false;
    let ok = false;
    const visit = (n: ts.Node) => {
      if (ok) return;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === e.text && n.initializer) {
        let init: ts.Expression = n.initializer;
        while (ts.isAwaitExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
        if (ts.isCallExpression(init) && mech.before!.includes(calleeName(init) ?? "")) ok = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(fi.sf);
    return ok;
  }

  /**
   * Walk `stmts` in order: "check" when the check comes first, a finding when
   * something comes before it, null when neither happens.
   */
  private walk(fi: FileInfo, stmts: readonly ts.Statement[], checks: Set<string>, guardingLocals: (n: string) => boolean, mech: Mechanism): string | null {
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i];
      if (this.cronCheck(st, stmts[i + 1])) return "check";
      const unconditional =
        ts.isVariableStatement(st) || ts.isExpressionStatement(st) || ts.isReturnStatement(st);
      if (unconditional && this.callsCheck(fi, st, checks, guardingLocals)) {
        // The statement that holds the check may still do something first:
        // `return NextResponse.json(await load(), await requireSession(r))`.
        return "check";
      }
      if (ts.isTryStatement(st)) {
        const inner = this.walk(fi, st.tryBlock.statements, checks, guardingLocals, mech);
        if (inner) return inner;
        const rest = (st.catchClause && this.leak(fi, st.catchClause.block, checks, mech)) || (st.finallyBlock && this.leak(fi, st.finallyBlock, checks, mech));
        if (rest) return rest;
        continue;
      }
      if (ts.isBlock(st)) {
        const inner = this.walk(fi, st.statements, checks, guardingLocals, mech);
        if (inner) return inner;
        continue;
      }
      if (ts.isIfStatement(st) && this.callsCheck(fi, st.expression, checks, guardingLocals)) {
        // `if (!tokensMatch(supplied, expected)) return refusal;`
        return "check";
      }
      if (ts.isIfStatement(st) && !st.elseStatement && refusesOnly(st.thenStatement) && disjuncts(st.expression).some((d) => this.callsCheck(fi, d, checks, guardingLocals))) {
        // `if (!stored || !timingSafeTokenEqual(token, stored)) return refusal;`:
        // past the `if`, every operand of the `||` has been evaluated.
        return "check";
      }
      if (ts.isIfStatement(st)) {
        // Each branch on its own: checked first on both, the rest is behind
        // the check; something before it on either is a finding; otherwise
        // what follows the `if` is reached without a check, so walk on.
        const cond = this.leak(fi, st.expression, checks, mech);
        if (cond) return cond;
        const branch = (b: ts.Statement | undefined) => (!b ? null : this.walk(fi, ts.isBlock(b) ? b.statements : [b], checks, guardingLocals, mech));
        const a = branch(st.thenStatement);
        const b = branch(st.elseStatement);
        if (a && a !== "check") return a;
        if (b && b !== "check") return b;
        if (a === "check" && b === "check") return "check";
        continue;
      }
      const leak = this.leak(fi, st, checks, mech);
      if (leak) return leak;
    }
    return null;
  }

  private leak(fi: FileInfo, node: ts.Node, checks: Set<string>, mech: Mechanism): string | null {
    const io = this.firstIo(fi, node, 2, new Set(), false, [...checks, ...(mech.before ?? [])]);
    const ret = this.firstDataReturn(fi, node, mech);
    if (io && ret) return lineOf(io) <= lineOf(ret) ? io : ret;
    return io ?? ret;
  }

  /**
   * The verdict for each exported handler of `source`. `mechanisms` gives a
   * handler (by method, or "*" for all) a route's own check; `file` lets
   * relative imports be followed.
   */
  check(source: string, mechanisms: Record<string, Mechanism> = {}, file = ""): HandlerVerdict[] {
    const fi = parse(source, file || "route.ts");
    this.markIoVars(fi);
    const mechFor = (method: string): Mechanism => mechanisms[method] ?? mechanisms["*"] ?? {};

    const out: HandlerVerdict[] = [];
    const verdict = (method: string, fn: Fn | undefined) => {
      if (!fn || !fn.body) return out.push({ method, ok: false, why: "no body found" });
      const mech = mechFor(method);
      const checks = new Set([...this.rules.boundaries, ...(mech.checks ?? [])]);
      const guardingLocals = (n: string) => this.localGuards(fi, n, checks) || this.importGuards(fi, n, checks);
      const r = this.bodyVerdict(fi, fn, checks, guardingLocals, mech);
      // A public answer with every read behind the check (on the branch that needs it) is fine.
      const ok = r === "check" || (r === null && !!mech.publicAnswer);
      out.push({ method, ok, why: r === "check" ? "checked first" : r ?? (ok ? "nothing read or fetched before a check" : "no check") });
    };
    for (const st of fi.sf.statements) {
      const exported = ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isFunctionDeclaration(st) && exported && st.name && METHODS.has(st.name.text)) verdict(st.name.text, st);
      else if (ts.isVariableStatement(st) && exported) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !METHODS.has(d.name.text)) continue;
          const init = d.initializer;
          verdict(d.name.text, init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : undefined);
        }
      } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause) && !st.moduleSpecifier) {
        for (const el of st.exportClause.elements) {
          if (METHODS.has(el.name.text)) verdict(el.name.text, fi.locals.get((el.propertyName ?? el.name).text));
        }
      }
    }
    return out;
  }

  private bodyVerdict(fi: FileInfo, fn: Fn, checks: Set<string>, guardingLocals: (n: string) => boolean, mech: Mechanism): string | null {
    const body = fn.body!;
    if (ts.isBlock(body)) return this.walk(fi, body.statements, checks, guardingLocals, mech);
    // `(request) => withIntegrationAuth(…)`: one expression, as a return.
    if (this.callsCheck(fi, body, checks, guardingLocals)) return "check";
    return this.leak(fi, body, checks, mech);
  }

  /** Whether any function of the file reaches the database or the network, anywhere in it. */
  reaches(source: string, file = ""): boolean {
    const fi = parse(source, file || "route.ts");
    this.markIoVars(fi);
    for (const fn of fi.locals.values()) {
      if (fn.body && this.firstIo(fi, fn.body, 2, new Set(), true, this.rules.boundaries)) return true;
    }
    return false;
  }
}

/** The operands of a top-level `||` chain. */
function disjuncts(e: ts.Expression): ts.Expression[] {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken) return [...disjuncts(e.left), ...disjuncts(e.right)];
  return [e];
}

/** A branch that does nothing but return a constant refusal. */
function refusesOnly(st: ts.Statement): boolean {
  if (ts.isBlock(st)) return st.statements.length === 1 && refusesOnly(st.statements[0]);
  return ts.isReturnStatement(st) && !!st.expression && constantResponse(st.expression);
}

function lineOf(s: string): number {
  return Number(/\(line (\d+)\)$/.exec(s)?.[1] ?? 0);
}

/** The node a firstIo description is about, for its line: the first call of that name. */
function findLineNode(root: ts.Node, description: string): ts.Node | null {
  const name = /^(?:calls|uses) ([\w$]+)/.exec(description)?.[1];
  if (!name) return null;
  let hit: ts.Node | null = null;
  const visit = (n: ts.Node) => {
    if (hit) return;
    if (ts.isCallExpression(n) && (calleeName(n) === name || receiverRoot(n) === name)) {
      hit = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return hit;
}
