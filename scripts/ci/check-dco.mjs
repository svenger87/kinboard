// DCO sign-off check for pull requests.
//
// Every commit a contributor adds to a pull request has to carry a
//
//   Signed-off-by: Name <email>
//
// trailer whose email is the commit author's: that line is the contributor's
// statement that they may submit the change under the project's licence (the
// Developer Certificate of Origin, https://developercertificate.org/).
// `git commit -s` writes it. CONTRIBUTING.md explains it for contributors.
//
// Input is the JSON GitHub's "list commits on a pull request" endpoint returns
// (`gh api --paginate repos/OWNER/REPO/pulls/N/commits`), read from --commits
// <file>. Pagination yields one array per page, concatenated or one per line;
// both are accepted.
//
// Not checked, on purpose:
//   - merge commits (more than one parent): "Update branch" and a merge of
//     main bring in nothing the contributor wrote;
//   - commits GitHub attributes to a bot account (author type "Bot");
//   - commits GitHub attributes to a login passed with --exempt-login (the
//     workflow passes the repository owner: the copyright holder does not
//     certify the origin of their own work to themselves, and their fix-up commits
//     pushed onto a contributor's branch need no sign-off either).
// The same three exemptions the DCO GitHub App makes with
// `require.members: false` on a user-owned repository.
//
// Exit status: 0 when every checked commit is signed off, 1 when any is not,
// 2 on bad input. With GITHUB_STEP_SUMMARY set, the result and the distinct
// sign-offs are written there, so whoever squash-merges can see the trailers
// the squash message should keep.

import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const out = { commits: null, exempt: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--commits") out.commits = argv[++i];
    else if (a === "--exempt-login") out.exempt.push(argv[++i]);
    else {
      console.error(`check-dco: unknown argument ${a}`);
      process.exit(2);
    }
  }
  if (!out.commits) {
    console.error("usage: check-dco.mjs --commits <file.json> [--exempt-login <login>]...");
    process.exit(2);
  }
  return out;
}

/** `gh api --paginate` prints one JSON array per page; accept that or one array. */
export function parseCommits(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const one = JSON.parse(trimmed);
    if (Array.isArray(one)) return one;
  } catch {
    // fall through: several arrays back to back
  }
  const joined = `[${trimmed.replace(/\]\s*\[/g, "],[")}]`;
  const pages = JSON.parse(joined);
  if (!pages.every(Array.isArray)) throw new Error("expected JSON arrays of commits");
  return pages.flat();
}

const SIGNOFF = /^Signed-off-by:[ \t]*(.*?)[ \t]*<([^<>\s]+)>[ \t]*$/gim;

export function signoffs(message) {
  return [...(message ?? "").matchAll(SIGNOFF)].map((m) => ({ name: m[1], email: m[2] }));
}

/**
 * Classify one commit from the pull-request commits endpoint.
 * Returns { status: "ok" | "skipped" | "missing" | "mismatch", ... }.
 */
// Commit text is the contributor's: printed to the log, a line of it must not
// be able to start a workflow command (`::…::`), so control characters go.
const clean = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();

export function checkCommit(c, exemptLogins = []) {
  const sha = clean(c.sha).slice(0, 8);
  const subject = clean(String(c.commit?.message ?? "").split("\n")[0]);
  const author = c.commit?.author ?? {};
  const login = c.author?.login ?? null;
  const base = { sha, subject, author: `${clean(author.name) || "?"} <${clean(author.email) || "?"}>` };

  if ((c.parents?.length ?? 1) > 1) return { ...base, status: "skipped", why: "merge commit" };
  if (c.author?.type === "Bot") return { ...base, status: "skipped", why: `bot (${login})` };
  if (login && exemptLogins.some((e) => e.toLowerCase() === login.toLowerCase())) {
    return { ...base, status: "skipped", why: `maintainer (${login})` };
  }

  const lines = signoffs(c.commit?.message);
  if (lines.length === 0) return { ...base, status: "missing" };
  const want = String(author.email ?? "").toLowerCase();
  const match = lines.find((l) => l.email.toLowerCase() === want);
  if (!match) {
    return { ...base, status: "mismatch", signedAs: lines.map((l) => `${clean(l.name)} <${clean(l.email)}>`).join(", ") };
  }
  return { ...base, status: "ok", signoff: `Signed-off-by: ${clean(match.name)} <${clean(match.email)}>` };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let commits;
  try {
    commits = parseCommits(readFileSync(args.commits, "utf8"));
  } catch (e) {
    console.error(`check-dco: cannot read commits from ${args.commits}: ${e.message}`);
    process.exit(2);
  }
  // The endpoint returns at most 250 commits; past that we would be passing
  // commits nobody looked at.
  if (commits.length >= 250) {
    console.error("::error::This pull request has 250 or more commits, more than GitHub lists. Squash or split it so every commit can be checked.");
    process.exit(1);
  }

  const results = commits.map((c) => checkCommit(c, args.exempt));
  const bad = results.filter((r) => r.status === "missing" || r.status === "mismatch");

  for (const r of results) {
    const tag = { ok: "ok      ", skipped: "skipped ", missing: "MISSING ", mismatch: "MISMATCH" }[r.status];
    const extra =
      r.status === "skipped" ? ` (${r.why})` : r.status === "mismatch" ? ` (signed off as ${r.signedAs}, authored as ${r.author})` : "";
    console.log(`${tag} ${r.sha} ${r.subject}${extra}`);
  }

  const trailers = [...new Set(results.filter((r) => r.status === "ok").map((r) => r.signoff))];
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;

  if (bad.length) {
    for (const r of bad) {
      const what =
        r.status === "missing"
          ? "has no Signed-off-by line"
          : `is signed off as ${r.signedAs}, but its author is ${r.author}`;
      console.log(`::error::Commit ${r.sha} "${r.subject}" ${what}.`);
    }
    const help = [
      "",
      `${bad.length} of ${results.length} commit(s) need a sign-off (Developer Certificate of Origin).`,
      "Signing off states that you wrote the change or otherwise have the right to submit it; see CONTRIBUTING.md.",
      "Add it to every commit on the branch and push again:",
      "",
      "  git rebase --signoff origin/main     # or the branch your PR targets",
      "  git push --force-with-lease",
      "",
      "For a single commit: git commit --amend --signoff --no-edit. The Signed-off-by email must be the commit author's.",
    ].join("\n");
    console.log(help);
    if (summaryFile) {
      appendFileSync(
        summaryFile,
        `### DCO: ${bad.length} commit(s) not signed off\n\n` +
          bad.map((r) => `- \`${r.sha}\` ${r.subject}`).join("\n") +
          "\n\nFix: `git rebase --signoff origin/main && git push --force-with-lease`. See CONTRIBUTING.md.\n",
      );
    }
    process.exit(1);
  }

  const checked = results.filter((r) => r.status === "ok").length;
  console.log(`DCO OK: ${checked} signed off, ${results.length - checked} exempt.`);
  if (summaryFile) {
    appendFileSync(
      summaryFile,
      `### DCO: all commits signed off\n\n${checked} signed off, ${results.length - checked} exempt (merges, bots, maintainer).\n` +
        (trailers.length
          ? "\nKeep these lines in the squash commit message:\n\n```\n" + trailers.join("\n") + "\n```\n"
          : ""),
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
