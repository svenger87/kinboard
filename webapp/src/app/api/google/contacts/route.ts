import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/require-session";
import { createAdminClient } from "@/lib/db/server";
import { apiError, logApiError } from "@/lib/api-error";
import { hitLimit } from "@/lib/rate-limit";
import { hasContactsScope, readContactsSettings, readContactsState } from "@/lib/google-contacts";
import {
  CONTACTS_KEY,
  CONTACTS_STATE_KEY,
  connectPeople,
  contactsErrorKind,
  syncFamilyContacts,
} from "@/lib/google-contacts-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Settings → Google → Birthdays from Google Contacts (#625).
 *
 *   GET  ?groups=1   whether the connection may read contacts, what the
 *                    family chose, how the last run went, and (with groups=1
 *                    and the scope) the labels to pick from.
 *   PUT  { enabled, group, group_name }   the family's choice; switching on
 *                    runs the sync at once.
 *   POST             "Sync now".
 *
 * The family is the session's. The labels are read from Google only for a
 * connection that has the contacts scope on record.
 */

async function settingsOf(familyId: string) {
  const { data, error } = await (createAdminClient() as any)
    .from("settings")
    .select("key, value")
    .eq("family_id", familyId)
    .in("key", ["google_calendar", CONTACTS_KEY, CONTACTS_STATE_KEY]);
  if (error) throw error;
  const by = Object.fromEntries(((data ?? []) as { key: string; value: unknown }[]).map((r) => [r.key, r.value]));
  const calendar = by.google_calendar as { access_token?: unknown } | undefined;
  const state = readContactsState(by[CONTACTS_STATE_KEY]);
  return {
    connected: !!calendar,
    granted: hasContactsScope(calendar),
    settings: readContactsSettings(by[CONTACTS_KEY]),
    state,
  };
}

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const familyId = auth.session.familyId;
  try {
    const out: Record<string, unknown> = await settingsOf(familyId);
    if (out.granted && request.nextUrl.searchParams.get("groups") === "1") {
      try {
        const people = await connectPeople(familyId);
        out.groups = people ? await people.groups() : null;
        if (!people) out.groups_error = "needs_reauth";
      } catch (e) {
        out.groups = null;
        out.groups_error = contactsErrorKind(e);
      }
    }
    return NextResponse.json(out);
  } catch (error) {
    await logApiError("google/contacts", error);
    return apiError("could not read the contacts settings", "internal_error");
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const familyId = auth.session.familyId;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.enabled !== "boolean") return apiError("enabled must be true or false", "invalid_request");
  const choice = readContactsSettings(body);
  if (body.group != null && choice.group === null) return apiError("group must be a contactGroups/… name", "invalid_request");
  if (choice.enabled && !choice.group) return apiError("pick a label first", "invalid_request");

  try {
    const { error } = await (createAdminClient() as any)
      .from("settings")
      .upsert(
        { family_id: familyId, key: CONTACTS_KEY, value: choice, updated_at: new Date().toISOString() },
        { onConflict: "family_id,key" },
      );
    if (error) throw error;
    const outcome = choice.enabled ? await syncFamilyContacts(familyId) : null;
    return NextResponse.json({ ...(await settingsOf(familyId)), outcome });
  } catch (error) {
    await logApiError("google/contacts", error);
    return apiError("could not save the contacts settings", "internal_error");
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const familyId = auth.session.familyId;
  if (hitLimit(`google-contacts-sync:${familyId}`, 6, 60_000).limited) {
    return apiError("too many requests", "rate_limited");
  }
  try {
    const outcome = await syncFamilyContacts(familyId);
    return NextResponse.json({ ...(await settingsOf(familyId)), outcome });
  } catch (error) {
    await logApiError("google/contacts", error);
    return apiError("the sync did not finish", "internal_error");
  }
}
