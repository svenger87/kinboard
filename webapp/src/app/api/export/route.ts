import { ownStorageObject } from "@/lib/backup/archive";
import { withSourceAddresses } from "@/lib/recipe-image-keep";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { SECRET_FIELDS, splitSecrets } from "@/lib/integration-secrets";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

// GET /api/export?family_id=<uuid>
//
// Full-family JSON export (Milestone C Task 1). Downloads everything a
// family has stored so a self-hoster can back up / migrate without direct
// DB access.
//
// FK-respecting import order, if this payload is ever replayed:
//   families → people → calendars → event_series → events
//   recipes → recipe_ingredients / recipe_tags → recipe_tag_assignments
//   meal_plans → meal_plan_entries
//   birthdays → birthday_gift_ideas
//   item_catalog → shopping_items
//   families → vehicles (standalone, family-scoped)
//   families → tickers (standalone, family-scoped)
//   people → pocket_money_accounts → pocket_money_goals /
//     pocket_money_transactions / pocket_money_withdrawal_requests
//   families → point_rewards; people → point_redemptions (per child since
//     RFC-017; account_id kept, nullable, for one release)
//   people → point_purchases (RFC-017 §5, the creature shop)
//   people → creatures (RFC-017; keyed by person_id, no id of its own)
//   pocket_money_transactions → ledger_sync_mirror; shopping_items →
//     shopping_sync_items (what a full-state sync owns, migration 107)
//   todos → todo_occurrences / todo_events (turns and the task log)
//   rooms → catalogue_items; media_players, timers, context_rules,
//     messages, birthday_contact_tombstones, layouts, family_photos
//     (family-scoped; layouts and family_photos are what Home and the
//     screensaver show, family_photos without their files, see `storage`)
//
// NEVER included: families.join_code, devices, push_subscriptions,
// notification_preferences, scheduled_notifications, notification_logs,
// oauth_credentials, integration_secrets, settings_pin, or raw secret
// values inside `settings` (scrubbed via splitSecrets for SECRET_FIELDS
// keys — belt-and-suspenders even though secrets already live only in
// integration_secrets).
/**
 * The uploaded files this export references but does not contain.
 *
 * Recipe photos, vehicle photos, pocket-money goal and catalogue images are
 * uploaded files; the database only holds their URL. The uploaded photo
 * library holds keys in its private bucket instead (storage_path,
 * thumbnail_path). Anything pointing
 * somewhere else — a recipe imported from a website keeps the publisher's
 * CDN link — is not ours and is left out.
 */
/** The columns that hold a URL of an uploaded picture. */
const IMAGE_COLUMNS = ["image_url", "thumbnail_url", "avatar_url"] as const;

/**
 * The stored files the family's rows refer to. Only the family's own
 * (lib/backup/archive.ts ownStorageObject): a URL column can name any key,
 * and the backup archive packs every object listed here. Anything else is
 * counted in `foreign` and left out.
 */
