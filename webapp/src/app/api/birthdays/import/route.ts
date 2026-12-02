import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/require-session";
import { hitLimit } from "@/lib/rate-limit";
import { familyDateKey, familyTimeZone } from "@/lib/family-time";
import { importBirthdays, MAX_IMPORT_BATCH, MAX_IMPORT_BODY_BYTES } from "@/lib/birthday-import";
import { apiError, logApiError } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/birthdays/import  { entries: [{ name, date, photo? }] }
 *
 * Adds birthdays from an address-book export to the family's list (#625).
 * The birthdays page parses the file and sends the rows the family ticked,
 * MAX_IMPORT_BATCH at a time; lib/birthday-import.ts checks each one again,
 * leaves out the ones already there and keeps their photos on this server.
 * The family is the session's, never the body's.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const familyId = auth.session.familyId;

  // Each batch can be twenty photo downloads and decodes. 30 a minute is 600
  // birthdays a minute: an address book in a few minutes, and the page waits
  // out a 429 and goes on.
  const limit = hitLimit(`birthday-import:${familyId}`, 30, 60_000);
  if (limit.limited) {
    return apiError("too many requests", "rate_limited", {
      headers: { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) },
    });
  }

  // The page sends at most MAX_IMPORT_BODY_BYTES per batch (embedded photos
  // included); a larger body is refused before it is parsed, or read at all
  // past the limit.
  const text = await readUpTo(request, MAX_IMPORT_BODY_BYTES);
  if (text === null) return apiError("the request is too large", "invalid_request", { status: 413 });
  let body: { entries?: unknown } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const entries = body?.entries;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_IMPORT_BATCH) {
    return apiError(`entries must be a list of 1 to ${MAX_IMPORT_BATCH} birthdays`, "invalid_request");
  }

  try {
    const today = familyDateKey(new Date(), await familyTimeZone(familyId));
    return NextResponse.json(await importBirthdays(familyId, entries, today));
  } catch (error) {
    await logApiError("birthdays/import", error);
    return apiError("the birthdays could not be saved", "internal_error");
  }
}

/** The body as text, or null when it is (or says it is) larger than `limit` bytes. */
async function readUpTo(request: NextRequest, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
