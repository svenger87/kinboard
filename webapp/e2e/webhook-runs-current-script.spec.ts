import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";

/**
 * The auto-update webhook must run the script that is on disk now, not the
 * one that was there when its container started.
 *
 * It did not. hooks.yaml executed /scripts/kinboard-self-update.sh, which the
 * overlay bind-mounted as a single FILE:
 *
 *   - ./kinboard-self-update.sh:/scripts/kinboard-self-update.sh:ro
 *
 * A single-file bind mount is pinned to the inode that was at that path when
 * the container started. `git pull` replaces a file by writing a new one and
 * renaming it over the old — a new inode — so the container went on seeing
 * the old file indefinitely. Measured on a production host whose webhook had
 * been up since 2026-09-13:
 *
 *                     checkout (host)     /scripts in the container
 *   inode             41138306            24930952
 *   size              16531 bytes         7246 bytes
 *   date              17 Sep              5 Aug
 *   take_backup       present             absent
 *
 * and the update for v1.11.0-rc.2 ran without either of the pre-upgrade
 * backup's log lines, because the code that writes them had never been
 * loaded. The self-update excludes webhook and diun from its own recreate so
 * it does not kill itself, which means nothing ever refreshed that mount:
 * every change to the script since a host's webhook last started — the
 * pre-upgrade backup among them — had never run there.
 *
 * The same container mounts the whole project as a DIRECTORY at the same
 * path inside as out, and a directory mount does see replaced files. So the
 * hook runs the script through that, and hooks.yaml itself comes in as part
 * of a directory for the same reason.
 */

const hooks = readFileSync("docker/diun/hooks.yaml", "utf8");
const overlays = ["docker/docker-compose.diun.yml"];

test("the hook runs the script through the project directory mount", () => {
  const cmd = hooks.match(/execute-command:\s*(.+)/);
  expect(cmd, "could not find execute-command in hooks.yaml").toBeTruthy();
  expect(
    cmd![1],
    "the hook runs a single-file-mounted copy of the script, which stays at " +
      "whatever version was on disk when the webhook container started",
  ).toContain('getenv "PROJECT_DIR"');
  expect(cmd![1]).toContain("/webapp/docker/tiedenwerk-self-update.sh");
});

/**
 * The hook's id is in every install's own diun/diun.yml (the endpoint's
 * path), which no update changes: an install from before the rename calls
 * /hooks/kinboard-update, a new one /hooks/tiedenwerk-update (setup.sh). The
 * webhook answers both, the same way, until 2.0.
 */
test("the hook answers under its new id and its old one, identically", () => {
  const list = yaml.load(hooks) as Record<string, unknown>[];
  expect(list.map((h) => h.id)).toEqual(["tiedenwerk-update", "kinboard-update"]);
  const [current, old] = list.map(({ id: _id, ...rest }) => rest);
  expect(old).toEqual(current);
  expect(String(current["execute-command"])).toContain("/webapp/docker/tiedenwerk-self-update.sh");
});

test("the shipped diun.yml still calls the old id: every install has its own copy of it", () => {
  // Changing the file upstream would stop `git pull --ff-only` on every
  // install, whose copy setup.sh filled in with its secret.
  expect(readFileSync("docker/diun/diun.yml", "utf8")).toContain("endpoint: http://kinboard-webhook:9000/hooks/kinboard-update");
});

for (const file of overlays) {
  test(`${file} mounts neither the script nor hooks.yaml as a single file`, () => {
    const src = readFileSync(file, "utf8");
    expect(
      src,
      "the script is still bind-mounted as a single file — that copy never " +
        "updates, and anything pointed at it runs stale code",
    ).not.toMatch(/kinboard-self-update\.sh:\/scripts\//);
    expect(
      src,
      "hooks.yaml is still bind-mounted as a single file, so a change to the " +
        "hook definition never reaches a running webhook either",
    ).not.toMatch(/diun\/hooks\.yaml:\/etc\/webhook\/hooks\.yaml/);
  });
}
