import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { envFrom, envOf, envVar, expandEnvNames, forgetEnvNotices, legacyEnvWarning, resetLegacyEnvWarnings, USER_ENV_KEYS } from "../src/lib/env";
import { legacyImageKind, legacyImageNotice } from "../src/lib/image-name";

/**
 * The KINBOARD_* settings are TIEDENWERK_* now, and both work: the new name
 * wins, the old one is read when the new one is unset or empty, and the server
 * says so once per old name. Installs keep their .env; prod's sets KINBOARD_TAG
 * and KINBOARD_PROJECT_DIR, and Diun's self-update runs compose against it.
 *
 * No stack needed; the compose cases need the docker CLI.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

test.describe("envVar", () => {
  test.beforeEach(() => resetLegacyEnvWarnings());

  test("the new name wins over the old one, and nothing is logged", () => {
    const warnings: string[] = [];
    const env = { TIEDENWERK_DEMO_FAMILY_CODE: "NEW001", KINBOARD_DEMO_FAMILY_CODE: "OLD001" };
    expect(envVar("DEMO_FAMILY_CODE", env, (m) => warnings.push(m))).toBe("NEW001");
    expect(warnings).toEqual([]);
  });

  test("the images' own wiring under the old name is read without telling the household to rename it", () => {
    // What the 1.18 all-in-one image logged on every start: KINBOARD_AIO,
    // _DATA and _SCHEDULER come from its Dockerfile, not from anyone's .env.
    const warnings: string[] = [];
    const env = { KINBOARD_AIO: "1", KINBOARD_DATA: "/data", KINBOARD_SCHEDULER: "internal", KINBOARD_COMPOSE_REVISION: "3" };
    expect(envVar("AIO", env, (m) => warnings.push(m))).toBe("1");
    expect(envVar("DATA", env, (m) => warnings.push(m))).toBe("/data");
    expect(envVar("SCHEDULER", env, (m) => warnings.push(m))).toBe("internal");
    expect(envVar("COMPOSE_REVISION", env, (m) => warnings.push(m))).toBe("3");
    expect(warnings).toEqual([]);
  });

  test("the app announces the same settings as the shell scripts", () => {
    const sh = readFileSync(join(__dirname, "..", "docker", "env-names.sh"), "utf8");
    const listed = sh.match(/^TW_ENV_USER_KEYS="([^"]*)"/m)?.[1].split(/\s+/).filter(Boolean);
    expect(listed?.length).toBeGreaterThan(20);
    expect([...USER_ENV_KEYS]).toEqual(listed);
  });

  test("the old name still works, with one warning per name however often it is read", () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    const env = { KINBOARD_IMAGE_SEARCH: "off", KINBOARD_DEMO_FAMILY_CODE: "DEMO01" };
    for (let i = 0; i < 5; i++) expect(envVar("IMAGE_SEARCH", env, warn)).toBe("off");
    expect(envVar("DEMO_FAMILY_CODE", env, warn)).toBe("DEMO01");
    expect(envVar("DEMO_FAMILY_CODE", env, warn)).toBe("DEMO01");
    expect(warnings).toEqual([legacyEnvWarning("IMAGE_SEARCH"), legacyEnvWarning("DEMO_FAMILY_CODE")]);
    expect(warnings[0]).toContain("KINBOARD_IMAGE_SEARCH");
    expect(warnings[0]).toContain("TIEDENWERK_IMAGE_SEARCH");
    expect(warnings[0]).toContain("2.0");
  });

  test("an empty value counts as unset, as compose's ${VAR:-} does", () => {
    const warnings: string[] = [];
    // What our compose file passes when only the old name is in .env: the new
    // name, empty — next to an old name an overlay of the install's own set.
    const env = { TIEDENWERK_DEMO_FAMILY_CODE: "", KINBOARD_DEMO_FAMILY_CODE: "DEMO01" };
    expect(envVar("DEMO_FAMILY_CODE", env, (m) => warnings.push(m))).toBe("DEMO01");
    expect(warnings).toHaveLength(1);
    expect(envVar("DEMO_FAMILY_CODE", { TIEDENWERK_DEMO_FAMILY_CODE: "", KINBOARD_DEMO_FAMILY_CODE: "" })).toBeUndefined();
    expect(envVar("DEMO_FAMILY_CODE", {})).toBeUndefined();
  });

  test("the app reads its renamed settings through envVar, not process.env.KINBOARD_*", () => {
    for (const file of ["src/app/api/demo/route.ts", "src/lib/demo-news.ts", "src/lib/safe-image-search.ts", "e2e/whole-database.ts"]) {
      const text = read(file);
      expect(text, file).toContain("envVar(");
      expect(text, file).not.toMatch(/process\.env\.KINBOARD_/);
    }
  });
});

test.describe("the old-image note", () => {
  test("shows in a production server started without TIEDENWERK_IMAGE", () => {
    expect(legacyImageNotice({ NODE_ENV: "production" })).toBe(true);
    expect(legacyImageNotice({ NODE_ENV: "production", TIEDENWERK_IMAGE: "" })).toBe(true);
  });
  test("not with our compose file's TIEDENWERK_IMAGE, and never in next dev", () => {
    expect(legacyImageNotice({ NODE_ENV: "production", TIEDENWERK_IMAGE: "tiedenwerk" })).toBe(false);
    expect(legacyImageNotice({ NODE_ENV: "development" })).toBe(false);
  });
  test("our compose file sets it", () => {
    expect(read("docker/docker-compose.yml")).toMatch(/^\s+TIEDENWERK_IMAGE: tiedenwerk$/m);
  });
});

test.describe("compose with an old, a new and a mixed .env", () => {
  const hasCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;

  type Svc = { image?: string; environment?: Record<string, string>; working_dir?: string; volumes?: { source: string; target: string }[] };
  /** `docker compose config` on the base file plus the Diun overlay, with `env` as the whole .env. */
  function resolve(envText: string) {
    const dir = mkdtempSync(join(tmpdir(), "env-rename-"));
    try {
      const envFile = join(dir, "env");
      writeFileSync(envFile, envText);
      // The shell's environment beats --env-file in compose; keep both prefixes out.
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const k of Object.keys(env)) {
        if (/^(KINBOARD|TIEDENWERK)_/.test(k) || k === "COMPOSE_FILES") delete env[k];
      }
      const out = execFileSync(
        "docker",
        ["compose", "--env-file", envFile, "-f", "docker-compose.yml", "-f", "docker-compose.diun.yml", "config", "--format", "json"],
        { cwd: "docker", encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] },
      );
      return JSON.parse(out) as { services: Record<string, Svc> };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const base = () => read("docker/.env.example").replace(/^(TIEDENWERK|KINBOARD)_\w+=.*$/gm, "");
  const projectDir = (svc: Svc) => ({
    PROJECT_DIR: svc.environment?.PROJECT_DIR,
    working_dir: svc.working_dir,
    mount: svc.volumes?.find((v) => v.target === svc.working_dir)?.source,
  });

  test("an install from before the rename (prod's shape: KINBOARD_TAG, KINBOARD_PROJECT_DIR)", () => {
    test.skip(!hasCompose, "needs docker compose");
    const s = resolve(base() + "\nKINBOARD_TAG=next\nKINBOARD_PROJECT_DIR=/mnt/user/appdata/kinboard\nKINBOARD_DEMO_FAMILY_CODE=DEMO01\n").services;
    expect(s.webapp.image).toBe("ghcr.io/svenger87/tiedenwerk:next");
    expect(s.webapp.environment?.TIEDENWERK_DEMO_FAMILY_CODE).toBe("DEMO01");
    expect(projectDir(s.webhook)).toEqual({
      PROJECT_DIR: "/mnt/user/appdata/kinboard",
      working_dir: "/mnt/user/appdata/kinboard",
      mount: "/mnt/user/appdata/kinboard",
    });
  });

  test("a new install (TIEDENWERK_*)", () => {
    test.skip(!hasCompose, "needs docker compose");
    const s = resolve(base() + "\nTIEDENWERK_TAG=1.18.0\nTIEDENWERK_PROJECT_DIR=/opt/tiedenwerk\n").services;
    expect(s.webapp.image).toBe("ghcr.io/svenger87/tiedenwerk:1.18.0");
    expect(s.webapp.environment?.TIEDENWERK_DEMO_FAMILY_CODE).toBe("");
    expect(projectDir(s.webhook)).toEqual({ PROJECT_DIR: "/opt/tiedenwerk", working_dir: "/opt/tiedenwerk", mount: "/opt/tiedenwerk" });
  });

  test("a mixed one: the new name wins where both are set, the old fills in where only it is", () => {
    test.skip(!hasCompose, "needs docker compose");
    const s = resolve(
      base() + "\nKINBOARD_TAG=next\nTIEDENWERK_TAG=latest\nTIEDENWERK_PROJECT_DIR=\nKINBOARD_PROJECT_DIR=/srv/kb\nKINBOARD_DEMO_FAMILY_CODE=OLD001\nTIEDENWERK_DEMO_FAMILY_CODE=NEW001\n",
    ).services;
    expect(s.webapp.image).toBe("ghcr.io/svenger87/tiedenwerk:latest");
    expect(s.webapp.environment?.TIEDENWERK_DEMO_FAMILY_CODE).toBe("NEW001");
    expect(projectDir(s.webhook).PROJECT_DIR).toBe("/srv/kb");
  });

  test("neither: the stable channel", () => {
    test.skip(!hasCompose, "needs docker compose");
    const s = resolve(base() + "\nTIEDENWERK_PROJECT_DIR=/opt/t\n").services;
    expect(s.webapp.image).toBe("ghcr.io/svenger87/tiedenwerk:latest");
  });
});

