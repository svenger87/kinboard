import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

/**
 * scripts/ci/release-rhythm.mjs and .github/workflows/release-rhythm.yml: the
 * bookkeeping around the stable-release cadence (RELEASE.md → "Cadence").
 * Everything here is the script's pure part; nothing talks to GitHub.
 */

type Tag = { tag: string; version: string; base: string; rc: number | null };
type Changes = { groups: Record<string, string[]>; count: number; ignored: string[] };
interface Rhythm {
  FIRST_RELEASE_DATE: string;
  isReleaseDate(d: string): boolean;
  nextReleaseDate(d: string): string;
  releaseDateFor(d: string): { date: string; headsUp: boolean } | null;
  dayNumber(d: string): number;
  parseTag(t: string): Tag | null;
  compareTags(a: string, b: string): number;
  selectTags(tags: string[]): { stable: Tag | null; rc: Tag | null; newestRc: Tag | null };
  unreleasedSection(changelog: string): string | null;
  userVisibleChanges(section: string | null): Changes;
  entriesOnlyIn(main: Changes, candidate: Changes): string[];
  verdict(o: { rc: Tag | null; ageDays: number | null; changes: Changes }): string;
  slug(h: string): string;
  releaseSteps(md: string): { title: string; anchor: string }[];
  renderIssue(o: Record<string, unknown>): { title: string; body: string; verdict: string };
  carryChecks(oldBody: string, newBody: string): string;
  markerDate(body: string): string | null;
  rewriteRoadmapLine(body: string, o: { date: string; stable?: string; next?: string }): { found: boolean; changed: boolean; body: string; line?: string };
  channelVersions(r: { tagName: string; isDraft: boolean; isPrerelease: boolean }[]): { stable: Tag | null; next: Tag | null };
  titleVersion(title: string): string | null;
}

const REPO = join(__dirname, "..", "..");
const SCRIPT = join(REPO, "scripts/ci/release-rhythm.mjs");
/** Imported dynamically: Playwright's require hook mangles a statically imported .mjs (see compose-file.spec.ts). */
const mod = import("../../scripts/ci/release-rhythm.mjs") as unknown as Promise<Rhythm>;
const RELEASE_MD = readFileSync(join(REPO, "RELEASE.md"), "utf8");

