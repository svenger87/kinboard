import { createAdminClient } from "@/lib/db/server";
import { collectSignals, resetSignalCaches, type CollectOptions } from "./signals";
import { answerStillHolds, evaluate, resolveDayContext, type EvaluatedItem, type FamilyRuleState } from "./engine";
import { RULES, RULES_BY_ID } from "./rules";
import { storedEventType } from "@/lib/event-names";
import { asJson, jsonObject } from "@/lib/db/json";

/** Stored under its old name until 2.0, like the triggers' events (lib/event-names.ts). */
const CONTEXT_CHANGED = storedEventType("tiedenwerk_context_changed");

/**
 * Running the Heute-Motor and reconciling what it says with what is stored.
 *
 * The evaluator is a pure function of the signals, so the *set* of items is
 * derivable at any moment. What is not derivable is the family's response to
 * them — acknowledged, snoozed until after school, already dealt with. That is
 * the whole reason there is a table, and the whole difficulty of this file:
 * every run has to update what an item says without forgetting what a person
 * did about it.
 *
 * Reconciliation, not replacement. Deleting and re-inserting each run would be
 * far simpler and would throw away every acknowledgement once a minute.
 */

/**
 * How far back to look for an answer before raising an item again.
 *
 * Long enough to cover the gap between any two contexts — the widest is the
 * night, 22:00 to 05:30 — and short enough that the same key next week is a
 * genuinely new question. Most keys carry their own day, so this is a backstop
 * rather than the main defence.
 */
const ANSWERED_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface RunResult {
  familyId: string;
  raised: number;
  refreshed: number;
  resolved: number;
  unsnoozed: number;
  /** True again, but already answered earlier — deliberately not re-raised. */
  suppressed: number;
  active: number;
}

interface StoredItem {
  id: string;
  item_key: string;
  state: string;
  snoozed_until: string | null;
}

/** Per-family rule settings, defaulted by the rules themselves when absent. */
async function loadRuleState(familyId: string): Promise<Record<string, FamilyRuleState>> {
  try {
    const supabase = createAdminClient();
    const { data } = await supabase
      .from("context_rules")
      .select("rule_id, enabled, config")
      .eq("family_id", familyId);

    const state: Record<string, FamilyRuleState> = {};
    for (const row of data ?? []) {
      state[String(row.rule_id)] = {
        enabled: row.enabled !== false,
        config: (row.config ?? {}) as Record<string, unknown>,
      };
    }
    return state;
  } catch {
    // A missing table or an unreachable database must not mean "every rule is
    // off". Defaults are the safe direction: the family sees the hints they
    // would have seen before anybody touched the settings.
    return {};
  }
}

export async function runAttentionForFamily(
  familyId: string,
  options: CollectOptions = {}
): Promise<RunResult> {
  const supabase = createAdminClient();
  const now = options.now ?? new Date();

  resetSignalCaches();
  const signals = await collectSignals(familyId, { ...options, now });
  const ruleState = await loadRuleState(familyId);
  const proposed = evaluate(signals, RULES, { ruleState });

  const { data: existingRows } = await supabase
    .from("attention_items")
    .select("id, item_key, state, snoozed_until")
    .eq("family_id", familyId)
    .is("resolved_at", null);

  const existing = new Map<string, StoredItem>(
    ((existingRows ?? []) as StoredItem[]).map((r) => [r.item_key, r])
  );
  const proposedByKey = new Map<string, EvaluatedItem>(proposed.map((i) => [i.key, i]));

  const result: RunResult = {
    familyId,
    raised: 0,
    refreshed: 0,
    resolved: 0,
    unsnoozed: 0,
    suppressed: 0,
    active: 0,
  };
  const nowIso = now.toISOString();

  // -- still true: refresh the wording, keep the response ------------------
  for (const [key, item] of proposedByKey) {
    const row = existing.get(key);
    if (!row) continue;

    // A snooze that has run out returns the item to active. Doing it here
    // rather than in a query means it happens exactly when the item is next
    // confirmed to still be true — an item that resolved itself while snoozed
    // should never come back at all.
    const wokeUp =
      row.state === "snoozed" &&
      row.snoozed_until !== null &&
      new Date(row.snoozed_until) <= now;

    await supabase
      .from("attention_items")
      .update({
        title: item.title,
        detail: item.detail ?? null,
        evidence: asJson(item.evidence ?? {}),
        priority: item.priority,
        context: item.context,
        message_key: item.messageKey ?? null,
        params: item.params ?? {},
        last_seen_at: nowIso,
        ...(wokeUp ? { state: "active", snoozed_until: null } : {}),
      })
      .eq("id", row.id);

    result.refreshed += 1;
    if (wokeUp) result.unsnoozed += 1;
  }

  // -- newly true ----------------------------------------------------------
  //
  // "Newly" has to mean newly to the family, not merely newly to this run. A
  // rule that speaks only in certain contexts goes quiet at the boundary, its
  // items are resolved, and the next context raises them again from scratch —
  // so an item somebody acknowledged at seven in the evening would reappear at
  // half past five the next morning as though nobody had ever answered it. The
  // acknowledgement lives on the resolved row, so look there before raising.
  //
  // Only acknowledged and dismissed count as answered. Snoozed means "later",
  // and later is exactly what the next context is.
  const candidates = proposed.filter((i) => !existing.has(i.key));
  let fresh = candidates;
  if (candidates.length > 0) {
    // Fetched without a time bound and filtered below: a `once` rule's answer
    // holds for good, every other rule's for ANSWERED_LOOKBACK_MS. Keys carry
    // their day, so this stays a handful of rows.
    const { data: answeredRows } = await supabase
      .from("attention_items")
      .select("item_key, rule_id, resolved_at")
      .eq("family_id", familyId)
      .in(
        "item_key",
        candidates.map((i) => i.key)
      )
      .in("state", ["acknowledged", "dismissed"])
      .not("resolved_at", "is", null);

    const answered = new Set(
      ((answeredRows ?? []) as { item_key: string; rule_id: string; resolved_at: string }[])
        .filter((r) => answerStillHolds(RULES_BY_ID[r.rule_id], new Date(r.resolved_at), now, ANSWERED_LOOKBACK_MS))
        .map((r) => r.item_key),
    );
    fresh = candidates.filter((i) => !answered.has(i.key));
    result.suppressed = candidates.length - fresh.length;
  }

  if (fresh.length > 0) {
    await supabase.from("attention_items").insert(
      fresh.map((item) => ({
        family_id: familyId,
        rule_id: item.ruleId,
        item_key: item.key,
        title: item.title,
        detail: item.detail ?? null,
        evidence: asJson(item.evidence ?? {}),
        priority: item.priority,
        context: item.context,
        message_key: item.messageKey ?? null,
        params: item.params ?? {},
        subject_type: item.subjectType ?? null,
        subject_id: item.subjectId ?? null,
        state: "active",
        first_seen_at: nowIso,
        last_seen_at: nowIso,
      }))
    );
    result.raised = fresh.length;
  }

  // -- no longer true ------------------------------------------------------
  const goneKeys = [...existing.keys()].filter((k) => !proposedByKey.has(k));
  if (goneKeys.length > 0) {
    // Resolved, not deleted. "Three things you have already dealt with today"
    // is worth showing, and keeping the row also stops a flapping signal from
    // raising a brand-new item every few minutes.
    await supabase
      .from("attention_items")
      .update({ resolved_at: nowIso })
      .eq("family_id", familyId)
      .is("resolved_at", null)
      .in("item_key", goneKeys);
    result.resolved = goneKeys.length;
  }

  await emitContextChange(familyId, signals.now, signals.timeZone);

  result.active = proposed.length;
  return result;
}

