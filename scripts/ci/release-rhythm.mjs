// The stable-release rhythm (RELEASE.md → "Cadence"), kept in view.
//
// A stable release comes out every second Tuesday from 2026-12-15, cut from
// the newest release candidate that has run on the maintainer's household for
// at least three days; a date with nothing user-visible since the last stable
// is skipped. This script does the bookkeeping around that and nothing else:
//
//   due   On a release Tuesday (or the Monday before, as a heads-up), open or
//         update the one issue labelled `release-due`: the candidate tag and
//         its age, what user-visible changes it carries (or "skip this
//         date"), and the checklist from RELEASE.md, linked rather than
//         copied. Any other day it does nothing.
//
//   sync  After a release is published: rewrite the "Last updated · current
//         stable · on next" line of the pinned "Roadmap" issue (that line
//         only), and close the release-due issue whose stable is now out.
//
// It never tags, bumps or publishes anything. A tag only goes on a commit that
// has run on the household, so the cut stays with the maintainer.
//
//   node scripts/ci/release-rhythm.mjs due  [--date YYYY-MM-DD] [--dry-run] [--repo owner/name]
//   node scripts/ci/release-rhythm.mjs sync [--dry-run] [--repo owner/name]
//
// Every GitHub call goes through `gh` (GH_TOKEN in CI). --dry-run reads
// everything and prints what it would write, without writing.
//
// The pure parts are exported for webapp/e2e/release-rhythm.spec.ts.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const FIRST_RELEASE_DATE = "2026-12-15";
export const RELEASE_INTERVAL_DAYS = 14;
export const MIN_HOUSEHOLD_DAYS = 3;
export const LABEL = "release-due";
/** When the scheduled run happens; a date given by hand is judged as of this time. */
export const RUN_TIME_UTC = "06:00:00Z";
const DAY_MS = 86_400_000;

/** Keep a Changelog headings that describe something a household notices. */
export const USER_VISIBLE_HEADINGS = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];

// ---------------------------------------------------------------- dates

