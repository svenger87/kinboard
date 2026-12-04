import { NextRequest, NextResponse } from "next/server";
import {
  discoverCaldavCalendars,
  CaldavAuthError,
  type DiscoveredCaldavCalendar,
} from "@/lib/caldav-client";
import { getCaldavCredentials } from "@/lib/caldav-credentials";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

// tsdav reaches for Node's http/https stack through its fetch shim, and
// discovery is inherently per-request — same constraints as the ICS routes.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Probe a CalDAV server and list the calendars its principal can see.
 *
 * Backs the "Connect" step of /settings/caldav: the user types a server
 * URL and credentials, we walk current-user-principal → calendar-home-set
 * and hand back the collections so they can pick which ones to add.
 *
 * The credentials in the request body are used for this one round-trip
 * and deliberately not persisted — they're only stored once the user
 * actually adds a calendar (POST /api/caldav/calendars). The one
 * exception is re-discovery for an existing calendar: passing
 * `calendar_id` instead of a password reuses the stored one, so the
 * settings UI can refresh a calendar list without asking the user to
 * retype a 30-character app password.
 *
 * Auth model: a device session for the family in the body. The re-discovery
 * path reuses a stored CalDAV password, so family_id alone would have let
 * anyone replay another household's server credentials against a server of
 * their choosing — and watch the result come back.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  const familyId = typeof body.family_id === "string" ? body.family_id : "";
  const serverUrl = typeof body.server_url === "string" ? body.server_url.trim() : "";
  const username = typeof body.username === "string" ? body.username.trim() : "";
  let password = typeof body.password === "string" ? body.password : "";

  if (!familyId) {
    return NextResponse.json(
      { ok: false, error: "family_id is required" },
      { status: 400 },
    );
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ ok: false, error: "not authenticated" }, { status: 401 });
  }
  if (!serverUrl || !username) {
    return NextResponse.json(
      { ok: false, error: "server_url and username are required" },
      { status: 400 },
    );
  }

  // Re-discovery path: no password in the body, but a calendar we already
  // hold credentials for.
  if (!password && typeof body.calendar_id === "string" && body.calendar_id) {
    const stored = await getCaldavCredentials(familyId, body.calendar_id);
    if (stored) password = stored.password;
  }

  if (!password) {
    return NextResponse.json(
      { ok: false, error: "password is required" },
      { status: 400 },
    );
  }

  let calendars: DiscoveredCaldavCalendar[];
  try {
    calendars = await discoverCaldavCalendars({ serverUrl, username, password });
  } catch (err) {
    const { message, reason } = describeDiscoveryError(err);
    // Logged without the server URL's userinfo or any credential material.
    console.warn(`[caldav-discover] Discovery failed: ${message}`);
    // `reason` is what the settings page shows a translated sentence for;
    // `error` stays the English text for logs and older clients.
    return NextResponse.json({ ok: false, error: message, reason }, { status: 200 });
  }

  return NextResponse.json({ ok: true, calendars });
}

/**
 * Turn a transport failure into something a person can act on. tsdav
 * surfaces raw fetch errors, and "fetch failed" in a toast tells a user
 * nothing about whether they typed the host wrong or the password wrong.
 */
type DiscoveryFailure = "auth" | "not_found" | "dns" | "refused" | "tls" | "timeout" | "unknown";

function describeDiscoveryError(err: unknown): { message: string; reason: DiscoveryFailure } {
  if (err instanceof CaldavAuthError) return { message: err.message, reason: "auth" };

  const raw = err instanceof Error ? err.message : String(err);

  if (/401|unauthor/i.test(raw)) {
    return { message: "Authentication failed — check the username and password", reason: "auth" };
  }
  if (/404/.test(raw)) {
    return {
      message: "No CalDAV service at that URL — try the server root, e.g. https://cloud.example.com/remote.php/dav",
      reason: "not_found",
    };
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) {
    return { message: "Server not found — check the hostname", reason: "dns" };
  }
  if (/ECONNREFUSED/i.test(raw)) {
    return { message: "Connection refused — check the port and that the server is running", reason: "refused" };
  }
  if (/certificate|self.signed|SSL|TLS/i.test(raw)) {
    return {
      message: "TLS certificate rejected — a self-signed certificate needs to be trusted by the Tiedenwerk container",
      reason: "tls",
    };
  }
  if (/abort|timeout/i.test(raw)) {
    return { message: "Timed out while contacting the server", reason: "timeout" };
  }
  return { message: raw, reason: "unknown" };
}
