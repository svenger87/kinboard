/**
 * Birthdays out of an address-book export (#625): a Google Contacts CSV or a
 * vCard file (.vcf) — which also covers Apple Contacts, Outlook and most
 * phones.
 *
 * Pure: no database, no network. The birthdays page parses the file in the
 * browser to show the preview; POST /api/birthdays/import gets only the rows
 * the family ticked, and checks every one again.
 *
 * What the formats hold, as far as a birthday goes:
 *
 * - Google Contacts CSV: a `Birthday` column, `1990-03-05` or `--03-05`
 *   without a year. The name is in `First Name` / `Middle Name` / `Last Name`
 *   (the export since 2023) or `Name`, or `Given Name` / `Additional Name` /
 *   `Family Name` (the older one). A `Photo` column holds a link to the
 *   picture on lh3.googleusercontent.com, never the picture itself.
 * - vCard 3.0 and 4.0 (and the 2.1 Android still writes): `BDAY` as
 *   `1990-03-05`, `19900305`, `--0305`, `--03-05` or a date-time; Apple
 *   writes a birthday without a year as `BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-05`.
 *   `PHOTO` is either inside the file (base64, as phones and Apple export it)
 *   or a link (`PHOTO;VALUE=uri:https://…`, as Google exports it).
 */

import { UNKNOWN_BIRTH_YEAR } from "@/lib/birthday";

export type ContactPhoto =
  | { kind: "embedded"; mime: string; data: string } // base64, no data: prefix
  | { kind: "link"; url: string };

export interface ContactBirthday {
  name: string;
  month: number;
  day: number;
  /** Null when the contact's birthday has no year. */
  year: number | null;
}

export interface ParsedContact {
  name: string;
  /** Null when the contact has no birthday, or one that is not a real date. */
  birthday: ContactBirthday | null;
  photo: ContactPhoto | null;
}

export type ContactsFormat = "google-csv" | "vcard";

export interface ParsedContactsFile {
  format: ContactsFormat;
  contacts: ParsedContact[];
}

export class ContactsFileError extends Error {
  constructor(readonly reason: "unknown_format" | "no_birthday_column" | "empty") {
    super(reason);
  }
}

/** The most contacts one file may bring in. A household's address book, with room. */
export const MAX_IMPORT_CONTACTS = 5000;
/** An embedded photo larger than this (base64 characters) is left out rather than sent. */
export const MAX_EMBEDDED_PHOTO_CHARS = 3 * 1024 * 1024;
export const MAX_NAME_LENGTH = 100;

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
function realDay(year: number | null, month: number, day: number): boolean {
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1) return false;
  const days = [31, year === null || isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= days;
}

/**
 * A birthday as an address book writes it: `YYYY-MM-DD`, `YYYYMMDD`,
 * `--MM-DD`, `--MMDD`, optionally followed by a time. `omitYear` is Apple's
 * X-APPLE-OMIT-YEAR: the year it stands in for a missing one. A year before
 * 1900 or after `thisYear` is not a birth year anyone means — Apple's 1604,
 * Outlook's 1601 — and is read as "no year".
 */
export function parseContactDate(raw: string, thisYear: number, omitYear?: number | null): Omit<ContactBirthday, "name"> | null {
  const value = raw.trim();
  let m = /^--(\d{2})-?(\d{2})$/.exec(value);
  if (m) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    return realDay(null, month, day) ? { month, day, year: null } : null;
  }
  m = /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ][0-9:.]*(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (!m) return null;
  let year: number | null = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  // A birth this year is kept: it shows no age this year (the same test as
  // every birthday from before migration 102) and the right one from next year.
  if ((omitYear != null && year === omitYear) || year < 1900 || year > thisYear) year = null;
  return realDay(year, month, day) ? { month, day, year } : null;
}

// ---------------------------------------------------------------- CSV ----