/** Days since 1970-01-01 for a YYYY-MM-DD calendar date; throws on anything else. */
export function dayNumber(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd));
  if (!m) throw new Error(`not a YYYY-MM-DD date: ${ymd}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (formatDay(ms / DAY_MS) !== ymd) throw new Error(`no such date: ${ymd}`);
  return ms / DAY_MS;
}

export function formatDay(n) {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(ymd, days) {
  return formatDay(dayNumber(ymd) + days);
}

/** Whether `ymd` is one of the stable-release Tuesdays (14-day steps from the first). */
export function isReleaseDate(ymd) {
  const diff = dayNumber(ymd) - dayNumber(FIRST_RELEASE_DATE);
  return diff >= 0 && diff % RELEASE_INTERVAL_DAYS === 0;
}

/** The first release date on or after `ymd`. */
export function nextReleaseDate(ymd) {
  const diff = dayNumber(ymd) - dayNumber(FIRST_RELEASE_DATE);
  if (diff <= 0) return FIRST_RELEASE_DATE;
  const steps = Math.ceil(diff / RELEASE_INTERVAL_DAYS);
  return addDays(FIRST_RELEASE_DATE, steps * RELEASE_INTERVAL_DAYS);
}

/**
 * What a run on `ymd` is about: the release date itself, the Monday before one
 * (a heads-up for the next morning), or nothing.
 */
export function releaseDateFor(ymd) {
  if (isReleaseDate(ymd)) return { date: ymd, headsUp: false };
  const tomorrow = addDays(ymd, 1);
  if (isReleaseDate(tomorrow)) return { date: tomorrow, headsUp: true };
  return null;
}

// ---------------------------------------------------------------- versions

/** `v1.52.0` / `v1.52.0-rc.2` → parts; anything else → null. */
export function parseTag(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(String(tag));
  if (!m) return null;
  return {
    tag,
    version: tag.slice(1),
    base: `${m[1]}.${m[2]}.${m[3]}`,
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    rc: m[4] === undefined ? null : Number(m[4]),
  };
}

/** Semver order: 1.52.0-rc.1 < 1.52.0-rc.2 < 1.52.0 < 1.52.1-rc.1. */
export function compareTags(a, b) {
  const x = typeof a === "string" ? parseTag(a) : a;
  const y = typeof b === "string" ? parseTag(b) : b;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.rc === y.rc) return 0;
  if (x.rc === null) return 1;
  if (y.rc === null) return -1;
  return x.rc - y.rc;
}

/**
 * The newest stable tag, and the newest release candidate above it: the only
 * candidate a stable release can be cut from. An RC below the stable (an old
 * 1.51.0-rc.3 once 1.51.0 is out) is not a candidate.
 */
export function selectTags(tagNames) {
  const parsed = tagNames.map(parseTag).filter(Boolean).sort(compareTags);
  const stables = parsed.filter((t) => t.rc === null);
  const stable = stables.at(-1) ?? null;
  const rcs = parsed.filter((t) => t.rc !== null);
  const above = stable ? rcs.filter((t) => compareTags(t, stable) > 0) : rcs;
  return { stable, rc: above.at(-1) ?? null, newestRc: rcs.at(-1) ?? null };
}

// ---------------------------------------------------------------- changelog

/** The text under `## [Unreleased]`, up to the next `## [` heading. */
export function unreleasedSection(changelog) {
  const lines = String(changelog).split(/\r?\n/);
  const start = lines.findIndex((l) => /^## \[Unreleased\]/i.test(l));
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join("\n");
}

/** A changelog bullet's headline: its leading bold phrase, or its first ~100 characters. */
export function headline(bullet) {
  const text = bullet.replace(/^-\s+/, "");
  const bold = /^\*\*(.+?)\*\*/.exec(text);
  if (bold) return bold[1].trim();
  const plain = text.replace(/\s+/g, " ").trim();
  return plain.length > 100 ? `${plain.slice(0, 99).trimEnd()}…` : plain;
}

/**
 * The top-level bullets of an [Unreleased] section, grouped by their `###`
 * heading. Only USER_VISIBLE_HEADINGS count; bullets under any other heading
 * are returned as `ignored`.
 */
export function userVisibleChanges(section) {
  const groups = {};
  const ignored = [];
  let heading = null;
  for (const line of String(section ?? "").split(/\r?\n/)) {
    const h = /^###\s+(.+?)\s*$/.exec(line);
    if (h) {
      heading = h[1];
      continue;
    }
    if (!/^- \S/.test(line)) continue;
    const entry = headline(line);
    if (heading && USER_VISIBLE_HEADINGS.includes(heading)) (groups[heading] ??= []).push(entry);
    else ignored.push(entry);
  }
  const count = Object.values(groups).reduce((n, g) => n + g.length, 0);
  return { groups, count, ignored };
}

// ---------------------------------------------------------------- verdict

/**
 * due:          a candidate at least three days old, with user-visible changes.
 * wait:         user-visible changes, but the candidate is younger than three days.
 * no-candidate: user-visible changes on main, no release candidate above the stable.
 * skip:         nothing user-visible since the last stable.
 */
export function verdict({ rc, ageDays, changes }) {
  if (!changes || changes.count === 0) return "skip";
  if (!rc) return "no-candidate";
  if (ageDays < MIN_HOUSEHOLD_DAYS) return "wait";
  return "due";
}

/** Headlines in `main`'s changes that the candidate's changes lack. */
export function entriesOnlyIn(main, candidate) {
  const have = new Set(Object.values(candidate.groups).flat());
  return Object.values(main.groups).flat().filter((e) => !have.has(e));
}

/** GitHub's heading anchor: lower-case, punctuation dropped, spaces → hyphens. */
export function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * The checklist's sections, read from RELEASE.md so that the links follow the
 * document: the pre-release checklist, each `###` step under "Cutting the
 * release", and post-release.
 */
export function releaseSteps(releaseMd) {
  const lines = String(releaseMd).split(/\r?\n/);
  const steps = [];
  let inFence = false;
  let inCut = false;
  for (const line of lines) {
    if (/^```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h2 = /^## (.+?)\s*$/.exec(line);
    if (h2) {
      inCut = h2[1] === "Cutting the release";
      if (h2[1] === "Pre-release checklist" || h2[1] === "Post-release") steps.push({ title: h2[1], anchor: slug(h2[1]) });
      continue;
    }
    const h3 = /^### (.+?)\s*$/.exec(line);
    if (h3 && inCut) steps.push({ title: h3[1], anchor: slug(h3[1]) });
  }
  // Post-release last, wherever it sits in the file.
  const post = steps.findIndex((s) => s.title === "Post-release");
  if (post !== -1) steps.push(steps.splice(post, 1)[0]);
  return steps;
}

export function marker(date) {
  return `<!-- release-rhythm date=${date} -->`;
}

export function markerDate(body) {
  return /<!-- release-rhythm date=(\d{4}-\d{2}-\d{2}) -->/.exec(String(body ?? ""))?.[1] ?? null;
}

export function issueTitle({ date, rc }) {
  return rc ? `Stable release v${rc.base} due ${date}` : `Stable release due ${date}`;
}

function fmtAge(days) {
  return `${days.toFixed(1)} days`;
}

/** The release-due issue's body. */
export function renderIssue({ date, headsUp, stable, rc, rcDate, ageDays, changes, mainOnly = [], steps, repo, now }) {
  const v = verdict({ rc, ageDays, changes });
  const blob = (path) => `https://github.com/${repo}/blob/main/${path}`;
  const out = [marker(date), ""];
  const cadence = `[RELEASE.md → Cadence](${blob("RELEASE.md")}#cadence)`;
  out.push(
    headsUp
      ? `Heads-up: tomorrow, ${date}, is a stable-release date (${cadence}). This issue is refreshed on the morning itself.`
      : `${date} is a stable-release date (${cadence}).`,
  );
  out.push("");

  const verdictLine = {
    due: `**Verdict: cut v${rc?.base} from \`${rc?.tag}\`.**`,
    wait: `**Verdict: not yet. \`${rc?.tag}\` is only ${ageDays !== null ? fmtAge(ageDays) : "?"} old: wait for the next date, or confirm it has run on the household for 3 days.**`,
    "no-candidate": `**Verdict: no candidate. There are user-visible changes on \`main\`, but no release candidate above v${stable?.version ?? "?"}: skip this date, or tag one and wait until it has run on the household for 3 days.**`,
    skip: `**Verdict: nothing user-visible since v${stable?.version ?? "the last stable"}: skip this date.**`,
  }[v];
  out.push(verdictLine, "");

  out.push("| | |", "|---|---|");
  out.push(`| Current stable | ${stable ? `\`${stable.tag}\`` : "none"} |`);
  if (rc) {
    const warn = ageDays < MIN_HOUSEHOLD_DAYS ? ` — **under ${MIN_HOUSEHOLD_DAYS} days**` : "";
    out.push(`| Candidate | [\`${rc.tag}\`](https://github.com/${repo}/releases/tag/${rc.tag}), tagged ${rcDate} |`);
    out.push(`| Age on ${date} | ${fmtAge(ageDays)} since the tag${warn} |`);
  } else {
    out.push("| Candidate | none above the current stable |");
  }
  out.push("");
  out.push(
    `The age counts from the tag. A release candidate is tagged after it has run on the household, so this is a lower bound for its time there; ${MIN_HOUSEHOLD_DAYS} days is the rule.`,
  );
  out.push("");

  const source = rc ? `\`[Unreleased]\` in \`${rc.tag}\`'s CHANGELOG.md` : "`[Unreleased]` in CHANGELOG.md on `main`";
  out.push(`### User-visible changes (${changes.count}, from ${source})`, "");
  if (changes.count === 0) {
    out.push("None.");
  } else {
    for (const h of USER_VISIBLE_HEADINGS) {
      const g = changes.groups[h];
      if (!g?.length) continue;
      out.push(`**${h}** (${g.length})`);
      for (const e of g) out.push(`- ${e}`);
      out.push("");
    }
  }
  if (out.at(-1) === "") out.pop();
  if (changes.ignored.length) out.push("", `Not counted (outside ${USER_VISIBLE_HEADINGS.join("/")}): ${changes.ignored.length}.`);
  if (rc && mainOnly?.length) {
    out.push(
      "",
      `\`main\` has ${mainOnly.length} user-visible ${mainOnly.length === 1 ? "entry" : "entries"} that \`${rc.tag}\` does not. They are not part of this release unless a newer candidate is tagged and runs on the household first:`,
    );
    for (const e of mainOnly) out.push(`- ${e}`);
  }
  out.push("");

  if (v === "due" || v === "wait") {
    out.push("### Checklist", "");
    out.push(`- [ ] \`${rc.tag}\` has run on the household for at least ${MIN_HOUSEHOLD_DAYS} days without a problem`);
    out.push(`- [ ] The stable tag goes on the same code that ran there (only the version and changelog change)`);
    for (const s of steps) out.push(`- [ ] [${s.title.replace(/`/g, "")}](${blob("RELEASE.md")}#${s.anchor})`);
    out.push("");
  }

  out.push(
    "---",
    `Written by \`.github/workflows/release-rhythm.yml\` on ${now.slice(0, 16).replace("T", " ")} UTC. It tags and releases nothing; it closes this issue once v${rc?.base ?? "X.Y.Z"} is published.`,
  );
  return { title: issueTitle({ date, rc }), body: out.join("\n"), verdict: v };
}

/** Keep the boxes already ticked in `oldBody` ticked in `newBody` (same line text). */
export function carryChecks(oldBody, newBody) {
  const ticked = new Set(
    String(oldBody ?? "")
      .split(/\r?\n/)
      .filter((l) => /^- \[[xX]\] /.test(l))
      .map((l) => l.slice(6)),
  );
  return newBody
    .split("\n")
    .map((l) => (l.startsWith("- [ ] ") && ticked.has(l.slice(6)) ? `- [x] ${l.slice(6)}` : l))
    .join("\n");
}

// ---------------------------------------------------------------- roadmap

export const ROADMAP_LINE = /^Last updated: (\d{4}-\d{2}-\d{2}) · current stable: \*\*([^*]+)\*\* · on `next`: \*\*([^*]+)\*\*(\r?)$/;

/**
 * Rewrite the roadmap's "Last updated · current stable · on next" line and
 * nothing else. The date moves only when a version does.
 */
export function rewriteRoadmapLine(body, { date, stable, next }) {
  const lines = String(body).split("\n");
  const i = lines.findIndex((l) => ROADMAP_LINE.test(l));
  if (i === -1) return { found: false, changed: false, body };
  const [, oldDate, oldStable, oldNext, cr] = ROADMAP_LINE.exec(lines[i]);
  const newStable = stable ?? oldStable;
  const newNext = next ?? oldNext;
  if (newStable === oldStable && newNext === oldNext) return { found: true, changed: false, body, line: lines[i] };
  const line = `Last updated: ${date ?? oldDate} · current stable: **${newStable}** · on \`next\`: **${newNext}**${cr}`;
  lines[i] = line;
  return { found: true, changed: true, body: lines.join("\n"), line, before: `Last updated: ${oldDate} · current stable: **${oldStable}** · on \`next\`: **${oldNext}**` };
}

/** From published, non-draft releases: the newest stable, and the newest pre-release (what `next` serves). */
export function channelVersions(releases) {
  const tags = releases.filter((r) => !r.isDraft && parseTag(r.tagName)).map((r) => parseTag(r.tagName)).sort(compareTags);
  return {
    stable: tags.filter((t) => t.rc === null).at(-1) ?? null,
    next: tags.filter((t) => t.rc !== null).at(-1) ?? null,
  };
}

/** The version in a release-due issue's title, if any. */
export function titleVersion(title) {
  return /^Stable release v(\d+\.\d+\.\d+) due /.exec(String(title))?.[1] ?? null;
}

// ---------------------------------------------------------------- GitHub

function gh(args, opts = {}) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], maxBuffer: 64 << 20, ...opts });
}

