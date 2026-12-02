import { createAdminClient } from "@/lib/db/server";
import { storedDateHasYear, yearlessBirthdayDate } from "@/lib/birthday";
import {
  MAX_EMBEDDED_PHOTO_CHARS,
  MAX_NAME_LENGTH,
  sameBirthday,
  type ContactBirthday,
  type ExistingBirthday,
} from "@/lib/contacts-import";
import {
  keepEmbeddedBirthdayPhoto,
  keepLinkedBirthdayPhoto,
  removeKeptBirthdayPhotos,
  type BirthdayPhotoDeps,
  type PhotoOutcome,
} from "@/lib/birthday-photo";

/**
 * POST /api/birthdays/import, without the HTTP: the rows a family ticked in
 * the import preview, checked again and written to its birthday list (#625).
 *
 * The browser parsed the file and sent what it found; nothing here trusts
 * that. Each entry is a name, a date (`YYYY-MM-DD`, or `--MM-DD` without a
 * year) and optionally a photo, embedded (base64) or a link. Rows already in
 * the list — the same name and day, see contacts-import.ts sameBirthday — are
 * left out here too, so importing the same file again adds nobody twice. (Two
 * imports of one file at the very same moment could still both pass this
 * read; the page sends its batches one after the other.)
 *
 * Photos are kept on this server before the row is written (birthday-photo.ts);
 * one that cannot be had leaves that birthday without a photo and the import
 * goes on.
 */

/** Entries per request: the page sends the ticked rows in batches of this size, so photos travel a few at a time. */
export const MAX_IMPORT_BATCH = 20;
/**
 * The largest request body: the page packs batches up to this size, so a
 * batch of embedded photos goes in several requests rather than one huge one.
 * An embedded photo is at most MAX_EMBEDDED_PHOTO_CHARS, so one always fits.
 */
export const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024;
/** Photos fetched or decoded at the same time within one batch. */
const PHOTO_CONCURRENCY = 4;
export const IMPORT_NOTIFY_DAYS = 7;

export type ImportEntryResult =
  | { status: "added"; id: string; photo: "kept" | "placeholder" | "failed" | "none" }
  | { status: "exists" }
  | { status: "invalid"; error: string };

export interface ImportResponse {
  results: ImportEntryResult[];
  added: number;
  exists: number;
  invalid: number;
  photos: { kept: number; placeholder: number; failed: number };
}

interface CleanEntry {
  birthday: ContactBirthday;
  date: string;
  photo: { kind: "embedded"; data: string } | { kind: "link"; url: string } | null;
}

/** One entry as sent, or why not. `today` is the family's `YYYY-MM-DD`. */
export function cleanEntry(raw: unknown, today: string): CleanEntry | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "not an object" };
  const e = raw as Record<string, unknown>;
  const name = typeof e.name === "string" ? e.name.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > MAX_NAME_LENGTH) return { error: `name must be 1 to ${MAX_NAME_LENGTH} characters` };

  const value = typeof e.date === "string" ? e.date : "";
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const yearless = /^--(\d{2})-(\d{2})$/.exec(value);
  if (!full && !yearless) return { error: "date must be YYYY-MM-DD or --MM-DD" };
  const year = full ? Number(full[1]) : null;
  const month = Number(full ? full[2] : yearless![1]);
  const day = Number(full ? full[3] : yearless![2]);
  const thisYear = Number(today.slice(0, 4));
  if (year !== null && (year < 1900 || year > thisYear)) return { error: "the birth year must be from 1900 to this year" };
  const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, year === null || leap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return { error: "not a real date" };
  if (year !== null && `${value}` > today) return { error: "the date is in the future" };

  let photo: CleanEntry["photo"] = null;
  const p = e.photo as Record<string, unknown> | null | undefined;
  if (p && typeof p === "object") {
    if (p.kind === "embedded" && typeof p.data === "string" && p.data.length > 0 && p.data.length <= MAX_EMBEDDED_PHOTO_CHARS) {
      photo = { kind: "embedded", data: p.data };
    } else if (p.kind === "link" && typeof p.url === "string" && /^https:\/\//i.test(p.url) && p.url.length <= 2048) {
      photo = { kind: "link", url: p.url };
    }
  }

  return {
    birthday: { name, month, day, year },
    date: year === null ? yearlessBirthdayDate(month, day) : value,
    photo,
  };
}

