import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Join codes, and every other value that works as a code, id or nonce, come
 * from the system's secure random source, never from Math.random.
 *
 * A join code is the only thing between a stranger and a family's screen
 * (the join endpoint is rate-limited, but the limiter only slows guessing).
 * Math.random is fast and predictable from its own earlier outputs; rotating
 * a code already used crypto.randomInt, while creating a family and importing
 * one still drew the code from Math.random.
 */

const SRC = join(__dirname, "..", "src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

/** The body of every function or arrow called generateJoinCode, by brace matching. */
function joinCodeGenerators(): Array<{ file: string; body: string }> {
  const found: Array<{ file: string; body: string }> = [];
  for (const file of walk(SRC)) {
    const text = readFileSync(file, "utf8");
    const re = /(?:function\s+generateJoinCode\s*\(|const\s+generateJoinCode\s*=)/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      let i = text.indexOf("{", m.index);
      let depth = 0;
      const start = i;
      for (; i < text.length; i++) {
        if (text[i] === "{") depth++;
        else if (text[i] === "}" && --depth === 0) break;
      }
      found.push({ file: relative(SRC, file), body: text.slice(start, i + 1) });
    }
  }
  return found;
}

test("no join-code generator uses Math.random", () => {
  const generators = joinCodeGenerators();
  expect(generators.length, "found the generator(s)").toBeGreaterThan(0);
  for (const { file, body } of generators) {
    expect(body, file).not.toContain("Math.random");
    expect(body, file).toMatch(/randomInt\(/);
  }
});

test("the generator ignores Math.random entirely and keeps the alphabet and length", () => {
  const original = Math.random;
  Math.random = () => 0;
  try {
    const { generateJoinCode } = require("../src/lib/join-code") as { generateJoinCode: () => string };
    const codes = new Set(Array.from({ length: 50 }, () => generateJoinCode()));
    // With Math.random pinned to 0 a Math.random generator returns AAAAAA
    // every time.
    expect(codes.size).toBeGreaterThan(40);
    for (const code of codes) expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  } finally {
    Math.random = original;
  }
});

test("creating and importing a family use the secure generator", () => {
  const read = (...p: string[]) => readFileSync(join(SRC, ...p), "utf8");
  for (const file of [["lib", "family-create.ts"], ["app", "api", "import", "route.ts"], ["app", "api", "family", "join-code", "route.ts"]]) {
    expect(read(...file), file.join("/")).toMatch(/import \{[^}]*generateJoinCode[^}]*\} from "@\/lib\/join-code"/);
  }
});

test("server code that names a file, a run or a nonce does not use Math.random", () => {
  // Shuffles and visual jitter are fine; anything that becomes part of an
  // identifier is not. Each file here used Math.random for one.
  const files = [
    ["app", "api", "catalogue", "upload-image", "route.ts"],
    ["app", "api", "recipes", "upload-image", "route.ts"],
    ["app", "api", "pocket-money", "goal-image-upload", "route.ts"],
    ["app", "api", "vehicles", "upload-image", "route.ts"],
    ["app", "api", "photos", "upload", "route.ts"],
    ["app", "api", "recipes", "keep-image", "route.ts"],
    ["app", "api", "cameras", "route.ts"],
    ["lib", "correlation.ts"],
    ["lib", "schedule", "runner.ts"],
  ];
  for (const f of files) expect(readFileSync(join(SRC, ...f), "utf8"), f.join("/")).not.toContain("Math.random");
});
