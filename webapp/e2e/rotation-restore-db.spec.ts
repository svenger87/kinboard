import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import {
  acquireWholeDatabase,
  releaseWholeDatabase,
  dbContainer,
  SKIP_WITHOUT_DATABASE,
} from "./whole-database";

/**
 * migrations/113_rotation_restore.sql against a real database: a person put
 * in the recycle bin drops out of every chore rotation (066's
 * people_leave_rotations, unchanged), and restoring them puts them back where
 * they stood. Before 113 the restore did nothing, so a person restored from
 * the bin had silently lost every rotation they were in.
 */

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { encoding: "utf8", input: sql },
  ).trim();
}

// Applied once per worker, and twice: every migration must survive a re-run.
// A stack has already applied it at boot.
let migrated = false;
function applyMigration(): void {
  if (migrated) return;
  for (let run = 0; run < 2; run++) {
    for (let attempt = 1; ; attempt++) {
      try {
        execFileSync("bash", ["-c",
          `docker exec -i ${dbContainer()} psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < webapp/docker/migrations/113_rotation_restore.sql`],
          { cwd: process.cwd().replace(/\/webapp$/, ""), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        break;
      } catch (err) {
        if (attempt >= 3 || !String((err as Error).message).includes("deadlock detected")) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
    }
  }
  migrated = true;
}

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
test.beforeEach(acquireWholeDatabase);
test.afterEach(releaseWholeDatabase);

const families: string[] = [];
interface Family { id: string; a: string; b: string; c: string }

function makeFamily(): Family {
  applyMigration();
  const id = psql(`INSERT INTO families (name, join_code) VALUES ('rotation-restore-test', 'RR' || upper(substr(md5(random()::text), 1, 8))) RETURNING id;`);
  families.push(id);
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${id}', 'timezone', '"UTC"');`);
  const person = (name: string) =>
    psql(`INSERT INTO people (family_id, name, color, is_child) VALUES ('${id}', '${name}', '#123456', true) RETURNING id;`);
  return { id, a: person("A"), b: person("B"), c: person("C") };
}

test.afterAll(async () => {
  await acquireWholeDatabase();
  try {
    for (const id of families) {
      psql(`BEGIN; SELECT set_config('kinboard.hard_delete', 'on', true); DELETE FROM families WHERE id = '${id}'; COMMIT;`);
    }
  } finally {
    releaseWholeDatabase();
  }
});

/** The rotation by name: "A,B,C", or "" when the task does not rotate. */
const rotation = (todo: string) =>
  psql(`SELECT coalesce(string_agg((SELECT name FROM people WHERE id = r.id), ',' ORDER BY r.ord), '')
          FROM todos t LEFT JOIN LATERAL unnest(t.rotation_person_ids) WITH ORDINALITY AS r(id, ord) ON true
         WHERE t.id = '${todo}';`);
const bin = (person: string) => psql(`DELETE FROM people WHERE id = '${person}';`);
// What the recycle bin's restore does (app/api/recycle-bin/route.ts).
const restore = (person: string) => psql(`UPDATE people SET deleted_at = NULL WHERE id = '${person}';`);
const remembered = (person: string) =>
  psql(`SELECT count(*) FROM tiedenwerk.todo_rotation_leaves WHERE person_id = '${person}';`);
const rota = (f: Family, ids: string[], title = "Dishes") =>
  psql(`INSERT INTO todos (family_id, title, recurrence, rotation_person_ids)
    VALUES ('${f.id}', '${title}', 'daily', ARRAY[${ids.map((i) => `'${i}'`).join(",")}]::uuid[]) RETURNING id;`);

test("a person restored from the bin is back in the rotation, where they stood", () => {
  const f = makeFamily();
  const todo = rota(f, [f.a, f.b, f.c]);
  bin(f.b);
  expect(rotation(todo)).toBe("A,C");
  expect(remembered(f.b)).toBe("1");
  restore(f.b);
  expect(rotation(todo)).toBe("A,B,C");
  expect(remembered(f.b)).toBe("0");
  // And they take turns again.
  expect(psql(`SELECT count(*) FROM todos t, generate_series(1, 3) AS d
    WHERE t.id = '${todo}' AND todo_turn_person(t, (now() AT TIME ZONE 'UTC')::date + d) = '${f.b}';`)).toBe("1");
});

test("every rotation they were in, and none they were not", () => {
  const f = makeFamily();
  const one = rota(f, [f.b, f.a], "Bins");
  const two = rota(f, [f.c, f.a, f.b], "Walk");
  const other = rota(f, [f.a, f.c], "Plants");
  bin(f.b);
  expect([rotation(one), rotation(two), rotation(other)]).toEqual(["A", "C,A", "A,C"]);
  restore(f.b);
  expect([rotation(one), rotation(two), rotation(other)]).toEqual(["B,A", "C,A,B", "A,C"]);
});

test("a rotation edited while they were in the bin takes them back at their place, or at its end", () => {
  const f = makeFamily();
  const todo = rota(f, [f.a, f.b, f.c]);
  bin(f.b);
  psql(`UPDATE todos SET rotation_person_ids = ARRAY['${f.c}', '${f.a}']::uuid[] WHERE id = '${todo}';`);
  restore(f.b);
  expect(rotation(todo)).toBe("C,B,A");

  const last = rota(f, [f.a, f.c, f.b], "Laundry");
  bin(f.b);
  psql(`UPDATE todos SET rotation_person_ids = ARRAY['${f.a}']::uuid[] WHERE id = '${last}';`);
  restore(f.b);
  expect(rotation(last)).toBe("A,B");
});

test("a rotation they were alone in comes back, unless the family switched turns off meanwhile", () => {
  const f = makeFamily();
  const alone = rota(f, [f.a], "Hamster");
  bin(f.a);
  expect(rotation(alone)).toBe("");
  restore(f.a);
  expect(rotation(alone)).toBe("A");

  const off = rota(f, [f.a, f.b], "Car");
  bin(f.a);
  expect(rotation(off)).toBe("B");
  psql(`UPDATE todos SET rotation_person_ids = NULL WHERE id = '${off}';`);
  restore(f.a);
  expect(rotation(off)).toBe("");
});

test("a task that is itself in the bin gets them back too, so restoring it later finds them", () => {
  const f = makeFamily();
  const todo = rota(f, [f.a, f.b]);
  bin(f.b);
  psql(`DELETE FROM todos WHERE id = '${todo}';`);
  restore(f.b);
  expect(rotation(todo)).toBe("A,B");
  psql(`UPDATE todos SET deleted_at = NULL WHERE id = '${todo}';`);
  expect(rotation(todo)).toBe("A,B");
});

test("purging the person from the bin takes what was remembered with them", () => {
  const f = makeFamily();
  rota(f, [f.a, f.b]);
  bin(f.b);
  expect(remembered(f.b)).toBe("1");
  psql(`SELECT purge_deleted('people', '${f.b}');`);
  expect(remembered(f.b)).toBe("0");
});

test("the browser cannot read what was remembered", () => {
  applyMigration();
  expect(psql(`SELECT has_table_privilege('authenticated', 'tiedenwerk.todo_rotation_leaves', 'SELECT')`)).toBe("f");
  expect(psql(`SELECT has_table_privilege('anon', 'tiedenwerk.todo_rotation_leaves', 'SELECT')`)).toBe("f");
});
