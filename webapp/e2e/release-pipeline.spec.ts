import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import yaml from "js-yaml";

/**
 * Three ways the release pipeline quietly did less than it should:
 *
 *  - docker.yml cancelled a running build on main when the next push came, and
 *    decided "docs only, build nothing" by comparing with the previous push. A
 *    docs push right behind a code push therefore cancelled the code commit's
 *    build and built nothing itself: no sha- image for the code commit, and
 *    :main stayed on the commit before.
 *  - The GitHub release was published as soon as the webapp's images were
 *    tagged, before the all-in-one and database images of that tag existed.
 *  - wiki-sync.yml copied pages into the wiki and never removed one, so a
 *    deleted or renamed page stayed published.
 */

const REPO = resolve(__dirname, "../..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string };
type Job = { steps?: Step[]; needs?: string[]; if?: string };
type Workflow = { concurrency: { group: string; "cancel-in-progress": string | boolean }; jobs: Record<string, Job> };

/* ------------------------------------------------------------ docker.yml */

test.describe("docker.yml: a code commit always gets its images", () => {
  const wf = yaml.load(read(".github/workflows/docker.yml")) as Workflow;

  test("a run on main is never cancelled by the next push", () => {
    expect(wf.concurrency["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
  });

  test("the decision is the script's, and nothing compares with the previous push", () => {
    const run = wf.jobs.changes.steps?.find((s) => s.id === "decide")?.run ?? "";
    expect(run).toContain('scripts/ci/image-build-needed.sh "${{ github.sha }}" >> "$GITHUB_OUTPUT"');
    expect(read(".github/workflows/docker.yml")).not.toContain("github.event.before");
  });

  test("the GitHub release waits for every image of the tag", () => {
    for (const job of ["merge", "updater", "aio-merge", "postgres-merge"]) {
      expect(wf.jobs.release.needs, job).toContain(job);
    }
    expect(wf.jobs.release.if ?? "").not.toMatch(/\b(always|failure|cancelled)\(\)/);
  });
});

test.describe("image-build-needed.sh: docs only, measured from the last commit with images", () => {
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "build-needed-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
    git("init", "-q", "-b", "main");
    const commit = (file: string, body = String(Math.random())) => {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), body);
      git("add", "-A");
      git("commit", "-q", "-m", file);
      return git("rev-parse", "HEAD");
    };
    // The commits whose images "exist": a stub for the registry.
    const builtList = join(dir, "..", `${dir.split("/").pop()}.built`);
    writeFileSync(builtList, "");
    const checker = join(dir, "..", `${dir.split("/").pop()}.check`);
    writeFileSync(checker, `#!/bin/sh\ngrep -qx "$1" "${builtList}"\n`);
    chmodSync(checker, 0o755);
    const markBuilt = (...shas: string[]) => writeFileSync(builtList, shas.join("\n") + "\n");
    const decide = (sha: string, env: Record<string, string> = {}) => {
      const r = spawnSync(join(REPO, "scripts/ci/image-build-needed.sh"), [sha], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, IMAGES_BUILT_CMD: checker, ...env },
      });
      expect(r.status, r.stderr).toBe(0);
      return { out: r.stdout.trim(), why: r.stderr };
    };
    const done = () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(builtList, { force: true });
      rmSync(checker, { force: true });
    };
    return { commit, markBuilt, decide, done };
  }

  test("a docs push after a built code commit builds nothing", () => {
    const r = repo();
    try {
      r.commit("webapp/a.ts");
      const code = r.commit("webapp/b.ts");
      r.markBuilt(code);
      const docs = r.commit("docs/wiki/Home.md");
      expect(r.decide(docs).out).toBe("build=false");
    } finally { r.done(); }
  });

  test("a docs push after a code commit whose build never finished builds it", () => {
    // The bug: compared with the previous push, this said docs-only.
    const r = repo();
    try {
      const first = r.commit("webapp/a.ts");
      r.markBuilt(first);
      r.commit("webapp/b.ts"); // its run was cancelled: no images
      const docs = r.commit("CHANGELOG.md");
      const d = r.decide(docs);
      expect(d.out).toBe("build=true");
      expect(d.why).toContain("webapp/b.ts");
    } finally { r.done(); }
  });

  test("several docs commits in a row still compare with the last built code commit", () => {
    const r = repo();
    try {
      const code = r.commit("webapp/a.ts");
      r.markBuilt(code);
      r.commit("docs/one.md");
      r.commit("README.md");
      const last = r.commit("LICENSE");
      expect(r.decide(last).out).toBe("build=false");
    } finally { r.done(); }
  });

  test("a code push builds", () => {
    const r = repo();
    try {
      const first = r.commit("webapp/a.ts");
      r.markBuilt(first);
      expect(r.decide(r.commit("webapp/image/announce.mjs")).out).toBe("build=true");
    } finally { r.done(); }
  });

  test("no commit with images (the first run, a rewritten history, the registry down): build", () => {
    const r = repo();
    try {
      r.commit("webapp/a.ts");
      expect(r.decide(r.commit("docs/x.md")).out).toBe("build=true");
      // The very first commit has no parent at all.
      const solo = repo();
      try {
        expect(solo.decide(solo.commit("docs/x.md")).out).toBe("build=true");
      } finally { solo.done(); }
      // A built commit further back than the lookback does not count.
      const deep = repo();
      try {
        const code = deep.commit("webapp/a.ts");
        deep.markBuilt(code);
        deep.commit("docs/1.md");
        const head = deep.commit("docs/2.md");
        expect(deep.decide(head, { IMAGE_BUILD_LOOKBACK: "1" }).out).toBe("build=true");
        expect(deep.decide(head, { IMAGE_BUILD_LOOKBACK: "2" }).out).toBe("build=false");
      } finally { deep.done(); }
    } finally { r.done(); }
  });

  test("the commit itself having images does not make it its own base (a re-run builds)", () => {
    const r = repo();
    try {
      const first = r.commit("webapp/a.ts");
      const second = r.commit("webapp/b.ts");
      r.markBuilt(first, second);
      expect(r.decide(second).out).toBe("build=true");
    } finally { r.done(); }
  });
});