test("new installs are written with the new names", () => {
  const example = read("docker/.env.example");
  for (const key of ["TIEDENWERK_PROJECT_DIR=", "TIEDENWERK_DEMO_FAMILY_CODE=", "# TIEDENWERK_TAG="]) {
    expect(example, key).toContain(key);
  }
  expect(example).not.toMatch(/^#?\s*KINBOARD_\w+=/m);
  const setup = read("../setup.sh");
  expect(setup).toContain("fill_secret TIEDENWERK_PROJECT_DIR");
  expect(setup).not.toContain("fill_secret KINBOARD_PROJECT_DIR");
});

/**
 * The central alias (sync with 1.18): every KINBOARD_<X> a reader asks for is
 * read as TIEDENWERK_<X> first, in the app (lib/env.ts) and in every shell
 * entry point (docker/env-names.sh), so the ~90 settings 1.18 brought need no
 * reader of their own.
 */
test.describe("env() reads the new name for every KINBOARD_ name it is asked for", () => {
  test.beforeEach(() => forgetEnvNotices());

  test("TIEDENWERK_X wins, KINBOARD_X fills in with one rename note, other old names after both", () => {
    const lines: string[] = [];
    const orig = console.info;
    console.info = (m: string) => lines.push(m);
    try {
      expect(envFrom({ TIEDENWERK_TAG: "n", KINBOARD_TAG: "o" }, "KINBOARD_TAG")).toBe("n");
      expect(envFrom({ KINBOARD_TAG: "o" }, "KINBOARD_TAG")).toBe("o");
      expect(envFrom({ KINBOARD_TAG: "o" }, "TIEDENWERK_TAG")).toBe("o");
      expect(envFrom({ TIEDENWERK_TAG: "", KINBOARD_TAG: "o" }, "KINBOARD_TAG")).toBe("o");
      // An older name of another family comes after the pair.
      expect(envFrom({ OTHER_X: "s", TIEDENWERK_X: "t" }, "KINBOARD_X", "OTHER_X")).toBe("t");
      expect(envFrom({ OTHER_X: "s", KINBOARD_X: "k" }, "KINBOARD_X", "OTHER_X")).toBe("k");
      expect(envFrom({ OTHER_X: "s" }, "KINBOARD_X", "OTHER_X")).toBe("s");
    } finally {
      console.info = orig;
    }
    expect(lines.filter((l) => l.includes("KINBOARD_TAG is the old name for TIEDENWERK_TAG"))).toHaveLength(1);
  });

  test("the pair, in order, for any prefixed name", () => {
    expect(expandEnvNames(["KINBOARD_A", "SUPABASE_A", "TIEDENWERK_B"])).toEqual(["TIEDENWERK_A", "KINBOARD_A", "SUPABASE_A", "TIEDENWERK_B", "KINBOARD_B"]);
    expect(envOf({ TIEDENWERK_AIO: "1" }, "KINBOARD_AIO")).toBe("1");
  });

  test("nothing in the app reads process.env.KINBOARD_* past env()", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs)$/.test(name) && !path.endsWith(join("lib", "env.ts"))) {
          readFileSync(path, "utf8").split("\n").forEach((line, i) => {
            const direct = /process\.env(\.|\[["'])KINBOARD_([A-Z0-9_]+)/.exec(line);
            // instrumentation.ts loads in edge too and names both inline.
            if (direct && !line.includes(`TIEDENWERK_${direct[2]}`)) hits.push(`${relative(process.cwd(), path)}:${i + 1}: ${line.trim()}`);
          });
        }
      }
    };
    walk(join(process.cwd(), "src"));
    expect(hits).toEqual([]);
  });

  test("the all-in-one image gets its own note, never the compose-file one, and the marker ends it", () => {
    expect(legacyImageKind({ NODE_ENV: "production", KINBOARD_AIO: "1" })).toBe("aio");
    expect(legacyImageKind({ NODE_ENV: "production", TIEDENWERK_AIO: "1" })).toBe("aio");
    expect(legacyImageKind({ NODE_ENV: "production" })).toBe("compose");
    expect(legacyImageKind({ NODE_ENV: "production", KINBOARD_AIO: "1", TIEDENWERK_IMAGE: "tiedenwerk" })).toBeNull();
    expect(legacyImageKind({ NODE_ENV: "development", KINBOARD_AIO: "1" })).toBeNull();
  });
});