/** RFC 4180: quoted fields, doubled quotes, line breaks inside quotes; CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

const joinName = (...parts: (string | undefined)[]) =>
  parts.map((p) => (p ?? "").trim()).filter(Boolean).join(" ");

function cleanName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

function parseGoogleCsv(text: string, thisYear: number): ParsedContact[] {
  const [header, ...rows] = parseCsv(text);
  const index = new Map(header.map((h, i) => [h.trim().toLowerCase(), i]));
  const col = (row: string[], ...names: string[]) => {
    for (const n of names) {
      const i = index.get(n.toLowerCase());
      if (i !== undefined && row[i]?.trim()) return row[i].trim();
    }
    return "";
  };
  if (!index.has("birthday")) throw new ContactsFileError("no_birthday_column");

  return rows.map((row) => {
    const name = cleanName(
      col(row, "Name") ||
        joinName(col(row, "First Name", "Given Name"), col(row, "Middle Name", "Additional Name"), col(row, "Last Name", "Family Name")) ||
        col(row, "Nickname") ||
        col(row, "File As") ||
        col(row, "Organization Name", "Organization 1 - Name"),
    );
    const date = parseContactDate(col(row, "Birthday"), thisYear);
    const photoUrl = col(row, "Photo");
    return {
      name,
      birthday: date && name ? { name, ...date } : null,
      photo: /^https:\/\//i.test(photoUrl) ? { kind: "link", url: photoUrl } : null,
    } satisfies ParsedContact;
  });
}

// -------------------------------------------------------------- vCard ----

interface VcardLine {
  name: string;
  params: Map<string, string[]>;
  value: string;
}

/** Lines unfolded (RFC 6350 §3.2), and 2.1's quoted-printable soft breaks joined. */
function unfold(text: string): string[] {
  const raw = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of raw) {
    const last = out.length - 1;
    if ((line.startsWith(" ") || line.startsWith("\t")) && last >= 0) {
      out[last] += line.slice(1);
    } else if (last >= 0 && /QUOTED-PRINTABLE/i.test(out[last].split(":")[0]) && out[last].endsWith("=")) {
      out[last] = out[last].slice(0, -1) + line;
    } else if (last >= 0 && /^[A-Za-z0-9+/=]+$/.test(line) && /^(?:[^.:;]+\.)?PHOTO/i.test(out[last]) && !out[last].includes("://")) {
      // vCard 2.1 base64 continues on lines without the leading space.
      out[last] += line;
    } else {
      out.push(line);
    }
  }
  return out;
}

function parseLine(line: string): VcardLine | null {
  // The value starts after the first colon that is not inside a quoted parameter.
  let colon = -1;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const [rawName, ...rawParams] = line.slice(0, colon).split(";");
  const name = rawName.replace(/^[^.]*\./, "").toUpperCase(); // item1.BDAY → BDAY
  const params = new Map<string, string[]>();
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    // vCard 2.1 bare parameters: `PHOTO;JPEG;ENCODING=BASE64`, `TEL;HOME`.
    const key = (eq < 0 ? "TYPE" : p.slice(0, eq)).toUpperCase();
    const values = (eq < 0 ? p : p.slice(eq + 1)).split(",").map((v) => v.replace(/^"|"$/g, ""));
    params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  return { name, params, value: line.slice(colon + 1) };
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, c: string) => (c === "n" || c === "N" ? " " : c));
}

