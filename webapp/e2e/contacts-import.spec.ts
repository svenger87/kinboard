import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import {
  classifyContacts,
  contactDateString,
  ContactsFileError,
  parseContactDate,
  parseContactsFile,
  sameBirthday,
} from "../src/lib/contacts-import";
import {
  BIRTHDAY_BUCKET,
  keepEmbeddedBirthdayPhoto,
  keepLinkedBirthdayPhoto,
  looksLikeLetterAvatar,
  type BirthdayPhotoDeps,
} from "../src/lib/birthday-photo";
import { cleanEntry, importBirthdays, type ImportDeps } from "../src/lib/birthday-import";
import { codeOnly } from "./source-helpers";

/**
 * #625: birthdays out of an address-book export — a Google Contacts CSV or a
 * vCard file — with their photos kept on this server, and birthdays without
 * a year stored so that no age is ever shown for them.
 *
 * The fixtures are written the way the exporters write: Google's CSV header
 * (2024 export), Google's vCard (photo as a link), an iPhone vCard 3.0
 * (photo inside, folded base64, Apple's X-APPLE-OMIT-YEAR), a vCard 4.0 with
 * a data: URI and `--MMDD`, and Android's vCard 2.1 (quoted-printable names,
 * base64 continued on unindented lines).
 */

const THIS_YEAR = 2026;
const TODAY = "2026-12-01";

const GOOGLE_HEADER =
  "First Name,Middle Name,Last Name,Phonetic First Name,Phonetic Middle Name,Phonetic Last Name,Name Prefix,Name Suffix,Nickname,File As,Organization Name,Organization Title,Organization Department,Birthday,Notes,Photo,Labels,E-mail 1 - Label,E-mail 1 - Value";

const googleCsv = [
  "﻿" + GOOGLE_HEADER,
  'Mia,,Weber,,,,,,,,,,,2018-03-05,,https://lh3.googleusercontent.com/contacts/AAA=s100,* myContacts ::: Family,,',
  'Jonas,,Weber,,,,,,,,,,,--07-14,"Notes over\ntwo lines, with a comma",,* myContacts ::: Family,,',
  ',,,,,,,,,,Rohrfix GmbH,,,,,,* myContacts,* Work,info@rohrfix.example',
  ',,,,,,,,,,,,,--02-29,,,* myContacts,,',
  'Bad,,Date,,,,,,,,,,,2018-02-30,,,* myContacts,,',
  '"Anne ""Annie""",,Schmidt,,,,,,,,,,,1950-12-24,,,* myContacts,,',
].join("\r\n");

test.describe("Google Contacts CSV", () => {
  test("names, dates with and without a year, the photo link, and who is skipped", () => {
    const parsed = parseContactsFile(googleCsv, THIS_YEAR);
    expect(parsed.format).toBe("google-csv");
    const byName = Object.fromEntries(parsed.contacts.map((c) => [c.name, c]));
    expect(byName["Mia Weber"].birthday).toEqual({ name: "Mia Weber", month: 3, day: 5, year: 2018 });
    expect(byName["Mia Weber"].photo).toEqual({ kind: "link", url: "https://lh3.googleusercontent.com/contacts/AAA=s100" });
    expect(byName["Jonas Weber"].birthday).toEqual({ name: "Jonas Weber", month: 7, day: 14, year: null });
    expect(byName["Rohrfix GmbH"].birthday).toBeNull(); // no birthday: skipped
    expect(byName["Bad Date"].birthday).toBeNull(); // 30 February: not a date
    expect(byName['Anne "Annie" Schmidt'].birthday?.year).toBe(1950);
    // A birthday with no name at all is no birthday anyone can read on the wall.
    expect(parsed.contacts.filter((c) => !c.name)).toHaveLength(1);
    expect(parsed.contacts.find((c) => !c.name)!.birthday).toBeNull();
    expect(parsed.contacts).toHaveLength(6);
  });

  test("the older export's Name / Given Name / Family Name columns work too", () => {
    const old = "Name,Given Name,Additional Name,Family Name,Birthday,Photo\nOma Helga,Helga,,Weber,1941-05-09,\n,Lena,,Krause,--11-30,";
    const parsed = parseContactsFile(old, THIS_YEAR);
    expect(parsed.contacts.map((c) => c.birthday)).toEqual([
      { name: "Oma Helga", month: 5, day: 9, year: 1941 },
      { name: "Lena Krause", month: 11, day: 30, year: null },
    ]);
  });

  test("a CSV without a Birthday column, and a file that is neither, are refused with a reason", () => {
    expect(() => parseContactsFile("First Name,Last Name\nA,B", THIS_YEAR)).toThrow(ContactsFileError);
    try {
      parseContactsFile("First Name,Last Name\nA,B", THIS_YEAR);
    } catch (e) {
      expect((e as ContactsFileError).reason).toBe("no_birthday_column");
    }
    for (const [text, reason] of [["hello", "unknown_format"], ["", "empty"], ["﻿  \n", "empty"]] as const) {
      try {
        parseContactsFile(text, THIS_YEAR);
        throw new Error("no throw");
      } catch (e) {
        expect((e as ContactsFileError).reason, JSON.stringify(text)).toBe(reason);
      }
    }
  });
});