test.describe("env-names.sh, the shell side", () => {
  const helper = join(process.cwd(), "docker", "env-names.sh");
  const sh = (script: string, env: Record<string, string> = {}) => {
    const clean: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: "test" };
    const r = spawnSync("sh", ["-eu", "-c", `. "${helper}"; ${script}`], { encoding: "utf8", env: { ...clean, ...env } });
    return { out: r.stdout.trim(), err: r.stderr.trim(), status: r.status };
  };

  test("a set TIEDENWERK_X is copied over KINBOARD_X; an old one alone is copied to the new name and noted, names only", () => {
    const r = sh('tw_env_alias; echo "$KINBOARD_TAG|$KINBOARD_PROJECT_DIR|${TIEDENWERK_PROJECT_DIR:-unset}|$KINBOARD_RIG|$TIEDENWERK_TAG"; sh -c \'echo "$TIEDENWERK_PROJECT_DIR"\' >&2; tw_env_note_legacy', {
      TIEDENWERK_TAG: "next", KINBOARD_TAG: "latest", KINBOARD_PROJECT_DIR: "/old", KINBOARD_RIG: "1", KINBOARD_POSTGRES_PASSWORD: "pw-value",
    });
    expect(r.status).toBe(0);
    // An .env with only the old names: everything after the alias reads the
    // new name, and a child process gets it too (until 2.0).
    expect(r.out).toBe("next|/old|/old|1|next");
    expect(r.err.split("\n")[0]).toBe("/old");
    // User-facing names are noted, the rigs' wiring is not, and no value is.
    expect(r.err).toContain("KINBOARD_PROJECT_DIR is the old name for TIEDENWERK_PROJECT_DIR");
    expect(r.err).toContain("KINBOARD_POSTGRES_PASSWORD is the old name");
    expect(r.err).not.toContain("KINBOARD_RIG");
    expect(r.err).not.toContain("pw-value");
  });

  test("an empty new name does not shadow the old one; tw_env_set sets both", () => {
    expect(sh('tw_env_alias; echo "$KINBOARD_TAG/$TIEDENWERK_TAG"', { TIEDENWERK_TAG: "", KINBOARD_TAG: "next" }).out).toBe("next/next");
    expect(sh('KINBOARD_RIG=1; TIEDENWERK_TAG=; KINBOARD_TAG=old; tw_env_pick TAG RIG; echo "$TIEDENWERK_TAG/$TIEDENWERK_RIG"').out).toBe("old/1");
    expect(sh('tw_env_set WEBHOOK_TAG latest; sh -c \'echo "$TIEDENWERK_WEBHOOK_TAG/$KINBOARD_WEBHOOK_TAG"\'').out).toBe("latest/latest");
  });

  test("a .env value: the new name's line first", () => {
    const dir = mkdtempSync(join(tmpdir(), "env-names-"));
    try {
      const f = join(dir, ".env");
      writeFileSync(f, 'KINBOARD_TAG="old"\nTIEDENWERK_TAG=\nKINBOARD_BACKUP_DIR=/o\nTIEDENWERK_BACKUP_DIR=/n\nOTHER=z\n');
      expect(sh(`echo "$(tw_env_file_value '${f}' KINBOARD_TAG) $(tw_env_file_value '${f}' KINBOARD_BACKUP_DIR) $(tw_env_file_value '${f}' OTHER)"`).out).toBe("old /n z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every shell entry point sources it, and every image carries it", () => {
    const sources: [string, string][] = [
      ["docker/start.sh", ". ./env-names.sh"],
      ["docker/tiedenwerk-self-update.sh", '/env-names.sh"'],
      ["docker/tiedenwerk-updater.sh", '/env-names.sh"'],
      ["docker/move-to-aio.sh", '/env-names.sh"'],
      ["image/webapp-entrypoint.sh", '. "${TW_ENV_NAMES:-/usr/local/lib/env-names.sh}"'],
      ["image/aio/rootfs/usr/local/lib/tiedenwerk-aio/common.sh", '. "${TW_ENV_NAMES:-/usr/local/lib/env-names.sh}"'],
      ["image/tiedenwerk-backup.sh", '. "${TW_ENV_NAMES:-/usr/local/lib/env-names.sh}"'],
      ["image/tiedenwerk-db-init.sh", '. "${TW_ENV_NAMES:-/usr/local/lib/env-names.sh}"'],
    ];
    for (const [file, line] of sources) expect(read(file), file).toContain(line);
    expect(read("image/Dockerfile")).toContain("COPY docker/env-names.sh /usr/local/lib/env-names.sh");
    expect(read("docker/Dockerfile.webhook")).toContain("COPY env-names.sh /usr/local/bin/env-names.sh");
  });

  test("every KINBOARD_ variable a compose file reads is read as TIEDENWERK_ first", () => {
    const files = ["../compose.yml", ...readdirSync(join(process.cwd(), "docker")).filter((f) => /^docker-compose.*\.yml$/.test(f)).map((f) => `docker/${f}`)];
    const bare: string[] = [];
    for (const file of files) {
      read(file).split("\n").forEach((line, i) => {
        if (/^\s*#/.test(line)) return;
        for (const m of line.matchAll(/\$\{KINBOARD_([A-Z0-9_]+)/g)) {
          // compose.yml's old volumes (the one-time move, until 2.0) read
          // the old folder variable alone: they are the old install's.
          if (/_DIR$/.test(m[1]) && line.includes(`\${KINBOARD_${m[1]}:-kinboard-`) && line.includes(":/tiedenwerk-legacy/")) continue;
          if (!line.includes(`\${TIEDENWERK_${m[1]}:-\${KINBOARD_${m[1]}`)) bare.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(bare).toEqual([]);
  });
});