export async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export interface ImportDeps {
  db?: any;
  photos?: BirthdayPhotoDeps;
  keepLinked?: typeof keepLinkedBirthdayPhoto;
  keepEmbedded?: typeof keepEmbeddedBirthdayPhoto;
  removePhotos?: (urls: string[]) => Promise<void>;
}

/** Writes the entries that are new. Throws on a database error. */
export async function importBirthdays(
  familyId: string,
  entries: unknown[],
  today: string,
  deps: ImportDeps = {},
): Promise<ImportResponse> {
  const db = deps.db ?? createAdminClient();
  const keepLinked = deps.keepLinked ?? keepLinkedBirthdayPhoto;
  const keepEmbedded = deps.keepEmbedded ?? keepEmbeddedBirthdayPhoto;

  const { data: rows, error } = await db
    .from("birthdays")
    .select("name, date, year_known")
    .eq("family_id", familyId)
    .is("deleted_at", null);
  if (error) throw error;
  const known: ExistingBirthday[] = ((rows ?? []) as { name: string; date: string; year_known?: boolean | null }[]).map((r) => ({
    name: r.name,
    date: String(r.date).slice(0, 10),
    yearKnown: storedDateHasYear(String(r.date), today, r.year_known),
  }));

  const results: ImportEntryResult[] = new Array(entries.length);
  const toAdd: { index: number; entry: CleanEntry }[] = [];
  entries.forEach((raw, index) => {
    const entry = cleanEntry(raw, today);
    if ("error" in entry) {
      results[index] = { status: "invalid", error: entry.error };
      return;
    }
    if (known.some((k) => sameBirthday(entry.birthday, k))) {
      results[index] = { status: "exists" };
      return;
    }
    known.push({ name: entry.birthday.name, date: entry.date, yearKnown: entry.birthday.year !== null });
    toAdd.push({ index, entry });
  });

  const photos = await mapLimited(toAdd, PHOTO_CONCURRENCY, async ({ entry }): Promise<PhotoOutcome | null> => {
    if (!entry.photo) return null;
    return entry.photo.kind === "link"
      ? keepLinked(entry.photo.url, familyId, deps.photos)
      : keepEmbedded(entry.photo.data, familyId, deps.photos);
  });

  if (toAdd.length > 0) {
    const insert = toAdd.map(({ entry }, i) => ({
      family_id: familyId,
      name: entry.birthday.name,
      date: entry.date,
      notify_days_before: IMPORT_NOTIFY_DAYS,
      person_id: null,
      image_url: photos[i]?.url ?? null,
    }));
    const { data: inserted, error: insertError } = await db.from("birthdays").insert(insert).select("id, name");
    if (insertError) {
      // Nothing points at the photos kept for these rows: take them away again.
      const kept = photos.flatMap((p) => (p?.url ? [p.url] : []));
      await (deps.removePhotos ?? removeKeptBirthdayPhotos)(kept).catch(() => {});
      throw insertError;
    }
    // PostgREST returns the rows in the order they were sent.
    toAdd.forEach(({ index }, i) => {
      const outcome = photos[i];
      results[index] = {
        status: "added",
        id: String((inserted as { id: string }[])[i]?.id ?? ""),
        photo: !outcome ? "none" : outcome.url !== null ? "kept" : outcome.reason,
      };
    });
  }

  const count = (s: ImportEntryResult["status"]) => results.filter((r) => r.status === s).length;
  const photoCount = (p: string) => results.filter((r) => r.status === "added" && r.photo === p).length;
  return {
    results,
    added: count("added"),
    exists: count("exists"),
    invalid: count("invalid"),
    photos: { kept: photoCount("kept"), placeholder: photoCount("placeholder"), failed: photoCount("failed") },
  };
}