test.describe("release dates", () => {
  test("the first date, every 14 days after it, and nothing in between or before", async () => {
    const r = await mod;
    expect(r.FIRST_RELEASE_DATE).toBe("2026-12-15");
    expect(RELEASE_MD).toMatch(/Since 15 December 2026 a stable release comes out \*\*every second Tuesday\*\*/);
    for (const d of ["2026-12-15", "2026-12-29", "2027-01-12", "2027-01-26"]) expect(r.isReleaseDate(d), d).toBe(true);
    // off-weeks (the Tuesdays between), the days around, and the Tuesdays before the first date
    for (const d of ["2026-12-22", "2027-01-05", "2027-01-19", "2026-12-14", "2026-12-16", "2026-12-01", "2026-12-08", "2026-12-03"])
      expect(r.isReleaseDate(d), d).toBe(false);
  });

  test("far in the future, and every release date is a Tuesday", async () => {
    const r = await mod;
    expect(r.isReleaseDate("2036-12-16")).toBe(true); // 261 steps on
    expect(r.isReleaseDate("2036-12-23")).toBe(false);
    let d = "2026-12-15";
    for (let i = 0; i < 300; i++) {
      expect(new Date(`${d}T12:00:00Z`).getUTCDay(), d).toBe(2);
      expect(r.isReleaseDate(d)).toBe(true);
      d = r.nextReleaseDate(new Date(r.dayNumber(d) * 86_400_000 + 86_400_000).toISOString().slice(0, 10));
    }
    expect(d).toBe("2038-06-15"); // 300 × 14 days on
  });

  test("daylight saving changes nothing: same dates across the March and October switches, in any time zone", async () => {
    const r = await mod;
    // Europe switches 2027-03-28 and 2027-10-31, the US 2027-03-14 and 2027-11-07.
    expect(r.isReleaseDate("2027-03-23")).toBe(true);
    expect(r.isReleaseDate("2027-04-06")).toBe(true);
    expect(r.isReleaseDate("2027-11-02")).toBe(true);
    expect(r.isReleaseDate("2027-11-16")).toBe(true);
    const list = (tz: string) => {
      const res = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const r = await import(${JSON.stringify(SCRIPT)}); const out = [];
           for (let n = 0; n < 1200; n++) { const d = new Date(Date.UTC(2026, 10, 1) + n * 864e5).toISOString().slice(0, 10); if (r.isReleaseDate(d)) out.push(d); }
           console.log(out.join(","));`,
        ],
        { env: { ...process.env, TZ: tz }, encoding: "utf8" },
      );
      expect(res.status, res.stderr).toBe(0);
      return res.stdout.trim();
    };
    const utc = list("UTC");
    expect(utc.split(",")).toHaveLength(83); // 2026-12-15 … 2030-02-05
    expect(list("Europe/Berlin")).toBe(utc);
    expect(list("America/Los_Angeles")).toBe(utc);
    expect(list("Pacific/Auckland")).toBe(utc);
  });

  test("the Monday before is a heads-up for the next day; other days are nothing", async () => {
    const r = await mod;
    expect(r.releaseDateFor("2026-12-15")).toEqual({ date: "2026-12-15", headsUp: false });
    expect(r.releaseDateFor("2026-12-14")).toEqual({ date: "2026-12-15", headsUp: true });
    expect(r.releaseDateFor("2026-12-21")).toBeNull(); // the Monday of an off-week
    expect(r.releaseDateFor("2026-12-22")).toBeNull();
    expect(r.releaseDateFor("2026-12-07")).toBeNull();
    expect(r.nextReleaseDate("2026-12-03")).toBe("2026-12-15");
    expect(r.nextReleaseDate("2026-12-16")).toBe("2026-12-29");
    expect(r.nextReleaseDate("2026-12-29")).toBe("2026-12-29");
  });

  test("an impossible date is refused, by the function and by the command line", async () => {
    const r = await mod;
    expect(() => r.dayNumber("2026-02-30")).toThrow(/no such date/);
    expect(() => r.dayNumber("15.12.2026")).toThrow(/YYYY-MM-DD/);
    const res = spawnSync(process.execPath, [SCRIPT, "due", "--dry-run", "--date", "2026-13-01"], { encoding: "utf8" });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/2026-13-01/);
  });
});

test.describe("tag selection", () => {
  test("the newest RC above the newest stable", async () => {
    const r = await mod;
    const s = r.selectTags(["v1.50.0", "v1.50.0-rc.2", "v1.51.0", "v1.52.0-rc.1", "v1.52.0-rc.2", "v1.18.0-rc.3", "v1.9.0"]);
    expect(s.stable?.tag).toBe("v1.51.0");
    expect(s.rc?.tag).toBe("v1.52.0-rc.2");
    expect(s.rc?.base).toBe("1.52.0");
  });

  test("rc.10 is newer than rc.9, and a stable is newer than its own RCs", async () => {
    const r = await mod;
    expect(r.selectTags(["v1.51.0", "v1.52.0-rc.9", "v1.52.0-rc.10"]).rc?.tag).toBe("v1.52.0-rc.10");
    expect(r.compareTags("v1.52.0", "v1.52.0-rc.10")).toBeGreaterThan(0);
    expect(r.compareTags("v1.52.1-rc.1", "v1.52.0")).toBeGreaterThan(0);
    expect(r.compareTags("v1.10.0", "v1.9.0")).toBeGreaterThan(0);
  });

  test("no RC since the stable: no candidate", async () => {
    const r = await mod;
    const s = r.selectTags(["v1.51.0", "v1.52.0"]);
    expect(s.stable?.tag).toBe("v1.52.0");
    expect(s.rc).toBeNull();
  });

  test("an RC older than the stable is not a candidate", async () => {
    const r = await mod;
    const s = r.selectTags(["v1.52.0-rc.1", "v1.52.0-rc.2", "v1.52.0", "v1.51.0-rc.3"]);
    expect(s.stable?.tag).toBe("v1.52.0");
    expect(s.rc).toBeNull();
    expect(s.newestRc?.tag).toBe("v1.52.0-rc.2");
  });

  test("tags that are not versions are ignored", async () => {
    const r = await mod;
    const s = r.selectTags(["ha-v2.0.0", "v1.52", "v1.52.0-beta.1", "latest", "v1.51.0", "v1.52.0-rc.1"]);
    expect(s.stable?.tag).toBe("v1.51.0");
    expect(s.rc?.tag).toBe("v1.52.0-rc.1");
  });
});

const CHANGELOG = (unreleased: string) => `# Changelog

Intro text.

## [Unreleased]
${unreleased}
## [1.51.0] - 2026-12-02

### Added

- **Something old.** Already released.
`;

const ENTRIES = `
### Added

- **A Videos plugin.** The plugin adds a *Videos* button.
  A continuation line that is not a bullet.
- A plain entry without a bold headline that goes on for quite a long time, longer than a headline should be, really.

### Security

- **Sign-ins from the internet need https.** More text.

*Upgrade notes:* a paragraph, not a bullet.
`;

const STEPS = [{ title: "Pre-release checklist", anchor: "pre-release-checklist" }];
const base = { date: "2026-12-15", headsUp: false, rcDate: "2026-12-03T09:02:53Z", steps: STEPS, repo: "o/r", now: "2026-12-15T06:00:00Z" };

test.describe("user-visible changes and the verdict", () => {
  test("bullets under the Keep a Changelog headings count; the last stable's do not", async () => {
    const r = await mod;
    const c = r.userVisibleChanges(r.unreleasedSection(CHANGELOG(ENTRIES)));
    expect(c.count).toBe(3);
    expect(c.groups.Added[0]).toBe("A Videos plugin.");
    expect(c.groups.Added[1]).toMatch(/^A plain entry .*…$/);
    expect(c.groups.Added[1].length).toBeLessThanOrEqual(100);
    expect(c.groups.Security).toEqual(["Sign-ins from the internet need https."]);
  });

  test("an empty [Unreleased] is a skip, and says so", async () => {
    const r = await mod;
    const stable = r.parseTag("v1.52.0");
    for (const unreleased of ["", "\n### Added\n\n### Fixed\n", "\n### Internal\n\n- CI tidy-up.\n"]) {
      const changes = r.userVisibleChanges(r.unreleasedSection(CHANGELOG(unreleased)));
      expect(changes.count).toBe(0);
      expect(r.verdict({ rc: null, ageDays: null, changes })).toBe("skip");
      const rc = r.parseTag("v1.53.0-rc.1");
      expect(r.verdict({ rc, ageDays: 10, changes })).toBe("skip");
      const issue = r.renderIssue({ ...base, stable, rc: null, ageDays: null, changes });
      expect(issue.verdict).toBe("skip");
      expect(issue.title).toBe("Stable release due 2026-12-15");
      expect(issue.body).toContain("nothing user-visible since v1.52.0: skip this date");
      expect(issue.body).not.toContain("### Checklist");
    }
    expect(r.userVisibleChanges(r.unreleasedSection(CHANGELOG("\n### Internal\n\n- CI tidy-up.\n"))).ignored).toEqual(["CI tidy-up."]);
  });

  test("a candidate younger than three days waits, with the warning; three days or more is due", async () => {
    const r = await mod;
    const changes = r.userVisibleChanges(r.unreleasedSection(CHANGELOG(ENTRIES)));
    const stable = r.parseTag("v1.51.0");
    const rc = r.parseTag("v1.52.0-rc.2");
    expect(r.verdict({ rc, ageDays: 2.9, changes })).toBe("wait");
    expect(r.verdict({ rc, ageDays: 3, changes })).toBe("due");
    expect(r.verdict({ rc: null, ageDays: null, changes })).toBe("no-candidate");

    const wait = r.renderIssue({ ...base, stable, rc, ageDays: 1.5, changes });
    expect(wait.title).toBe("Stable release v1.52.0 due 2026-12-15");
    expect(wait.body).toContain("wait for the next date, or confirm it has run on the household for 3 days");
    expect(wait.body).toContain("**under 3 days**");
    expect(wait.body).toContain("- [ ] `v1.52.0-rc.2` has run on the household for at least 3 days");

    const due = r.renderIssue({ ...base, stable, rc, ageDays: 11.9, changes });
    expect(due.body).toContain("**Verdict: cut v1.52.0 from `v1.52.0-rc.2`.**");
    expect(due.body).not.toContain("under 3 days");
    expect(due.body).toContain("- [ ] [Pre-release checklist](https://github.com/o/r/blob/main/RELEASE.md#pre-release-checklist)");

    const none = r.renderIssue({ ...base, stable, rc: null, ageDays: null, changes });
    expect(none.body).toContain("no release candidate above v1.51.0");
  });

  test("entries on main the candidate lacks are listed apart", async () => {
    const r = await mod;
    const cand = r.userVisibleChanges(r.unreleasedSection(CHANGELOG(ENTRIES)));
    const main = r.userVisibleChanges(r.unreleasedSection(CHANGELOG(`${ENTRIES}\n### Fixed\n\n- **A later fix.** On main only.\n`)));
    expect(r.entriesOnlyIn(main, cand)).toEqual(["A later fix."]);
    const body = r.renderIssue({ ...base, stable: r.parseTag("v1.51.0"), rc: r.parseTag("v1.52.0-rc.2"), ageDays: 5, changes: cand, mainOnly: ["A later fix."] }).body;
    expect(body).toMatch(/`main` has 1 user-visible entry that `v1\.52\.0-rc\.2` does not/);
  });

  test("the checklist links every step of RELEASE.md's 'Cutting the release' to a heading that exists", async () => {
    const r = await mod;
    const steps = r.releaseSteps(RELEASE_MD);
    const titles = steps.map((s) => s.title);
    expect(titles[0]).toBe("Pre-release checklist");
    expect(titles.at(-1)).toBe("Post-release");
    expect(titles).toContain("5. Tag the release");
    expect(steps.length).toBeGreaterThanOrEqual(8);
    const anchors = new Set(
      RELEASE_MD.split("\n")
        .filter((l) => /^#{1,4} /.test(l))
        .map((l) => r.slug(l.replace(/^#+ /, ""))),
    );
    for (const s of steps) expect(anchors.has(s.anchor), s.anchor).toBe(true);
    expect(anchors.has("cadence")).toBe(true); // linked from every issue
    expect(r.slug("6. Push commit + tag")).toBe("6-push-commit--tag");
    expect(r.slug("1. Promote `[Unreleased]` to a dated section")).toBe("1-promote-unreleased-to-a-dated-section");
  });

  test("an update keeps the boxes already ticked, and finds its date", async () => {
    const r = await mod;
    const old = "<!-- release-rhythm date=2026-12-15 -->\n- [x] first\n- [ ] second\n- [X] gone";
    expect(r.carryChecks(old, "- [ ] first\n- [ ] second\n- [ ] third")).toBe("- [x] first\n- [ ] second\n- [ ] third");
    expect(r.markerDate(old)).toBe("2026-12-15");
    expect(r.markerDate("no marker")).toBeNull();
  });
});

const ROADMAP = [
  "This is where Tiedenwerk is heading. Last updated: never mind this one.",
  "",
  "Last updated: 2026-12-03 · current stable: **1.51.0** · on `next`: **1.52.0-rc.2**",
  "",
  "## Now (1.52 and the next few releases)",
  "",
  "- **Getting Tiedenwerk into the app stores** (#633). Pin it to `tiedenwerk-aio:1.51.0`.",
  "- current stable: **1.51.0** in a bullet stays as it is.",
].join("\n");

test.describe("the roadmap line", () => {
  test("a new stable rewrites that one line and nothing else", async () => {
    const r = await mod;
    const out = r.rewriteRoadmapLine(ROADMAP, { date: "2026-12-15", stable: "1.52.0", next: "1.52.0-rc.2" });
    expect(out.found).toBe(true);
    expect(out.changed).toBe(true);
    const before = ROADMAP.split("\n");
    const after = out.body.split("\n");
    expect(after).toHaveLength(before.length);
    const diff = after.map((l, i) => (l === before[i] ? null : i)).filter((i) => i !== null);
    expect(diff).toEqual([2]);
    expect(after[2]).toBe("Last updated: 2026-12-15 · current stable: **1.52.0** · on `next`: **1.52.0-rc.2**");
  });

  test("CRLF line endings survive", async () => {
    const r = await mod;
    const crlf = ROADMAP.replace(/\n/g, "\r\n");
    const out = r.rewriteRoadmapLine(crlf, { date: "2026-12-16", stable: "1.51.0", next: "1.53.0-rc.1" });
    expect(out.changed).toBe(true);
    expect(out.body).toBe(crlf.replace("2026-12-03 · current stable: **1.51.0** · on `next`: **1.52.0-rc.2**", "2026-12-16 · current stable: **1.51.0** · on `next`: **1.53.0-rc.1**"));
  });

  test("no version change: no edit, and the date stays", async () => {
    const r = await mod;
    const out = r.rewriteRoadmapLine(ROADMAP, { date: "2026-12-20", stable: "1.51.0", next: "1.52.0-rc.2" });
    expect(out.changed).toBe(false);
    expect(out.body).toBe(ROADMAP);
  });

  test("a roadmap without the line is left alone", async () => {
    const r = await mod;
    const body = ROADMAP.replace(/^Last updated: 2026.*$/m, "Last updated: 3 December");
    const out = r.rewriteRoadmapLine(body, { date: "2026-12-15", stable: "1.52.0", next: "1.52.0-rc.2" });
    expect(out).toMatchObject({ found: false, changed: false, body });
  });

  test("stable and next come from published releases; drafts do not count", async () => {
    const r = await mod;
    const v = r.channelVersions([
      { tagName: "v1.53.0", isDraft: true, isPrerelease: false },
      { tagName: "v1.52.0", isDraft: false, isPrerelease: false },
      { tagName: "v1.52.0-rc.2", isDraft: false, isPrerelease: true },
      { tagName: "v1.51.0", isDraft: false, isPrerelease: false },
    ]);
    expect(v.stable?.version).toBe("1.52.0");
    expect(v.next?.version).toBe("1.52.0-rc.2");
  });

  test("a release-due issue's version is read from its title", async () => {
    const r = await mod;
    expect(r.titleVersion("Stable release v1.52.0 due 2026-12-15")).toBe("1.52.0");
    expect(r.titleVersion("Stable release due 2026-12-15")).toBeNull();
  });
});

test.describe("what the automation may do", () => {
  const WORKFLOW = readFileSync(join(REPO, ".github/workflows/release-rhythm.yml"), "utf8");
  const SOURCE = readFileSync(SCRIPT, "utf8");

  // Its only writes are `gh issue edit|create|comment|close` and `gh label create`.
  test("the script never tags, bumps, pushes or publishes", () => {
    const code = SOURCE.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    for (const forbidden of [/\bgit\b["',\s[]+(tag|push|commit)\b/, /["'](-X|--method)["'],\s*["']?(POST|PATCH|PUT|DELETE)/, /"release",\s*"(create|edit|delete|upload)"/, /npm version/, /"workflow",\s*"run"/, /git\/refs/, /"pr",\s*"merge"/])
      expect(code, String(forbidden)).not.toMatch(forbidden);
  });

  test("least privilege, first-party actions only, one run at a time", () => {
    const wf = yaml.load(WORKFLOW) as {
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      concurrency: { group: string };
      jobs: Record<string, { permissions?: unknown; steps: { uses?: string; run?: string }[] }>;
    };
    expect(wf.permissions).toEqual({ contents: "read", issues: "write" });
    expect(wf.concurrency.group).toBeTruthy();
    expect(Object.keys(wf.on).sort()).toEqual(["release", "schedule", "workflow_dispatch", "workflow_run"]);
    for (const job of Object.values(wf.jobs)) {
      expect(job.permissions).toBeUndefined();
      for (const step of job.steps) if (step.uses) expect(step.uses).toMatch(/^actions\/(checkout|setup-node)@v\d+$/);
      // inputs reach the shell through env, never spliced into the script
      for (const step of job.steps) if (step.run) expect(step.run).not.toMatch(/\$\{\{/);
    }
  });
});