/**
 * Fire tiedenwerk_context_changed when the part of the day turns over.
 *
 * Every other domain event comes from a database trigger, because every other
 * event is a row changing. This one is a *time* passing — there is no row to
 * attach a trigger to, and the evaluator is the only thing that runs on a
 * clock and knows the answer.
 *
 * The previous context is read back from the event log rather than stored
 * somewhere new. The log already holds exactly this fact, and a second copy is
 * a second thing to keep in step.
 *
 * Failures are swallowed: an event that did not fire is worth less than the
 * evaluation that did, and a family should not lose their board because an
 * automation hint could not be published.
 */
async function emitContextChange(
  familyId: string,
  now: Date,
  timeZone: string
): Promise<void> {
  try {
    const supabase = createAdminClient();
    const context = resolveDayContext(now, timeZone);

    const { data: last } = await supabase
      .from("domain_events")
      .select("payload")
      .eq("family_id", familyId)
      .eq("event_type", CONTEXT_CHANGED)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();

    const previous = jsonObject(last?.payload)?.context ?? null;
    if (previous === context) return;

    await supabase.from("domain_events").insert({
      family_id: familyId,
      event_type: CONTEXT_CHANGED,
      payload: { context, previous },
      source: "heute-motor",
    });
  } catch {
    // Deliberately ignored — see above.
  }
}

export interface AllFamiliesResult {
  results: RunResult[];
  /** Families whose run threw; each is logged by id. */
  failed: number;
}

export interface AllFamiliesDeps {
  listFamilyIds: () => Promise<string[]>;
  runFamily: (familyId: string, options: CollectOptions) => Promise<RunResult>;
  log: (...args: unknown[]) => void;
}

const liveAllFamiliesDeps: AllFamiliesDeps = {
  async listFamilyIds() {
    const { data, error } = await (createAdminClient() as any).from("families").select("id");
    // Unreadable is not "no families": a board that silently stopped thinking
    // looks exactly like a quiet day, so the run fails instead.
    if (error) throw new Error(`Could not read families: ${error.message ?? error}`);
    return ((data ?? []) as Array<{ id: unknown }>).map((row) => String(row.id));
  },
  runFamily: runAttentionForFamily,
  log: console.error,
};

/** Every family on the instance. One failing must not stop the others. */
export async function runAttentionForAllFamilies(
  options: CollectOptions = {},
  deps: AllFamiliesDeps = liveAllFamiliesDeps,
): Promise<AllFamiliesResult> {
  const familyIds = await deps.listFamilyIds();

  const results: RunResult[] = [];
  let failed = 0;
  for (const familyId of familyIds) {
    try {
      results.push(await deps.runFamily(familyId, options));
    } catch (err) {
      // Per family: an instance hosting five families should not lose the
      // board for four of them because one has a broken calendar. Counted and
      // logged by family id and error kind only: a message can quote the
      // family's own data (an event title in a parse error).
      failed++;
      deps.log(`[attention] Evaluation failed for family ${familyId} (${err instanceof Error ? err.name : typeof err})`);
    }
  }
  return { results, failed };
}