// A real 1×1 JPEG, so the embedded photo decodes.
const JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const folded = (b64: string) => b64.match(/.{1,74}/g)!.join("\r\n ");

const iphone = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "PRODID:-//Apple Inc.//iPhone OS 17.5//EN",
  "N:Weber;Paul;;;",
  "FN:Paul Weber",
  "BDAY;X-APPLE-OMIT-YEAR=1604:1604-08-21",
  `PHOTO;ENCODING=b;TYPE=JPEG:${folded(JPEG_B64)}`,
  "END:VCARD",
  "BEGIN:VCARD",
  "VERSION:3.0",
  "N:Müller\\, Jr.;Karl;;;",
  "BDAY;VALUE=date:1979-04-30",
  "END:VCARD",
].join("\r\n");

const v4 = [
  "BEGIN:VCARD",
  "VERSION:4.0",
  "FN:Emma Lind",
  "BDAY:--0302",
  `PHOTO:data:image/jpeg;base64,${JPEG_B64}`,
  "END:VCARD",
  "BEGIN:VCARD",
  "VERSION:4.0",
  "FN:Noah Lind",
  "BDAY:20150611T000000Z",
  "item1.X-ABLABEL:x",
  "END:VCARD",
].join("\n");

const googleVcf = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "FN:Ida Weber",
  "N:Weber;Ida;;;",
  "BDAY:--10-03",
  "PHOTO:https://lh3.googleusercontent.com/contacts/BBB",
  "CATEGORIES:myContacts,Family",
  "END:VCARD",
].join("\r\n");

const android21 = [
  "BEGIN:VCARD",
  "VERSION:2.1",
  "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen;;;;",
  "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen Gro=C3=9F",
  "BDAY:1960-01-31",
  `PHOTO;ENCODING=BASE64;JPEG:${JPEG_B64.slice(0, 60)}`,
  JPEG_B64.slice(60),
  "",
  "END:VCARD",
].join("\r\n");

