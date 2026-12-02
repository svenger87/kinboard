import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { browserWriteGrants, codeOnly } from "./source-helpers";

/**
 * Every family-scoped table must be in `direct_tables`.
 *
 * That array is the whole of row-level security here, it is maintained by
 * hand, and a table missing from it is not an error — it simply has no policy,
 * and the anon key reads every family's rows through Kong. It has happened.
 *
 * Reads the migrations rather than the database, because the thing that is
 * wrong in that failure is the SQL, and because a guard that needs a running
 * stack is one that gets skipped.
 */

const DOCKER = join(__dirname, "..", "docker");

/** Tables created with a `family_id` column, across every migration. */
function familyScopedTables(): Set<string> {
  const found = new Set<string>();
  for (const file of [...readdirSync(DOCKER), ...readdirSync(join(DOCKER, "migrations")).map((f) => `migrations/${f}`)].filter((f) => f.endsWith(".sql"))) {
    const sql = codeOnly(readFileSync(join(DOCKER, file), "utf8"), { sql: true });
    for (const m of sql.matchAll(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_]+)\s*\(([\s\S]*?)\n\s*\);/gi,
    )) {
      if (/\bfamily_id\b/.test(m[2])) found.add(m[1]);
    }
  }
  return found;
}

function directTables(): Set<string> {
  const sql = codeOnly(
    readFileSync(join(DOCKER, "migrations/049_row_level_security.sql"), "utf8"),
    { sql: true },
  );
  const arr = /direct_tables\s+TEXT\[\]\s*:=\s*ARRAY\[([\s\S]*?)\]/.exec(sql);
  if (!arr) throw new Error("could not find direct_tables");
  return new Set([...arr[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
}

test("every family-scoped table is under row-level security", () => {
  const scoped = familyScopedTables();
  // Guard the guard: a regex that stopped matching would make this vacuous.
  expect(scoped.size).toBeGreaterThan(15);

  const direct = directTables();
  expect(direct.size).toBeGreaterThan(15);

  // Tables reached through a parent row get their policy written out longhand
  // further down that file rather than via the array.
  const viaParent = new Set([
    "events", "todos", "meal_plan_entries", "recipe_ingredients",
    "pocket_money_transactions", "pocket_money_goals",
  ]);

  // Tables covered outside migrations/049_row_level_security.sql entirely,
  // by files that sort after it (`zzy`) and so were never candidates for the
  // array. Each is verified, not assumed:
  //
  // - context_rules / attention_items: their own RLS + a `_family_scope`
  //   policy, in migrations/050_attention.sql — "ALTER TABLE public.context_rules
  //   ENABLE ROW LEVEL SECURITY;" / "CREATE POLICY context_rules_family_scope
  //   ON public.context_rules ... USING (family_id = public.current_family_id())"
  //   and the same pair for attention_items. The DROP-old-policies loop in
  //   migrations/049_row_level_security.sql excludes anything named
  //   `%_family_scope`, so it can't undo this even though this migration
  //   sorts after that one.
  // - integration_tokens / integration_clients: no RLS at all, but stronger —
  //   "REVOKE ALL ON TABLE public.integration_tokens FROM anon;" (and
  //   `authenticated`) in migrations/021_integration_tokens.sql, GRANT only to
  //   service_role. PostgREST has no privilege to touch the table, so there
  //   is no row to leak regardless of policy.
  // - integration_idempotency / domain_events: the same REVOKE-from-anon /
  //   REVOKE-from-authenticated / GRANT-to-service_role-only shape, in
  //   migrations/054_integration_idempotency.sql and
  //   migrations/053_domain_events.sql respectively.
  // - todo_point_awards: its own RLS + todo_point_awards_family_read policy
  //   in migrations/057_todo_points.sql, which runs after the central RLS
  //   migration and scopes reads to public.current_family_id().
  // - oauth_authorization_requests: no RLS, REVOKE-from-anon/authenticated and
  //   GRANT-to-service_role-only in migrations/027_oauth_mcp.sql, like
  //   integration_tokens above.
  // - assistant_action_requests: its own RLS + a family-scoped SELECT-only
  //   policy, REVOKE ALL from anon/authenticated and only SELECT given back to
  //   authenticated (realtime needs it), in
  //   migrations/058_assistant_actions.sql — verified below. A screen's token
  //   must never be able to UPDATE a request into "approved" past the PIN.
  // - kept_images: RLS on with no policy, and REVOKE ALL from PUBLIC, anon and
  //   authenticated in migrations/093_kept_images.sql: only the service role
  //   reaches it. recipe-image-keep.spec.ts pins those statements.
  // - birthday_contact_tombstones: the same, in migrations/103_birthday_contact_source.sql;
  //   birthday-contact-source-db.spec.ts checks the browser roles get nothing.
  // - ledger_sync_mirror, shopping_sync_items, integration_sync_runs: the
  //   full-state syncs' pairings and audit, in
  //   migrations/107_integration_sync.sql. RLS on with a family policy,
  //   nothing for anon or authenticated: only the sync functions, on the
  //   service role, reach them. Verified below; rls-matrix.spec.ts lists
  //   them as SERVER_ONLY on a real database.
  const coveredElsewhere = new Set([
    "kept_images",
    "birthday_contact_tombstones",
    "ledger_sync_mirror", "shopping_sync_items", "integration_sync_runs",
    "context_rules", "attention_items",
    "integration_tokens", "integration_clients",
    "integration_idempotency", "domain_events",
    "todo_point_awards",
    "oauth_authorization_requests",
    "assistant_action_requests",
    "todo_occurrences", "todo_events",
    "point_rewards", "point_redemptions",
    "creatures",
    "point_purchases",
    "bring_removals",
    "event_series",
    "layouts",
    "device_notifications",
  ]);

  // - event_series: repeating events in local calendars. Its own RLS + a
  //   family-scoped SELECT-only policy, REVOKE ALL from anon/authenticated and
  //   only SELECT given back, in migrations/082_event_series.sql.
  //   Every write is the service role's, in the routes under
  //   /api/calendar/series and the nightly extend-event-series job.
  const seriesSql = codeOnly(readFileSync(join(DOCKER, "migrations/082_event_series.sql"), "utf8"), { sql: true });
  expect(seriesSql).toMatch(/ALTER TABLE public\.event_series ENABLE ROW LEVEL SECURITY;/i);
  expect(seriesSql).toMatch(/CREATE POLICY event_series_family_read ON public\.event_series\s+FOR SELECT USING \(family_id = public\.current_family_id\(\)\);/i);
  expect(seriesSql).toMatch(/REVOKE ALL ON TABLE public\.event_series FROM anon;/i);
  expect(seriesSql).toMatch(/REVOKE ALL ON TABLE public\.event_series FROM authenticated;/i);
  expect(browserWriteGrants(seriesSql, "event_series")).toEqual([]);

  // - layouts: the family's named screen layouts. Its own RLS + a
  //   family-scoped SELECT-only policy, REVOKE ALL from anon/authenticated and
  //   only SELECT given back, in migrations/086_layouts.sql. Every write is
  //   the service role's.
  const layoutsSql = codeOnly(readFileSync(join(DOCKER, "migrations/086_layouts.sql"), "utf8"), { sql: true });
  expect(layoutsSql).toMatch(/ALTER TABLE public\.layouts ENABLE ROW LEVEL SECURITY;/i);
  expect(layoutsSql).toMatch(/CREATE POLICY layouts_family_read ON public\.layouts\s+FOR SELECT USING \(family_id = public\.current_family_id\(\)\);/i);
  expect(layoutsSql).toMatch(/REVOKE ALL ON TABLE public\.layouts FROM anon;/i);
  expect(layoutsSql).toMatch(/REVOKE ALL ON TABLE public\.layouts FROM authenticated;/i);
  expect(browserWriteGrants(layoutsSql, "layouts")).toEqual([]);

  // - device_notifications (RFC-026): what each device was sent. Its own
  //   RLS keyed on the family AND the device in the token, REVOKE ALL from
  //   anon/authenticated, SELECT and UPDATE of read_at alone given back, in
  //   migrations/104_device_notifications.sql. Every row is written by the
  //   server; notification-area-db.spec.ts proves the policy on a database.
  const areaSql = codeOnly(readFileSync(join(DOCKER, "migrations/104_device_notifications.sql"), "utf8"), { sql: true });
  expect(areaSql).toMatch(/ALTER TABLE public\.device_notifications ENABLE ROW LEVEL SECURITY;/i);
  expect(areaSql).toMatch(/CREATE POLICY device_notifications_own_read ON public\.device_notifications\s+FOR SELECT USING \(family_id = public\.current_family_id\(\) AND device_id = public\.current_device_id\(\)\);/i);
  expect(areaSql).toMatch(/REVOKE ALL ON TABLE public\.device_notifications FROM anon;/i);
  expect(areaSql).toMatch(/REVOKE ALL ON TABLE public\.device_notifications FROM authenticated;/i);
  expect(browserWriteGrants(areaSql, "device_notifications")).toEqual([
    "GRANT UPDATE (read_at) ON TABLE public.device_notifications TO authenticated;",
  ]);

  // - The full-state syncs' tables (migrations/107_integration_sync.sql):
  //   RLS and a family policy on each, every privilege taken from both
  //   browser roles in one loop over the three, and no browser grant.
  const syncSql = codeOnly(readFileSync(join(DOCKER, "migrations/107_integration_sync.sql"), "utf8"), { sql: true });
  const syncTables = ["ledger_sync_mirror", "shopping_sync_items", "integration_sync_runs"];
  for (const table of syncTables) {
    expect(syncSql).toMatch(new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`, "i"));
    expect(syncSql).toMatch(new RegExp(`CREATE POLICY ${table}_family_scope ON public\\.${table}\\s+USING \\(family_id = public\\.current_family_id\\(\\)\\)`, "i"));
    expect(syncSql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM PUBLIC;`, "i"));
    expect(browserWriteGrants(syncSql, table)).toEqual([]);
  }
  expect(syncSql).toMatch(/FOREACH t IN ARRAY ARRAY\['ledger_sync_mirror', 'shopping_sync_items', 'integration_sync_runs'\] LOOP/);
  expect(syncSql).toMatch(/REVOKE ALL ON TABLE public\.%I FROM anon/);
  expect(syncSql).toMatch(/REVOKE ALL ON TABLE public\.%I FROM authenticated/);
  expect(syncSql).not.toMatch(/GRANT[^;]*\b(anon|authenticated)\b/i);

  // - bring_removals (#407): what the Bring! sync still has to take off the
  //   Bring! list. RLS on with no policy, REVOKE ALL from anon/authenticated
  //   and GRANT to service_role only, in migrations/005_bring_pull_sync.sql: only
  //   the sync reads it, and the trigger that writes it runs as its owner.
  const bringSql = codeOnly(readFileSync(join(DOCKER, "migrations/005_bring_pull_sync.sql"), "utf8"), { sql: true });
  expect(bringSql).toMatch(/ALTER TABLE public\.bring_removals ENABLE ROW LEVEL SECURITY;/i);
  expect(bringSql).toMatch(/REVOKE ALL ON TABLE public\.bring_removals FROM anon;/i);
  expect(bringSql).toMatch(/REVOKE ALL ON TABLE public\.bring_removals FROM authenticated;/i);
  expect(bringSql).toMatch(/GRANT ALL ON TABLE public\.bring_removals TO service_role;/i);
  expect(bringSql).not.toMatch(/CREATE POLICY[^;]*bring_removals/i);
  expect(browserWriteGrants(bringSql, "bring_removals")).toEqual([]);

  // - todo_occurrences / todo_events (#341): their own RLS + a family-scoped
  //   SELECT-only policy, REVOKE ALL from anon/authenticated and only SELECT
  //   given back, in migrations/066_todo_turns.sql. Every write is a
  //   trigger's, run as its owner: a screen must not write itself a history.
  const turnsSql = codeOnly(
    readFileSync(join(DOCKER, "migrations/066_todo_turns.sql"), "utf8"),
    { sql: true },
  );
  for (const table of ["todo_occurrences", "todo_events"]) {
    expect(turnsSql).toMatch(new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`, "i"));
    expect(turnsSql).toMatch(new RegExp(`CREATE POLICY ${table}_family_read ON public\\.${table}\\s+FOR SELECT USING \\(family_id = public\\.current_family_id\\(\\)\\);`, "i"));
    expect(turnsSql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM authenticated;`, "i"));
    expect(browserWriteGrants(turnsSql, table), table).toEqual([]);
  }
  expect("migrations/066_todo_turns.sql" > "migrations/049_row_level_security.sql").toBe(true);

  // - point_rewards / point_redemptions (#349): their own RLS + a
  //   family-scoped SELECT-only policy, REVOKE ALL from anon/authenticated and
  //   only SELECT given back, in migrations/070_point_rewards.sql. Every
  //   write goes through a server route on the service role: a child's screen
  //   must not be able to approve its own reward.
  const rewardsSql = codeOnly(
    readFileSync(join(DOCKER, "migrations/070_point_rewards.sql"), "utf8"),
    { sql: true },
  );
  for (const table of ["point_rewards", "point_redemptions"]) {
    expect(rewardsSql).toMatch(new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`, "i"));
    expect(rewardsSql).toMatch(new RegExp(`CREATE POLICY ${table}_family_read ON public\\.${table}\\s+FOR SELECT USING \\(family_id = public\\.current_family_id\\(\\)\\);`, "i"));
    expect(rewardsSql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM authenticated;`, "i"));
    expect(browserWriteGrants(rewardsSql, table), table).toEqual([]);
  }
  expect("migrations/070_point_rewards.sql" > "migrations/049_row_level_security.sql").toBe(true);

  // - creatures (RFC-017): its own RLS + a family-scoped SELECT-only policy
  //   that also hides a binned child's creature, REVOKE ALL from
  //   anon/authenticated and only SELECT given back, in
  //   migrations/074_pocket_money_creatures_out.sql. Every write is a
  //   server route on the service role: a child's screen must not switch its
  //   own creature on, or grow it, past the PIN. The same file re-creates the
  //   point_redemptions read policy, still family-scoped.
  const creaturesFile = "migrations/074_pocket_money_creatures_out.sql";
  const creaturesSql = codeOnly(readFileSync(join(DOCKER, creaturesFile), "utf8"), { sql: true });
  expect(creaturesSql).toMatch(/ALTER TABLE public\.creatures ENABLE ROW LEVEL SECURITY;/i);
  expect(creaturesSql).toMatch(/CREATE POLICY creatures_family_read ON public\.creatures\s+FOR SELECT USING \(family_id = public\.current_family_id\(\) AND/i);
  expect(creaturesSql).toMatch(/REVOKE ALL ON TABLE public\.creatures FROM anon;/i);
  expect(creaturesSql).toMatch(/REVOKE ALL ON TABLE public\.creatures FROM authenticated;/i);
  expect(creaturesSql).toMatch(/GRANT SELECT ON TABLE public\.creatures TO authenticated;/i);
  expect(browserWriteGrants(creaturesSql, "creatures")).toEqual([]);
  expect(creaturesSql).toMatch(/CREATE POLICY point_redemptions_family_read ON public\.point_redemptions\s+FOR SELECT USING \(family_id = public\.current_family_id\(\) AND/i);
  expect(browserWriteGrants(creaturesSql, "point_redemptions")).toEqual([]);
  expect(creaturesFile > "migrations/049_row_level_security.sql").toBe(true);
  expect(creaturesFile > "migrations/070_point_rewards.sql").toBe(true);

  // - point_purchases (RFC-017 §5, the creature shop): its own RLS + a
  //   family-scoped SELECT-only policy that also hides a binned child's
  //   purchases, REVOKE ALL from anon/authenticated and only SELECT given
  //   back, in migrations/078_point_purchases.sql. Every write is the
  //   purchase route on the service role: a child's screen must not hand
  //   itself an item it did not pay for.
  const shopFile = "migrations/078_point_purchases.sql";
  const shopSql = codeOnly(readFileSync(join(DOCKER, shopFile), "utf8"), { sql: true });
  expect(shopSql).toMatch(/ALTER TABLE public\.point_purchases ENABLE ROW LEVEL SECURITY;/i);
  expect(shopSql).toMatch(/CREATE POLICY point_purchases_family_read ON public\.point_purchases\s+FOR SELECT USING \(family_id = public\.current_family_id\(\) AND/i);
  expect(shopSql).toMatch(/REVOKE ALL ON TABLE public\.point_purchases FROM anon;/i);
  expect(shopSql).toMatch(/REVOKE ALL ON TABLE public\.point_purchases FROM authenticated;/i);
  expect(shopSql).toMatch(/GRANT SELECT ON TABLE public\.point_purchases TO authenticated;/i);
  expect(browserWriteGrants(shopSql, "point_purchases")).toEqual([]);
  expect(shopFile > "migrations/049_row_level_security.sql").toBe(true);

  // - pocket_money_* keep their FOR ALL `_family_scope` policies (above), but
  //   migrations/075_pocket_money_server_only.sql REVOKEs INSERT, UPDATE,
  //   DELETE and TRUNCATE from anon/authenticated on every one of them. Every
  //   write is a server route on the service role: a screen must not be able to
  //   give itself money or a stage past the PIN. No migration that runs after
  //   the revoke may hand a browser role a write on them again.
  const pmOnly = "migrations/075_pocket_money_server_only.sql";
  const pmSql = codeOnly(readFileSync(join(DOCKER, pmOnly), "utf8"), { sql: true });
  expect(pmSql).toMatch(/REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public\.%I FROM %I/);
  expect(pmSql).toMatch(/LIKE 'pocket\\_money\\_%'/);
  expect(pmOnly > "migrations/070_point_rewards.sql").toBe(true);
  for (const file of readdirSync(join(DOCKER, "migrations")).map((f) => `migrations/${f}`).filter((f) => f >= pmOnly)) {
    const sql = codeOnly(readFileSync(join(DOCKER, file), "utf8"), { sql: true });
    for (const table of ["pocket_money_accounts", "pocket_money_goals", "pocket_money_transactions", "pocket_money_withdrawal_requests"]) {
      expect(browserWriteGrants(sql, table), `${file}: ${table}`).toEqual([]);
    }
  }

  const actionsSql = codeOnly(
    readFileSync(join(DOCKER, "migrations/058_assistant_actions.sql"), "utf8"),
    { sql: true },
  );
  expect(actionsSql).toMatch(/ALTER TABLE public\.assistant_action_requests ENABLE ROW LEVEL SECURITY;/i);
  expect(actionsSql).toMatch(/CREATE POLICY assistant_action_requests_family_scope ON public\.assistant_action_requests\s+FOR SELECT USING \(family_id = public\.current_family_id\(\)\);/i);
  expect(actionsSql).toMatch(/REVOKE ALL ON TABLE public\.assistant_action_requests FROM anon;/i);
  expect(actionsSql).toMatch(/REVOKE ALL ON TABLE public\.assistant_action_requests FROM authenticated;/i);
  expect(actionsSql).toMatch(/GRANT SELECT ON TABLE public\.assistant_action_requests TO authenticated;/i);
  expect(browserWriteGrants(actionsSql, "assistant_action_requests")).toEqual([]);
  // Sorts after the RLS migration, whose clean-up loop drops non-`_family_scope` policies.
  expect("migrations/058_assistant_actions.sql" > "migrations/049_row_level_security.sql").toBe(true);

  const awardsSql = codeOnly(
    readFileSync(join(DOCKER, "migrations/057_todo_points.sql"), "utf8"),
    { sql: true },
  );
  expect(awardsSql).toMatch(/ALTER TABLE public\.todo_point_awards ENABLE ROW LEVEL SECURITY;/i);
  expect(awardsSql).toMatch(/CREATE POLICY todo_point_awards_family_read ON public\.todo_point_awards\s+FOR SELECT USING \(family_id = public\.current_family_id\(\)\);/i);

  const uncovered = [...scoped].filter(
    (t) => !direct.has(t) && !viaParent.has(t) && !coveredElsewhere.has(t),
  );
  expect(uncovered).toEqual([]);
});
