import { test, expect } from "@playwright/test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

/**
 * scripts/ci/check-dco.mjs — the sign-off check .github/workflows/dco.yml runs
 * on every pull request. Each case feeds it commits shaped like GitHub's
 * "list commits on a pull request" response and asserts the exit status and
 * message a contributor would see.
 */

const SCRIPT = resolve(__dirname, "../../scripts/ci/check-dco.mjs");

type Commit = {
  sha?: string;
  message: string;
  name?: string;
  email?: string;
  login?: string | null;
  type?: string;
  parents?: number;
};

function commit(c: Commit) {
  return {
    sha: c.sha ?? "0123456789abcdef",
    commit: {
      message: c.message,
      author: { name: c.name ?? "Ada Lovelace", email: c.email ?? "ada@example.org" },
    },
    author: c.login === null ? null : { login: c.login ?? "ada", type: c.type ?? "User" },
    parents: Array.from({ length: c.parents ?? 1 }, (_, i) => ({ sha: `p${i}` })),
  };
}

function check(body: string, args: string[] = ["--exempt-login", "maintainer"]) {
  const dir = mkdtempSync(join(tmpdir(), "dco-"));
  try {
    const file = join(dir, "commits.json");
    const summary = join(dir, "summary.md");
    writeFileSync(file, body);
    writeFileSync(summary, "");
    const r = spawnSync(process.execPath, [SCRIPT, "--commits", file, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const run = (commits: Commit[], args?: string[]) => check(JSON.stringify(commits.map(commit)), args);
const SIGNED = "feat(x): a thing\n\nSigned-off-by: Ada Lovelace <ada@example.org>";

test("a signed-off commit passes, and its trailer is offered for the squash message", () => {
  const r = run([{ message: SIGNED }]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("DCO OK: 1 signed off, 0 exempt.");
  expect(r.summary).toContain("Signed-off-by: Ada Lovelace <ada@example.org>");
});

test("the email comparison ignores case, and the sign-off may sit among other trailers", () => {
  const msg = "fix: y\n\nCo-authored-by: Bob <bob@example.org>\nSigned-off-by: Ada Lovelace <ADA@Example.org>\n";
  expect(run([{ message: msg }]).code).toBe(0);
});

test("a commit without a sign-off fails and says how to fix it", () => {
  const r = run([{ message: SIGNED }, { sha: "deadbeefcafe", message: "fix(y): no trailer" }]);
  expect(r.code).toBe(1);
  expect(r.out).toContain('::error::Commit deadbeef "fix(y): no trailer" has no Signed-off-by line.');
  expect(r.out).toContain("git rebase --signoff origin/main");
  expect(r.summary).toContain("1 commit(s) not signed off");
});

test("a sign-off in the middle of a line, or without an email, does not count", () => {
  expect(run([{ message: "fix: z\n\nI forgot the Signed-off-by: Ada <ada@example.org>" }]).code).toBe(1);
  expect(run([{ message: "fix: z\n\nSigned-off-by: Ada Lovelace" }]).code).toBe(1);
});

test("a sign-off by someone other than the author fails", () => {
  const r = run([{ message: "fix: z\n\nSigned-off-by: Bob <bob@example.org>" }]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("is signed off as Bob <bob@example.org>, but its author is Ada Lovelace <ada@example.org>");
});

test("merge commits, bots and exempt logins are skipped; a look-alike bot name is not", () => {
  const r = run([
    { message: "Merge branch 'main' into feat", parents: 2 },
    { message: "chore(deps): bump", login: "dependabot[bot]", type: "Bot" },
    { message: "fix: maintainer fix-up on a contributor branch", login: "Maintainer" },
  ]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("DCO OK: 0 signed off, 3 exempt.");

  // The author *name* is what anyone can set; only GitHub's account type exempts.
  expect(run([{ message: "fix: sneaky", name: "dependabot[bot]", login: null }]).code).toBe(1);
  // Without --exempt-login nobody is a maintainer.
  expect(run([{ message: "fix: x", login: "maintainer" }], []).code).toBe(1);
});

test("paginated output (one JSON array per page) is read whole", () => {
  const page1 = JSON.stringify([commit({ message: SIGNED })]);
  const page2 = JSON.stringify([commit({ message: "fix: unsigned on page two" })]);
  const r = check(`${page1}\n${page2}\n`);
  expect(r.code).toBe(1);
  expect(r.out).toContain("unsigned on page two");
});

test("250 or more commits fail rather than pass unchecked", () => {
  const many = Array.from({ length: 250 }, () => ({ message: SIGNED }));
  const r = run(many);
  expect(r.code).toBe(1);
  expect(r.out).toContain("250 or more commits");
});

test("unreadable input is an error, not a pass", () => {
  expect(check("not json").code).toBe(2);
});