test.describe("vCard", () => {
  test("iPhone 3.0: Apple's year-omitted birthday has no year, and the folded photo is read whole", () => {
    const { format, contacts } = parseContactsFile(iphone, THIS_YEAR);
    expect(format).toBe("vcard");
    expect(contacts[0].birthday).toEqual({ name: "Paul Weber", month: 8, day: 21, year: null });
    expect(contacts[0].photo).toEqual({ kind: "embedded", mime: "image/jpeg", data: JPEG_B64 });
    // No FN: the name comes from N, with its escaped comma.
    expect(contacts[1].birthday).toEqual({ name: "Karl Müller, Jr.", month: 4, day: 30, year: 1979 });
    expect(contacts[1].photo).toBeNull();
  });

  test("4.0: --MMDD, a date-time, and a data: URI photo", () => {
    const { contacts } = parseContactsFile(v4, THIS_YEAR);
    expect(contacts[0].birthday).toEqual({ name: "Emma Lind", month: 3, day: 2, year: null });
    expect(contacts[0].photo).toEqual({ kind: "embedded", mime: "image/jpeg", data: JPEG_B64 });
    expect(contacts[1].birthday).toEqual({ name: "Noah Lind", month: 6, day: 11, year: 2015 });
  });

  test("Google's vCard: the photo is a link", () => {
    const { contacts } = parseContactsFile(googleVcf, THIS_YEAR);
    expect(contacts[0].birthday).toEqual({ name: "Ida Weber", month: 10, day: 3, year: null });
    expect(contacts[0].photo).toEqual({ kind: "link", url: "https://lh3.googleusercontent.com/contacts/BBB" });
  });

  test("Android 2.1: quoted-printable names and base64 continued on plain lines", () => {
    const { contacts } = parseContactsFile(android21, THIS_YEAR);
    expect(contacts[0].birthday).toEqual({ name: "Jürgen Groß", month: 1, day: 31, year: 1960 });
    expect(contacts[0].photo).toEqual({ kind: "embedded", mime: "image/jpeg", data: JPEG_B64 });
  });
});

test.describe("dates", () => {
  test("a year before 1900 or after this one is a stand-in, not a birth year", () => {
    expect(parseContactDate("1604-08-21", THIS_YEAR)).toEqual({ month: 8, day: 21, year: null });
    expect(parseContactDate("1601-01-01", THIS_YEAR)).toEqual({ month: 1, day: 1, year: null });
    expect(parseContactDate("2027-01-01", THIS_YEAR)).toEqual({ month: 1, day: 1, year: null });
    expect(parseContactDate("2026-01-01", THIS_YEAR)).toEqual({ month: 1, day: 1, year: 2026 });
    expect(parseContactDate("--02-29", THIS_YEAR)).toEqual({ month: 2, day: 29, year: null });
    expect(parseContactDate("2001-02-29", THIS_YEAR)).toBeNull();
    expect(parseContactDate("--13-01", THIS_YEAR)).toBeNull();
    expect(parseContactDate("5/3/1990", THIS_YEAR)).toBeNull();
    expect(contactDateString({ month: 3, day: 5, year: null })).toBe("--03-05");
    expect(contactDateString({ month: 3, day: 5, year: 1990 })).toBe("1990-03-05");
  });
});

test.describe("already there", () => {
  const existing = [
    { name: "Mia Weber", date: "2018-03-05", yearKnown: true },
    { name: "Jonas  weber", date: "2400-07-14", yearKnown: false },
    { name: "Oma", date: "1941-05-09", yearKnown: true },
  ];

  test("the same name and day; years must agree only when both are known", () => {
    const b = (name: string, month: number, day: number, year: number | null) => ({ name, month, day, year });
    expect(sameBirthday(b("mia weber", 3, 5, 2018), existing[0])).toBe(true);
    expect(sameBirthday(b("Mia Weber", 3, 5, null), existing[0])).toBe(true);
    expect(sameBirthday(b("Mia Weber", 3, 5, 2019), existing[0])).toBe(false);
    expect(sameBirthday(b("Mia Weber", 3, 6, 2018), existing[0])).toBe(false);
    expect(sameBirthday(b("Jonas Weber", 7, 14, 2016), existing[1])).toBe(true);
    expect(sameBirthday(b("Jonas", 7, 14, null), existing[1])).toBe(false);
  });

  test("the preview: new, already there, no birthday; a contact twice in the file counts once", () => {
    const { contacts } = parseContactsFile(googleCsv + "\r\nMia,,Weber,,,,,,,,,,,2018-03-05,,,,,\r\nNew,,Kid,,,,,,,,,,,2020-01-01,,,,,\r\nNew,,Kid,,,,,,,,,,,2020-01-01,,,,,", THIS_YEAR);
    const statuses = classifyContacts(contacts, existing);
    const pairs = contacts.map((c, i) => `${c.name}:${statuses[i]}`);
    expect(pairs).toEqual([
      "Mia Weber:exists",
      "Jonas Weber:exists",
      "Rohrfix GmbH:no_birthday",
      ":no_birthday",
      "Bad Date:no_birthday",
      'Anne "Annie" Schmidt:new',
      "Mia Weber:exists",
      "New Kid:new",
      "New Kid:exists",
    ]);
  });
});

