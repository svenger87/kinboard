import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import yaml from "js-yaml";

/**
 * ci.yml runs the all-in-one image test (scripts/rigs/test-aio.sh, about 25
 * minutes) only when a pull request changes something on its `guarded=` list.
 * The list was written by hand and missed seven files that are copied into the
 * image — secrets-store.mjs, cron-call.sh, the scheduled-backup script,
 * storage-api-move.sh, announce.mjs, the volume-move script and env-names.sh —
 * so a change to any of them merged without the image ever starting.
 *
 * Now the list guards all of webapp/image/, and this reads every COPY of the
 * image's final stage (and of the all-in-one Dockerfile) and fails when one is
 * not covered. The builder stage's `COPY . .` is the app's source, which is
 * compiled, not copied in as it is: it is tested by the build and e2e jobs.
 */

const REPO = resolve(__dirname, "../..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

type Step = { id?: string; run?: string };
type Workflow = { jobs: Record<string, { steps?: Step[] }> };

function guardedList(ciYaml: string): string[] {
  const wf = yaml.load(ciYaml) as Workflow;
  const run = wf.jobs["aio-decide"].steps?.find((s) => s.id === "decide")?.run ?? "";
  const m = run.match(/^\s*guarded="([^"]*)"/m);
  if (!m) throw new Error("no guarded= list in aio-decide");
  return m[1].split(/\s+/).filter(Boolean);
}

/**
 * The sources of every COPY without --from in the given stages, as paths from
 * the repository root. `context` is the build context's path; `finalOnly`
 * limits it to the last stage (what ends up in the image as it is).
 */
function copySources(dockerfile: string, context: string, finalOnly: boolean): string[] {
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  const fromIdx = lines.map((l, i) => (/^\s*FROM\s/i.test(l) ? i : -1)).filter((i) => i >= 0);
  const start = finalOnly ? fromIdx[fromIdx.length - 1] : 0;
  const out: string[] = [];
  for (const line of lines.slice(start)) {
    const m = line.match(/^\s*(COPY|ADD)\s+(.*)$/i);
    if (!m) continue;
    const words = m[2].trim().split(/\s+/);
    if (words.some((w) => w.startsWith("--from="))) continue;
    const args = words.filter((w) => !w.startsWith("--"));
    for (const src of args.slice(0, -1)) out.push(`${context}/${src.replace(/^\.\//, "")}`);
  }
  return out;
}

/** The sources no entry of `guarded` covers (the workflow's `case "$f" in "$p"*` is a prefix match). */
function uncovered(guarded: string[], sources: string[]): string[] {
  return sources.filter((src) => !guarded.some((p) => src.startsWith(p)));
}

const webappSources = () => copySources(read("webapp/image/Dockerfile"), "webapp", true);
const aioSources = () => copySources(read("webapp/image/aio/Dockerfile"), "webapp/image/aio", false);

test("the Dockerfiles' COPY lines are read (so the check below is not vacuous)", () => {
  const sources = webappSources();
  for (const f of [
    "webapp/image/secrets-store.mjs",
    "webapp/image/cron-call.sh",
    "webapp/image/announce.mjs",
    "webapp/image/tiedenwerk-volume-move.sh",
    "webapp/docker/env-names.sh",
    "webapp/docker/migrations/",
  ]) {
    expect(sources).toContain(f);
  }
  expect(sources).not.toContain("webapp/.");
  expect(aioSources()).toContain("webapp/image/aio/rootfs/");
});

test("every file copied into the image triggers the all-in-one image test", () => {
  const guarded = guardedList(read(".github/workflows/ci.yml"));
  expect(uncovered(guarded, [...webappSources(), ...aioSources()])).toEqual([]);
});

test("red: a file of the image left off the trigger list is reported", () => {
  const guarded = guardedList(read(".github/workflows/ci.yml")).filter((p) => p !== "webapp/docker/env-names.sh");
  expect(uncovered(guarded, webappSources())).toEqual(["webapp/docker/env-names.sh"]);
  // The list as it was before: seven files of the image not on it.
  const before = [
    "webapp/image/aio/", "webapp/image/tiedenwerk-transfer.mjs", "webapp/image/tiedenwerk-backup.sh",
    "webapp/image/webapp-entrypoint.sh", "webapp/docker/migrate.sh", "webapp/image/tiedenwerk-init.mjs",
    "webapp/image/image-env.mjs", "webapp/image/tiedenwerk-db-init.sh", "webapp/image/stock-postgres-bootstrap.sql",
    "webapp/docker/init.sql", "webapp/docker/migrations/", "webapp/image/Dockerfile",
  ];
  expect(uncovered(before, webappSources()).sort()).toEqual([
    "webapp/docker/env-names.sh",
    "webapp/image/announce.mjs",
    "webapp/image/cron-call.sh",
    "webapp/image/secrets-store.mjs",
    "webapp/image/storage-api-move.sh",
    "webapp/image/tiedenwerk-scheduled-backup.mjs",
    "webapp/image/tiedenwerk-volume-move.sh",
  ]);
});