function collectStorageObjects(
  familyId: string,
  tables: Record<string, Array<Record<string, unknown>> | null | undefined>,
): { objects: Array<{ table: string; row_id: string; bucket: string; path: string; column: string }>; foreign: number } {
  const all: Array<{ table: string; row_id: string; bucket: string; path: string; column: string }> = [];

  for (const [table, rows] of Object.entries(tables)) {
    for (const row of rows ?? []) {
      // The uploaded photo library keeps keys in its private bucket rather
      // than a URL: the photo and its thumbnail.
      if (table === "family_photos") {
        for (const key of [row.storage_path, row.thumbnail_path]) {
          if (typeof key === "string" && key) {
            const column = key === row.storage_path ? "storage_path" : "thumbnail_path";
            all.push({ table, row_id: typeof row.id === "string" ? row.id : "", bucket: "family-photos", path: key, column });
          }
        }
        continue;
      }
      for (const column of IMAGE_COLUMNS) {
        const url = row[column];
        if (typeof url !== "string") continue;

        // Both the absolute form (external base configured) and the relative
        // fallback publicStorageUrl emits when it isn't.
        const match = url.match(/\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
        if (!match) continue;

        all.push({
          table,
          row_id: typeof row.id === "string" ? row.id : "",
          bucket: match[1],
          path: decodeURI(match[2]),
          column,
        });
      }
    }
  }

  const own = all.filter((o) => ownStorageObject(familyId, o));
  return { objects: own, foreign: all.length - own.length };
}

export async function GET(request: NextRequest) {
  // This hands back everything a family has ever entered — people, calendars,
  // events, notes, birthdays, shopping, pocket money. The only thing standing
  // in front of it was a family id in the query string, which is not a secret
  // and never was. A wrong id used to come back as "Family not found", i.e.
  // the route looked the family up before deciding whether the caller was
  // allowed to ask, which also made it an id oracle.
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const familyId = request.nextUrl.searchParams.get("family_id");

  if (!familyId) {
    return NextResponse.json(
      { error: "family_id is required" },
      { status: 400 }
    );
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  try {
    const supabase = createAdminClient();
    // The generated Database type doesn't cover every table this route
    // reads (same house style as other admin routes) — cast once locally.

    const db = supabase as any;

    const { data: family, error: familyError } = await db
      .from("families")
      .select("id, name, created_at")
      .eq("id", familyId)
      .maybeSingle();

    if (familyError) {
      return NextResponse.json(
        { error: familyError.message },
        { status: 500 }
      );
    }
    if (!family) {
      return NextResponse.json({ error: "Family not found" }, { status: 404 });
    }

    const people = await fetchAll(db, (q, from, to) =>
      q.from("people").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const calendars = await fetchAll(db, (q, from, to) =>
      q.from("calendars").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // A repeating event's rule (migrations/082_event_series.sql). Its
    // occurrences are rows in events that name it by (series_id,
    // calendar_id), so without it no backup of a family with one restored.
    const event_series = await fetchAll(db, (q, from, to) =>
      q.from("event_series").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const calendarIds = calendars.map((c: Record<string, unknown>) => c.id as string);
    const events = await fetchAllByIds(db, "events", "calendar_id", calendarIds);

    const todos = await fetchAll(db, (q, from, to) =>
      q.from("todos").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const todo_point_awards = await fetchAll(db, (q, from, to) =>
      q.from("todo_point_awards").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    let shopping_items = await fetchAll(db, (q, from, to) =>
      q.from("shopping_items").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const subjects = await fetchAll(db, (q, from, to) =>
      q.from("subjects").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const schedules = await fetchAll(db, (q, from, to) =>
      q.from("schedules").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const birthdays = await fetchAll(db, (q, from, to) =>
      q.from("birthdays").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const birthday_gift_ideas = await fetchAll(db, (q, from, to) =>
      q.from("birthday_gift_ideas").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const notes = await fetchAll(db, (q, from, to) =>
      q.from("notes").select("*").eq("family_id", familyId).order("id").range(from, to)
    );

    let recipes = await fetchAll(db, (q, from, to) =>
      q.from("recipes").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const recipeIds = recipes.map((r: Record<string, unknown>) => r.id as string);
    const recipe_ingredients = await fetchAllByIds(db, "recipe_ingredients", "recipe_id", recipeIds);
    const recipe_tags = await fetchAll(db, (q, from, to) =>
      q.from("recipe_tags").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // recipe_tag_assignments has a composite PK (recipe_id, tag_id) — no
    // `id` column exists, so the default order-by-"id" would 500.
    const recipe_tag_assignments = await fetchAllByIds(
      db,
      "recipe_tag_assignments",
      "recipe_id",
      recipeIds,
      ["recipe_id", "tag_id"]
    );

    const meal_plans = await fetchAll(db, (q, from, to) =>
      q.from("meal_plans").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const mealPlanIds = meal_plans.map((m: Record<string, unknown>) => m.id as string);
    const meal_plan_entries = await fetchAllByIds(db, "meal_plan_entries", "meal_plan_id", mealPlanIds);

    // family_id is nullable on item_catalog (global catalog rows have
    // family_id = NULL); .eq() never matches NULL, so this naturally
    // excludes the global rows and returns only family-owned entries.
    let item_catalog = await fetchAll(db, (q, from, to) =>
      q.from("item_catalog").select("*").eq("family_id", familyId).order("id").range(from, to)
    );

    // Vehicles plugin (migrations/046_vehicles.sql) — standalone, family-scoped.
    const vehicles = await fetchAll(db, (q, from, to) =>
      q.from("vehicles").select("*").eq("family_id", familyId).order("id").range(from, to)
    );

    // Stonks plugin (migrations/041_tickers.sql) — standalone, family-scoped.
    const tickers = await fetchAll(db, (q, from, to) =>
      q.from("tickers").select("*").eq("family_id", familyId).order("id").range(from, to)
    );

    // Pocket Money plugin (migrations/031_pocket_money.sql). Accounts carry
    // family_id directly (in addition to a UNIQUE person_id), so they're
    // scoped the same way as every other family-owned table; the three
    // child tables have no family_id of their own and are scoped via the
    // collected account ids, like events/ingredients/entries above.
    const pocket_money_accounts = await fetchAll(db, (q, from, to) =>
      q.from("pocket_money_accounts").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const pocketMoneyAccountIds = pocket_money_accounts.map((a: Record<string, unknown>) => a.id as string);
    let pocket_money_goals = await fetchAllByIds(db, "pocket_money_goals", "account_id", pocketMoneyAccountIds);
    const pocket_money_transactions = await fetchAllByIds(db, "pocket_money_transactions", "account_id", pocketMoneyAccountIds);
    const pocket_money_withdrawal_requests = await fetchAllByIds(db, "pocket_money_withdrawal_requests", "account_id", pocketMoneyAccountIds);
    // Which entries and items a full-state sync owns (migrations/
    // 107_integration_sync.sql): without them, the first push after a
    // restore would find nothing it owns and book its ledger a second time.
    const ledger_sync_mirror = await fetchAll(db, (q, from, to) =>
      q.from("ledger_sync_mirror").select("*").eq("family_id", familyId).order("transaction_id").range(from, to)
    );
    const shopping_sync_items = await fetchAll(db, (q, from, to) =>
      q.from("shopping_sync_items").select("*").eq("family_id", familyId).order("shopping_item_id").range(from, to)
    );
    // Rewards bought with task points (migrations/070_point_rewards.sql).
    // The requests are what makes a points balance: without them a restore
    // would hand back every point already spent.
    const point_rewards = await fetchAll(db, (q, from, to) =>
      q.from("point_rewards").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const point_redemptions = await fetchAll(db, (q, from, to) =>
      q.from("point_redemptions").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // What each child bought in the creature shop (RFC-017 §5). Part of the
    // balance like the requests, and what the creature may wear.
    const point_purchases = await fetchAll(db, (q, from, to) =>
      q.from("point_purchases").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // Each child's creature (RFC-017), switched on or off: off keeps the
    // creature, so a restore must keep it too.
    const creatures = await fetchAll(db, (q, from, to) =>
      q.from("creatures").select("*").eq("family_id", familyId).order("person_id").range(from, to)
    );

    // Whose turn each past day was and whether it was done
    // (migrations/066_todo_turns.sql), and the task log.
    const todo_occurrences = await fetchAll(db, (q, from, to) =>
      q.from("todo_occurrences").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const todo_events = await fetchAll(db, (q, from, to) =>
      q.from("todo_events").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // The home-automation screen: rooms, and what is placed in them.
    const rooms = await fetchAll(db, (q, from, to) =>
      q.from("rooms").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const catalogue_items = await fetchAll(db, (q, from, to) =>
      q.from("catalogue_items").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const media_players = await fetchAll(db, (q, from, to) =>
      q.from("media_players").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const timers = await fetchAll(db, (q, from, to) =>
      q.from("timers").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // Which of the day's rules the family wants (migrations/050_attention.sql).
    const context_rules = await fetchAll(db, (q, from, to) =>
      q.from("context_rules").select("*").eq("family_id", familyId).order("rule_id").range(from, to)
    );
    const messages = await fetchAll(db, (q, from, to) =>
      q.from("messages").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // Contacts a family deleted from its birthdays, so a contact sync does not
    // bring them back (migrations/103_birthday_contact_source.sql).
    const birthday_contact_tombstones = await fetchAll(db, (q, from, to) =>
      q.from("birthday_contact_tombstones").select("*").eq("family_id", familyId).order("contact_source").range(from, to)
    );
    const layouts = await fetchAll(db, (q, from, to) =>
      q.from("layouts").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    // The uploaded photo library's rows. The files are not in this JSON (see
    // `storage`): a restore links them in from the server's files folder.
    const family_photos = await fetchAll(db, (q, from, to) =>
      q.from("family_photos").select("*").eq("family_id", familyId).order("id").range(from, to)
    );

    const rawSettings = await fetchAll(db, (q, from, to) =>
      q.from("settings").select("*").eq("family_id", familyId).order("id").range(from, to)
    );
    const settings = rawSettings
      .filter((row: Record<string, unknown>) => row.key !== SETTINGS_KEYS.settingsPin)
      .map((row: Record<string, unknown>) => {
        const key = row.key as string;
        return SECRET_FIELDS[key]
          ? { ...row, value: splitSecrets(key, row.value).publicValue }
          : row;
      });

    // Uploaded images live in Supabase Storage, not in Postgres, so a JSON
    // export carries their URLs and not the files. Restore into a fresh
    // install and every uploaded photo is a broken image, with nothing to say
    // why. Embedding the binaries would turn a photo library into a
    // multi-hundred-megabyte JSON file, so instead the export states plainly
    // what it references and leaves out.
    // Pictures that were fetched from the web and kept here go into the
    // backup under the address they came from (migration 093), as they
    // always did: the file is not in this JSON, the address works anywhere.
    const { data: keptRows } = await db.from("kept_images").select("local_url, source_url").eq("family_id", familyId);
    const keptSources = new Map<string, string>(
      ((keptRows ?? []) as { local_url: string; source_url: string }[]).map((row) => [row.local_url, row.source_url]),
    );
    recipes = withSourceAddresses(recipes, keptSources);
    shopping_items = withSourceAddresses(shopping_items, keptSources);
    item_catalog = withSourceAddresses(item_catalog, keptSources);
    pocket_money_goals = withSourceAddresses(pocket_money_goals, keptSources);

    const { objects: storageObjects, foreign: foreignObjects } = collectStorageObjects(familyId, {
      people,
      recipes,
      vehicles,
      pocket_money_goals,
      catalogue_items,
      birthdays,
      shopping_items,
      item_catalog,
      family_photos,
    });

    const exportedAt = new Date().toISOString();
    const payload = {
      // "kinboard-export" before the rename; /api/import reads both.
      format: "tiedenwerk-export",
      version: 2,
      exported_at: exportedAt,
      family,
      storage: {
        /** File contents are not in this file — only the references to them. */
        included: false,
        object_count: storageObjects.length,
        objects: storageObjects,
        // Files a row names that are not this family's own: left out.
        ...(foreignObjects > 0 ? { foreign_count: foreignObjects } : {}),
        note:
          storageObjects.length > 0
            ? "Uploaded images are stored as files, not database rows, so they are not in this backup. Copy the storage volume alongside it, or these images will be missing after a restore."
            : "No uploaded images to carry.",
      },
      data: {
        people,
        calendars,
        event_series,
        events,
        todos,
        todo_point_awards,
        shopping_items,
        subjects,
        schedules,
        birthdays,
        birthday_gift_ideas,
        notes,
        recipes,
        recipe_ingredients,
        recipe_tags,
        recipe_tag_assignments,
        meal_plans,
        meal_plan_entries,
        item_catalog,
        vehicles,
        tickers,
        pocket_money_accounts,
        pocket_money_goals,
        pocket_money_transactions,
        pocket_money_withdrawal_requests,
        ledger_sync_mirror,
        shopping_sync_items,
        todo_occurrences,
        todo_events,
        rooms,
        catalogue_items,
        media_players,
        timers,
        context_rules,
        messages,
        birthday_contact_tombstones,
        layouts,
        family_photos,
        point_rewards,
        point_redemptions,
        point_purchases,
        creatures,
        settings,
      },
    };

    const filenameDate = exportedAt.slice(0, 10);
    return NextResponse.json(payload, {
      headers: {
        "Content-Disposition": `attachment; filename="tiedenwerk-export-${filenameDate}.json"`,
      },
    });
  } catch (err) {
    console.error("export: failed:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Export failed" },
      { status: 500 }
    );
  }
}

// Supabase selects cap at 1000 rows by default. Page through in fixed-size
// windows so large families export completely.
const PAGE_SIZE = 1000;


async function fetchAll(

  db: any,

  build: (db: any, from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await build(db, from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

// Child tables that have no family_id of their own — scoped via a parent
// id list (e.g. events via calendar_id IN calendarIds). Returns [] without
// querying when the parent list is empty (an empty `.in()` filter is not
// guaranteed to short-circuit the same way across supabase-js versions).

async function fetchAllByIds(

  db: any,
  table: string,
  column: string,
  ids: string[],
  orderColumns: string[] = ["id"]
): Promise<Record<string, unknown>[]> {
  if (ids.length === 0) return [];
  return fetchAll(db, (q, from, to) => {
    let query = q.from(table).select("*").in(column, ids);
    for (const orderColumn of orderColumns) {
      query = query.order(orderColumn);
    }
    return query.range(from, to);
  });
}