// ------------------------------------------------------------- photos ----

async function letterAvatar(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#5c6bc0"/><text x="100" y="135" font-size="110" text-anchor="middle" fill="#ffffff" font-family="sans-serif">M</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Something photo-like: a face-ish blob on a shaded, noisy background. */
async function photoLike(plainBackground = false): Promise<Buffer> {
  const w = 160;
  const raw = Buffer.alloc(w * w * 3);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const inFace = (x - 80) ** 2 / 45 ** 2 + (y - 70) ** 2 / 55 ** 2 < 1;
      const inBody = y > 115 && Math.abs(x - 80) < 60;
      let [r, g, b] = plainBackground ? [235, 235, 232] : [90 + x / 2, 120 + y / 3, 160 - x / 4];
      if (inFace) [r, g, b] = [200 + 30 * Math.sin(x / 7), 150 + 25 * Math.cos(y / 9), 120 + 20 * rnd()];
      if (inBody) [r, g, b] = [40 + 60 * rnd(), 60 + y / 4, 110 + 40 * Math.sin(x / 5)];
      const n = plainBackground && !inFace && !inBody ? 0 : 18 * (rnd() - 0.5);
      raw[i] = Math.max(0, Math.min(255, r + n));
      raw[i + 1] = Math.max(0, Math.min(255, g + n));
      raw[i + 2] = Math.max(0, Math.min(255, b + n));
    }
  }
  return sharp(raw, { raw: { width: w, height: w, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
}

async function tiny(buf: Buffer): Promise<Buffer> {
  return sharp(buf).resize(32, 32, { fit: "fill" }).removeAlpha().raw().toBuffer();
}

test.describe("Google's letter placeholders", () => {
  test("a letter on a flat colour is a placeholder; a photo is not, also one on a plain wall", async () => {
    expect(looksLikeLetterAvatar(await tiny(await letterAvatar()))).toBe(true);
    expect(looksLikeLetterAvatar(await tiny(await photoLike()))).toBe(false);
    expect(looksLikeLetterAvatar(await tiny(await photoLike(true)))).toBe(false);
  });
});

function photoDeps(respond: (url: string) => Response | Promise<Response>) {
  const stored: { key: string; bytes: Uint8Array }[] = [];
  const fetched: string[] = [];
  const deps: BirthdayPhotoDeps = {
    fetchRemote: async (url) => {
      fetched.push(url);
      return respond(url);
    },
    store: async (key, bytes) => {
      stored.push({ key, bytes });
    },
  };
  return { deps, stored, fetched };
}

const FAMILY = "11111111-1111-4111-8111-111111111111";

test.describe("keeping a photo", () => {
  test("a linked photo is fetched once, scaled to WebP and stored under a random name in birthday-images", async () => {
    const jpeg = await photoLike();
    const { deps, stored, fetched } = photoDeps(() => new Response(new Uint8Array(jpeg), { headers: { "content-type": "image/jpeg" } }));
    const out = await keepLinkedBirthdayPhoto("https://lh3.googleusercontent.com/contacts/AAA", FAMILY, deps);
    expect(out.url).toMatch(new RegExp(`^/storage/v1/object/public/${BIRTHDAY_BUCKET}/${FAMILY}/[0-9a-f]{32}\\.webp$`));
    expect(fetched).toEqual(["https://lh3.googleusercontent.com/contacts/AAA"]);
    expect(stored).toHaveLength(1);
    const meta = await sharp(Buffer.from(stored[0].bytes)).metadata();
    expect(meta.format).toBe("webp");
  });

  test("a link that fails, is no picture, or is a letter placeholder leaves no photo and stores nothing", async () => {
    const avatar = await letterAvatar();
    const cases: [string, () => Response | Promise<Response>, string][] = [
      ["403", () => new Response("denied", { status: 403 }), "failed"],
      ["html", () => new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } }), "failed"],
      ["garbage", () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }), "failed"],
      ["network", () => { throw new TypeError("fetch failed"); }, "failed"],
      ["placeholder", () => new Response(new Uint8Array(avatar), { headers: { "content-type": "image/png" } }), "placeholder"],
    ];
    for (const [label, respond, reason] of cases) {
      const { deps, stored } = photoDeps(respond);
      const out = await keepLinkedBirthdayPhoto("https://lh3.googleusercontent.com/x", FAMILY, deps);
      expect(out, label).toEqual({ url: null, reason });
      expect(stored, label).toHaveLength(0);
    }
  });

  test("an embedded photo is decoded and stored; broken base64 or a placeholder is no photo", async () => {
    const { deps, stored, fetched } = photoDeps(() => {
      throw new Error("an embedded photo must not fetch");
    });
    const ok = await keepEmbeddedBirthdayPhoto((await photoLike()).toString("base64"), FAMILY, deps);
    expect(ok.url).toContain(`/${BIRTHDAY_BUCKET}/${FAMILY}/`);
    expect(await keepEmbeddedBirthdayPhoto("not base64 !!", FAMILY, deps)).toEqual({ url: null, reason: "failed" });
    expect(await keepEmbeddedBirthdayPhoto(Buffer.from("plain text").toString("base64"), FAMILY, deps)).toEqual({ url: null, reason: "failed" });
    expect(await keepEmbeddedBirthdayPhoto((await letterAvatar()).toString("base64"), FAMILY, deps)).toEqual({ url: null, reason: "placeholder" });
    expect(stored).toHaveLength(1);
    expect(fetched).toHaveLength(0);
  });
});