function ghJson(args) {
  return JSON.parse(gh(args));
}

function withBodyFile(body, fn) {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "rhythm-"));
  try {
    const file = join(dir, "body.md");
    writeFileSync(file, body);
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function resolveRepo(arg) {
  if (arg) return arg;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  return gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
}

function fileAt(repo, path, ref) {
  return gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`]);
}

function listTags(repo) {
  return gh(["api", "--paginate", `repos/${repo}/tags?per_page=100`, "--jq", ".[].name"]).split("\n").filter(Boolean);
}

/** When a tag was made: the tagger's date for an annotated tag, the commit's for a lightweight one. */
function tagDate(repo, tag) {
  const ref = ghJson(["api", `repos/${repo}/git/ref/tags/${tag}`]);
  if (ref.object.type === "tag") return ghJson(["api", `repos/${repo}/git/tags/${ref.object.sha}`]).tagger.date;
  return ghJson(["api", `repos/${repo}/git/commits/${ref.object.sha}`]).committer.date;
}

function openDueIssues(repo) {
  return ghJson(["issue", "list", "--repo", repo, "--label", LABEL, "--state", "open", "--limit", "50", "--json", "number,title,body,url"]);
}

function log(...a) {
  console.log(...a);
}

// ---------------------------------------------------------------- modes

export async function runDue({ repo, date, dryRun, now = new Date() }) {
  const today = date ?? now.toISOString().slice(0, 10);
  const target = releaseDateFor(today);
  if (!target) {
    log(`${today} is not a release date or the Monday before one; next release date: ${nextReleaseDate(today)}. Nothing to do.`);
    return null;
  }
  // Judge the candidate's age as of the scheduled run on the release morning.
  const runAt = new Date(`${target.date}T${RUN_TIME_UTC}`);
  const ref = date ? runAt : new Date(Math.max(now.getTime(), runAt.getTime()));

  const { stable, rc } = selectTags(listTags(repo));
  let rcDate = null;
  let ageDays = null;
  if (rc) {
    rcDate = tagDate(repo, rc.tag);
    ageDays = (ref.getTime() - new Date(rcDate).getTime()) / DAY_MS;
  }
  const changelog = fileAt(repo, "CHANGELOG.md", rc ? rc.tag : "main");
  const changes = userVisibleChanges(unreleasedSection(changelog));
  const mainOnly = rc ? entriesOnlyIn(userVisibleChanges(unreleasedSection(fileAt(repo, "CHANGELOG.md", "main"))), changes) : [];
  const steps = releaseSteps(fileAt(repo, "RELEASE.md", "main"));
  const issue = renderIssue({ date: target.date, headsUp: target.headsUp, stable, rc, rcDate, ageDays, changes, mainOnly, steps, repo, now: now.toISOString() });

  log(`Release date ${target.date}${target.headsUp ? " (heads-up, run on the Monday before)" : ""}`);
  log(`Current stable: ${stable?.tag ?? "none"} · candidate: ${rc ? `${rc.tag}, tagged ${rcDate}, ${ageDays.toFixed(1)} days old on ${ref.toISOString()}` : "none"}`);
  log(`User-visible changes: ${changes.count} · verdict: ${issue.verdict}`);

  const open = openDueIssues(repo);
  const existing = open.find((i) => markerDate(i.body) === target.date) ?? open[0] ?? null;
  const sameDate = existing && markerDate(existing.body) === target.date;
  const body = sameDate ? carryChecks(existing.body, issue.body) : issue.body;

  if (existing) log(`Would update #${existing.number} (${existing.title})${sameDate ? "" : `, rolling it over from ${markerDate(existing.body) ?? "an unknown date"}`}`);
  else log(`Would open a new issue labelled ${LABEL}`);
  log(`\n--- title ---\n${issue.title}\n--- body ---\n${body}\n--- end ---`);
  if (dryRun) {
    log("\nDry run: nothing written.");
    return { ...issue, body, existing: existing?.number ?? null };
  }

  if (existing) {
    withBodyFile(body, (f) => gh(["issue", "edit", String(existing.number), "--repo", repo, "--title", issue.title, "--body-file", f]));
    if (!sameDate) {
      withBodyFile(`Rolled over from ${markerDate(existing.body) ?? "an earlier date"} to ${target.date}: no stable release was published in between.`, (f) =>
        gh(["issue", "comment", String(existing.number), "--repo", repo, "--body-file", f]),
      );
    }
    log(`Updated ${existing.url}`);
  } else {
    try {
      gh(["label", "create", LABEL, "--repo", repo, "--color", "0E8A16", "--description", "A stable-release date is here (release-rhythm.yml)"], { stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      // already exists
    }
    const url = withBodyFile(body, (f) => gh(["issue", "create", "--repo", repo, "--title", issue.title, "--label", LABEL, "--body-file", f])).trim();
    log(`Opened ${url}`);
  }
  return { ...issue, body, existing: existing?.number ?? null };
}

export async function runSync({ repo, dryRun, now = new Date() }) {
  const releases = ghJson(["release", "list", "--repo", repo, "--limit", "100", "--exclude-drafts", "--json", "tagName,isPrerelease,isDraft,publishedAt"]);
  const { stable, next } = channelVersions(releases);
  log(`Published: current stable ${stable?.version ?? "none"} · on next ${next?.version ?? "none"}`);

  // The roadmap: the pinned issue titled "Roadmap".
  const [owner, name] = repo.split("/");
  const pinned = ghJson([
    "api", "graphql",
    "-f", `query=query($o:String!,$n:String!){repository(owner:$o,name:$n){pinnedIssues(first:3){nodes{issue{number title body}}}}}`,
    "-f", `o=${owner}`, "-f", `n=${name}`,
  ]).data.repository.pinnedIssues.nodes.map((n) => n.issue);
  const roadmap = pinned.find((i) => i.title.trim() === "Roadmap");
  let roadmapResult = null;
  if (!roadmap) {
    console.error('No pinned issue titled "Roadmap"; its line is left alone.');
  } else {
    roadmapResult = rewriteRoadmapLine(roadmap.body, { date: now.toISOString().slice(0, 10), stable: stable?.version, next: next?.version });
    if (!roadmapResult.found) console.error(`#${roadmap.number} has no "Last updated · current stable · on next" line; left alone.`);
    else if (!roadmapResult.changed) log(`#${roadmap.number} already says: ${roadmapResult.line}`);
    else {
      log(`#${roadmap.number}:\n  - ${roadmapResult.before}\n  + ${roadmapResult.line.replace(/\r$/, "")}`);
      if (!dryRun) withBodyFile(roadmapResult.body, (f) => gh(["issue", "edit", String(roadmap.number), "--repo", repo, "--body-file", f]));
    }
  }

  // Close the release-due issue whose stable is out.
  const toClose = [];
  if (stable) {
    for (const i of openDueIssues(repo)) {
      const v = titleVersion(i.title);
      if (v && compareTags(`v${v}`, stable) <= 0) toClose.push(i);
    }
  }
  for (const i of toClose) {
    log(`${dryRun ? "Would close" : "Closing"} #${i.number} (${i.title}): v${stable.version} is out`);
    if (!dryRun) {
      const note = `v${stable.version} is out: https://github.com/${repo}/releases/tag/${stable.tag}`;
      gh(["issue", "close", String(i.number), "--repo", repo, "--reason", "completed", "--comment", note]);
    }
  }
  if (dryRun) log("\nDry run: nothing written.");
  return { stable, next, roadmap: roadmapResult, closed: toClose.map((i) => i.number) };
}

function parseArgs(argv) {
  const out = { mode: null, date: null, dryRun: false, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--date") out.date = argv[++i] || null;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--repo") out.repo = argv[++i];
    else if (!a.startsWith("-") && !out.mode) out.mode = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.mode !== "due" && out.mode !== "sync") throw new Error("usage: release-rhythm.mjs due|sync [--date YYYY-MM-DD] [--dry-run] [--repo owner/name]");
  if (out.date) dayNumber(out.date);
  if (out.date && out.mode === "sync") throw new Error("--date applies to `due` only");
  return out;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const repo = resolveRepo(args.repo);
  if (args.mode === "due") await runDue({ repo, date: args.date, dryRun: args.dryRun });
  else await runSync({ repo, dryRun: args.dryRun });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.stack || String(e));
    process.exit(1);
  });
}