function decodeQuotedPrintable(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "=" && /^[0-9A-F]{2}$/i.test(value.slice(i + 1, i + 3))) {
      bytes.push(parseInt(value.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(value.charCodeAt(i) & 0xff);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function textValue(line: VcardLine): string {
  const encoding = (line.params.get("ENCODING") ?? []).map((e) => e.toUpperCase());
  const value = encoding.includes("QUOTED-PRINTABLE") ? decodeQuotedPrintable(line.value) : line.value;
  return unescapeText(value);
}

const IMAGE_TYPES: Record<string, string> = { JPEG: "image/jpeg", JPG: "image/jpeg", PNG: "image/png", GIF: "image/gif", WEBP: "image/webp", HEIC: "image/heic" };

function photoOf(line: VcardLine): ContactPhoto | null {
  const value = line.value.trim();
  const dataUri = /^data:(image\/[a-z0-9.+-]+)?(;[^,]*)?;base64,([\s\S]*)$/i.exec(value);
  if (dataUri) {
    const data = dataUri[3].replace(/\s+/g, "");
    return data && data.length <= MAX_EMBEDDED_PHOTO_CHARS ? { kind: "embedded", mime: dataUri[1] ?? "image/jpeg", data } : null;
  }
  const encoding = (line.params.get("ENCODING") ?? []).map((e) => e.toUpperCase());
  if (encoding.includes("B") || encoding.includes("BASE64")) {
    const data = value.replace(/\s+/g, "");
    const type = (line.params.get("TYPE") ?? []).map((t) => t.toUpperCase()).find((t) => IMAGE_TYPES[t] || t.startsWith("IMAGE/"));
    const mime = type ? (IMAGE_TYPES[type] ?? type.toLowerCase()) : "image/jpeg";
    return data && data.length <= MAX_EMBEDDED_PHOTO_CHARS ? { kind: "embedded", mime, data } : null;
  }
  if (/^https:\/\//i.test(value)) return { kind: "link", url: value };
  return null;
}

function parseVcards(text: string, thisYear: number): ParsedContact[] {
  const contacts: ParsedContact[] = [];
  let card: VcardLine[] | null = null;
  for (const raw of unfold(text)) {
    const line = parseLine(raw);
    if (!line) continue;
    if (line.name === "BEGIN" && line.value.trim().toUpperCase() === "VCARD") {
      card = [];
    } else if (line.name === "END" && line.value.trim().toUpperCase() === "VCARD") {
      if (card) contacts.push(contactOf(card, thisYear));
      card = null;
    } else card?.push(line);
  }
  return contacts;
}

function contactOf(lines: VcardLine[], thisYear: number): ParsedContact {
  const get = (name: string) => lines.find((l) => l.name === name);
  let name = get("FN") ? textValue(get("FN")!) : "";
  if (!name.trim() && get("N")) {
    // N: family;given;additional;prefix;suffix, split on the semicolons that are not escaped.
    const n = get("N")!;
    const parts = n.value.split(/(?<!\\);/).map((part) => textValue({ ...n, value: part }));
    name = joinName(parts[3], parts[1], parts[2], parts[0], parts[4]);
  }
  if (!name.trim() && get("NICKNAME")) name = textValue(get("NICKNAME")!);
  if (!name.trim() && get("ORG")) name = textValue(get("ORG")!).split(";")[0];
  name = cleanName(name);

  const bday = get("BDAY");
  const omit = bday?.params.get("X-APPLE-OMIT-YEAR")?.[0];
  const date = bday ? parseContactDate(bday.value, thisYear, omit ? Number(omit) : null) : null;

  // The first photo that is usable; a contact rarely has more than one.
  let photo: ContactPhoto | null = null;
  for (const l of lines) {
    if (l.name !== "PHOTO") continue;
    photo = photoOf(l);
    if (photo) break;
  }
  return { name, birthday: date && name ? { name, ...date } : null, photo };
}

// ------------------------------------------------------------- either ----

/** Reads a contacts export. Throws ContactsFileError when it is neither format. */
export function parseContactsFile(text: string, thisYear: number = new Date().getFullYear()): ParsedContactsFile {
  const body = text.replace(/^﻿/, "");
  if (!body.trim()) throw new ContactsFileError("empty");
  let parsed: ParsedContactsFile;
  if (/^\s*BEGIN:VCARD/im.test(body)) {
    parsed = { format: "vcard", contacts: parseVcards(body, thisYear) };
  } else {
    const firstLine = body.slice(0, body.search(/\r?\n/) >= 0 ? body.search(/\r?\n/) : body.length);
    if (!firstLine.includes(",")) throw new ContactsFileError("unknown_format");
    parsed = { format: "google-csv", contacts: parseGoogleCsv(body, thisYear) };
  }
  if (parsed.contacts.length === 0) throw new ContactsFileError("empty");
  parsed.contacts = parsed.contacts.slice(0, MAX_IMPORT_CONTACTS);
  return parsed;
}

// ----------------------------------------------------------- matching ----

export type ImportStatus = "new" | "no_birthday" | "exists";

/** What the family already has: a stored birthday's name, date and whether its year is known. */
export interface ExistingBirthday {
  name: string;
  /** `YYYY-MM-DD` as stored. */
  date: string;
  /** False when the stored year is a placeholder (see lib/birthday.ts hasBirthYear). */
  yearKnown: boolean;
}

export const nameKey = (name: string) => name.normalize("NFC").replace(/\s+/g, " ").trim().toLocaleLowerCase();

/**
 * Whether a contact's birthday is already in the list: the same name and the
 * same day. The years have to agree only when both are known: a birthday
 * entered without a year and the same one imported with it is the same
 * birthday, not a new one.
 */
export function sameBirthday(a: ContactBirthday, b: ExistingBirthday): boolean {
  if (nameKey(a.name) !== nameKey(b.name)) return false;
  const month = Number(b.date.slice(5, 7));
  const day = Number(b.date.slice(8, 10));
  if (a.month !== month || a.day !== day) return false;
  return a.year === null || !b.yearKnown || a.year === Number(b.date.slice(0, 4));
}

/**
 * Each contact's status for the preview. A contact that appears twice in the
 * file counts as there already the second time, so ticking everything never
 * adds one person twice.
 */
export function classifyContacts(contacts: readonly ParsedContact[], existing: readonly ExistingBirthday[]): ImportStatus[] {
  const seen: ExistingBirthday[] = [...existing];
  return contacts.map((c) => {
    if (!c.birthday) return "no_birthday";
    if (seen.some((e) => sameBirthday(c.birthday!, e))) return "exists";
    const { year, month, day } = c.birthday;
    seen.push({
      name: c.birthday.name,
      date: `${year ?? UNKNOWN_BIRTH_YEAR}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      yearKnown: year !== null,
    });
    return "new";
  });
}

/** The date the Integration API and the import route take: `YYYY-MM-DD`, or `--MM-DD` without a year. */
export function contactDateString(b: Omit<ContactBirthday, "name">): string {
  const md = `${String(b.month).padStart(2, "0")}-${String(b.day).padStart(2, "0")}`;
  return b.year === null ? `--${md}` : `${b.year}-${md}`;
}