// ------------------------------------------------------------- import ----

type Row = Record<string, unknown>;

function fakeDb(existing: Row[]) {
  const birthdays: Row[] = existing.map((r) => ({ deleted_at: null, ...r }));
  const selects: [string, unknown][][] = [];
  const db = {
    from(table: string) {
      expect(table).toBe("birthdays");
      const filters: [string, unknown][] = [];
      const chain: any = {
        select: () => chain,
        eq: (c: string, v: unknown) => (filters.push([c, v]), chain),
        is: (c: string, v: unknown) => (filters.push([c, v]), chain),
        then: (resolve: (v: unknown) => void) => {
          selects.push(filters);
          resolve({ data: birthdays.filter((r) => filters.every(([c, v]) => (r[c] ?? null) === v)), error: null });
        },
        insert: (rows: Row[]) => ({
          select: async () => {
            const added = rows.map((r, i) => ({ id: `new-${birthdays.length + i}`, deleted_at: null, ...r }));
            birthdays.push(...added);
            return { data: added, error: null };
          },
        }),
      };
      return chain;
    },
  };
  return { db, birthdays, selects };
}

test.describe("POST /api/birthdays/import", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const base = [
    { family_id: FAMILY, name: "Mia Weber", date: "2018-03-05", year_known: true },
    { family_id: OTHER, name: "Oma", date: "1941-05-09", year_known: true },
    { family_id: FAMILY, name: "Binned", date: "1990-01-01", year_known: true, deleted_at: "2026-11-01T00:00:00Z" },
  ];

  test("new rows are written to the session's family, without a year as 2400; the ones already there are left out", async () => {
    const { db, birthdays, selects } = fakeDb(base);
    const deps: ImportDeps = {
      db,
      keepLinked: async () => ({ url: "/storage/v1/object/public/birthday-images/f/a.webp" }),
      keepEmbedded: async () => ({ url: null, reason: "placeholder" }),
    };
    const out = await importBirthdays(FAMILY, [
      { name: "Mia Weber", date: "--03-05" }, // already there, year or not
      { name: " Jonas   Weber ", date: "--07-14", photo: { kind: "link", url: "https://lh3.googleusercontent.com/x" } },
      { name: "Oma", date: "1941-05-09", photo: { kind: "embedded", data: "AAAA" } }, // another family's Oma is not ours
      { name: "Binned", date: "1990-01-01" }, // in the recycle bin: comes in again
      { name: "Leap", date: "--02-29" },
      { name: "Jonas Weber", date: "--07-14" }, // twice in one batch
      { name: "", date: "2000-01-01" },
      { name: "Future", date: "2027-01-01" },
      { name: "Bad", date: "2001-02-29" },
      { name: "Baby", date: "2026-11-30" },
      "nonsense",
    ], TODAY, deps);
    expect(out.results.map((r) => r.status)).toEqual(["exists", "added", "added", "added", "added", "exists", "invalid", "invalid", "invalid", "added", "invalid"]);
    expect(out).toMatchObject({ added: 5, exists: 2, invalid: 4, photos: { kept: 1, placeholder: 1, failed: 0 } });
    // Only this family's live rows were compared against.
    expect(selects[0]).toEqual([["family_id", FAMILY], ["deleted_at", null]]);
    const added = birthdays.slice(base.length);
    expect(added.every((r) => r.family_id === FAMILY && r.person_id === null && r.notify_days_before === 7)).toBe(true);
    expect(added.map((r) => [r.name, r.date, r.image_url])).toEqual([
      ["Jonas Weber", "2400-07-14", "/storage/v1/object/public/birthday-images/f/a.webp"],
      ["Oma", "1941-05-09", null],
      ["Binned", "1990-01-01", null],
      ["Leap", "2400-02-29", null],
      ["Baby", "2026-11-30", null],
    ]);
  });

  test("a photo that cannot be had never fails the import", async () => {
    const { db, birthdays } = fakeDb([]);
    const out = await importBirthdays(FAMILY, [
      { name: "A", date: "2010-01-01", photo: { kind: "link", url: "https://lh3.googleusercontent.com/gone" } },
      { name: "B", date: "2010-01-02", photo: { kind: "embedded", data: "////" } },
    ], TODAY, {
      db,
      photos: {
        fetchRemote: async () => new Response("", { status: 404 }),
        store: async () => {
          throw new Error("must not store");
        },
      },
    });
    expect(out).toMatchObject({ added: 2, photos: { kept: 0, failed: 2 } });
    expect(birthdays.map((r) => r.image_url)).toEqual([null, null]);
  });

  test("photos kept for rows that could not be written are removed again", async () => {
    const removed: string[][] = [];
    const db = {
      from: () => {
        const chain: any = {
          select: () => chain, eq: () => chain, is: () => chain,
          then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
          insert: () => ({ select: async () => ({ data: null, error: new Error("insert failed") }) }),
        };
        return chain;
      },
    };
    await expect(importBirthdays(FAMILY, [{ name: "A", date: "2010-01-01", photo: { kind: "link", url: "https://example.org/a.jpg" } }], TODAY, {
      db,
      keepLinked: async () => ({ url: `/storage/v1/object/public/birthday-images/${FAMILY}/k.webp` }),
      removePhotos: async (urls) => {
        removed.push(urls);
      },
    })).rejects.toThrow("insert failed");
    expect(removed).toEqual([[`/storage/v1/object/public/birthday-images/${FAMILY}/k.webp`]]);
  });

  test("a photo link that is not https, or a family_id in the body, is ignored", () => {
    const e = cleanEntry({ name: "A", date: "2010-01-01", family_id: "x", photo: { kind: "link", url: "http://10.0.0.1/x.jpg" } }, TODAY);
    expect(e).toMatchObject({ photo: null, date: "2010-01-01" });
    expect(e).not.toHaveProperty("family_id");
  });

  test("the route takes the family from the session and batches of at most 20", () => {
    const src = codeOnly(readFileSync(join(__dirname, "..", "src", "app", "api", "birthdays", "import", "route.ts"), "utf8"));
    expect(src).toContain("requireSession(request)");
    expect(src).toContain("auth.session.familyId");
    expect(src).not.toMatch(/body\??\.family_id/);
    expect(src).toContain("MAX_IMPORT_BATCH");
    // The body is read with a cap, never parsed whole first.
    expect(src).toContain("readUpTo(request, MAX_IMPORT_BODY_BYTES)");
    expect(src).not.toContain("request.json(");
  });
});