/* ------------------------------------------------------------ wiki */

test.describe("wiki-mirror.sh: the wiki mirrors docs/wiki", () => {
  function setup(pages: string[], wikiPages: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "wiki-mirror-"));
    const src = join(dir, "src");
    const dst = join(dir, "wiki");
    mkdirSync(join(src, "images"), { recursive: true });
    mkdirSync(join(dst, ".git"), { recursive: true });
    mkdirSync(join(dst, "images"), { recursive: true });
    for (const p of pages) writeFileSync(join(src, p), `source ${p}`);
    for (const p of wikiPages) writeFileSync(join(dst, p), `old ${p}`);
    const mirror = (env: Record<string, string> = {}) =>
      spawnSync(join(REPO, "scripts/ci/wiki-mirror.sh"), [src, dst], { encoding: "utf8", env: { ...process.env, ...env } });
    return { src, dst, mirror, done: () => rmSync(dir, { recursive: true, force: true }) };
  }

  test("a deleted or renamed page is removed; the others are published; README is not", () => {
    const t = setup(["Home.md", "_Sidebar.md", "New-Name.md", "README.md"], ["Home.md", "_Sidebar.md", "Old-Name.md", "Gone.md"]);
    try {
      writeFileSync(join(t.src, "images", "a.png"), "png");
      writeFileSync(join(t.dst, "images", "only-in-wiki.png"), "png");
      const r = t.mirror();
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(t.dst, "Home.md"), "utf8")).toBe("source Home.md");
      expect(existsSync(join(t.dst, "New-Name.md"))).toBe(true);
      expect(existsSync(join(t.dst, "Old-Name.md"))).toBe(false);
      expect(existsSync(join(t.dst, "Gone.md"))).toBe(false);
      expect(existsSync(join(t.dst, "README.md"))).toBe(false);
      expect(existsSync(join(t.dst, "images", "a.png"))).toBe(true);
      // Pictures are never pruned.
      expect(existsSync(join(t.dst, "images", "only-in-wiki.png"))).toBe(true);
      expect(existsSync(join(t.dst, ".git"))).toBe(true);
    } finally { t.done(); }
  });

  test("an empty source (no Home.md) changes nothing", () => {
    const t = setup([], ["Home.md", "A.md", "B.md"]);
    try {
      const r = t.mirror();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("no Home.md");
      for (const p of ["Home.md", "A.md", "B.md"]) expect(existsSync(join(t.dst, p))).toBe(true);
    } finally { t.done(); }
  });

  test("a sync that would remove more than half the pages changes nothing, unless allowed", () => {
    const t = setup(["Home.md"], ["Home.md", "A.md", "B.md", "C.md"]);
    try {
      const r = t.mirror();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("would remove 3 of the wiki's 4 pages");
      expect(existsSync(join(t.dst, "A.md"))).toBe(true);
      expect(readFileSync(join(t.dst, "Home.md"), "utf8")).toBe("old Home.md");
      expect(t.mirror({ WIKI_ALLOW_MASS_REMOVAL: "1" }).status).toBe(0);
      expect(existsSync(join(t.dst, "A.md"))).toBe(false);
    } finally { t.done(); }
  });

  test("not a clone: refused", () => {
    const t = setup(["Home.md"], []);
    try {
      rmSync(join(t.dst, ".git"), { recursive: true });
      expect(t.mirror().status).not.toBe(0);
    } finally { t.done(); }
  });

  test("the workflow runs it, and stages removals", () => {
    const wf = yaml.load(read(".github/workflows/wiki-sync.yml")) as Workflow;
    const steps = wf.jobs.publish.steps ?? [];
    expect(steps.find((s) => s.name === "Sync")?.run?.trim()).toBe("scripts/ci/wiki-mirror.sh docs/wiki wiki");
    expect(steps.find((s) => s.name === "Commit + push")?.run).toContain("git add -A");
  });
});
