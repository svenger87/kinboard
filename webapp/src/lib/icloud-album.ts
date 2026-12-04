/**
 * iCloud Shared Albums as a photo source.
 *
 * Apple publishes no photo API. What it does publish is the endpoint its own
 * shared-album web player uses, and that is enough: create a Shared Album on
 * an iPhone, turn on "Public Website", and the link it gives you is readable
 * by anything that can speak JSON. No Apple ID, no password, no 2FA, no
 * developer account — and it follows the album, so a photo added on a phone
 * appears on the wall.
 *
 * This is an unofficial interface. It is stable enough that a small industry
 * of photo frames depends on it, but Apple owes us nothing, so every failure
 * path here degrades to "no photos" rather than to an exception.
 *
 * THE THREE THINGS THAT MAKE IT AWKWARD
 *
 * 1. The album lives on one of many shards (p23-, p64-, …). The right one is
 *    encoded in the token, but the server also tells you: ask the wrong shard
 *    and it answers 330 with the correct host. Following the redirect is
 *    simpler and more durable than reimplementing Apple's base62 scheme.
 * 2. Metadata and image URLs are two different calls. `webstream` lists the
 *    photos and their derivatives; `webasseturls` turns checksums into signed
 *    URLs.
 * 3. Those URLs expire, in about an hour. Nothing here caches them, and
 *    callers must not store them — the photo list is re-fetched instead.
 */

const ICLOUD_TIMEOUT_MS = 15_000;
const DEFAULT_PARTITION = "p01";

export interface IcloudDerivative {
  checksum: string;
  fileSize: number;
  width: number;
  height: number;
}

export interface IcloudPhoto {
  guid: string;
  caption: string | null;
  /** ISO-ish string as Apple returns it. */
  dateCreated: string | null;
  derivatives: IcloudDerivative[];
}

export interface IcloudAlbum {
  streamName: string;
  photos: IcloudPhoto[];
  /** The host that answered — reuse it for the asset-url call. */
  host: string;
}

export interface IcloudResolvedPhoto {
  id: string;
  caption: string | null;
  dateCreated: string | null;
  /**
   * The taken-at place's own UTC offset in seconds, when the album's
   * records carry it (CloudKit assets do): the screensaver adds it to
   * dateCreated so the day it names is the day it was where the photo
   * was taken, not the day it was at the wall.
   */
  dateCreatedUtcOffsetSec?: number | null;
  /**
   * Where the photo was taken, decoded from the asset's locationEnc —
   * SERVER-SIDE ONLY. Callers resolve it to a place name and must never
   * hand the coordinates to a client, a log, or a store.
   */
  locationCoords?: { lat: number; lng: number } | null;
  url: string;
  width: number;
  height: number;
}

/**
 * Pull the album token out of whatever the owner pasted.
 *
 * Apple hands out `https://www.icloud.com/sharedalbum/#B0x5CjqPFhOZ1B` and
 * `https://share.icloud.com/photos/B0x5CjqPFhOZ1B`, and people paste both, plus
 * the bare token. Tokens start with a capital letter and are otherwise
 * alphanumeric.
 */
export function parseAlbumToken(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  // Bare token
  if (/^[A-Z][0-9A-Za-z]{9,}$/.test(raw)) return raw;

  try {
    const url = new URL(raw);
    // Suffix, not substring: `endsWith("icloud.com")` is also true of
    // `evilicloud.com`, which is a domain anyone can register.
    const host = url.hostname.toLowerCase();
    if (host !== "icloud.com" && !host.endsWith(".icloud.com")) return null;
    // #token on the classic link, or the last path segment on the share link.
    const fromHash = url.hash.replace(/^#/, "");
    if (/^[A-Z][0-9A-Za-z]{9,}$/.test(fromHash)) return fromHash;
    const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
    if (/^[A-Z][0-9A-Za-z]{9,}$/.test(last)) return last;
    return null;
  } catch {
    return null;
  }
}

function baseUrl(host: string, token: string): string {
  return `https://${host}/${token}/sharedstreams`;
}

async function postJson(url: string, body: unknown): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ICLOUD_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Largest derivative wins — a wall display is not the place to show the 320px one. */
export function pickBestDerivative(derivatives: IcloudDerivative[]): IcloudDerivative | null {
  if (derivatives.length === 0) return null;
  return [...derivatives].sort(
    (a, b) => b.height * b.width - a.height * a.width || b.fileSize - a.fileSize,
  )[0];
}

/** Shape Apple's `derivatives` map into a list, dropping the unusable ones. */
export function parseDerivatives(raw: unknown): IcloudDerivative[] {
  if (!raw || typeof raw !== "object") return [];
  const out: IcloudDerivative[] = [];
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const d = value as Record<string, unknown>;
    const checksum = typeof d.checksum === "string" ? d.checksum : null;
    if (!checksum) continue;
    out.push({
      checksum,
      fileSize: Number(d.fileSize) || 0,
      width: Number(d.width) || 0,
      height: Number(d.height) || 0,
    });
  }
  return out;
}

/** Parse a `webstream` response body. Exported for the tests. */
export function parseWebstream(body: unknown, host: string): IcloudAlbum {
  const data = (body ?? {}) as Record<string, unknown>;
  const photos = Array.isArray(data.photos) ? data.photos : [];

  return {
    streamName: typeof data.streamName === "string" ? data.streamName : "iCloud album",
    host,
    photos: photos
      .map((p): IcloudPhoto | null => {
        const photo = p as Record<string, unknown>;
        const guid = typeof photo.photoGuid === "string" ? photo.photoGuid : null;
        if (!guid) return null;
        const derivatives = parseDerivatives(photo.derivatives);
        if (derivatives.length === 0) return null;
        return {
          guid,
          caption: typeof photo.caption === "string" && photo.caption ? photo.caption : null,
          dateCreated:
            typeof photo.dateCreated === "string" ? photo.dateCreated : null,
          derivatives,
        };
      })
      .filter((p): p is IcloudPhoto => p !== null),
  };
}

/**
 * Fetch the album metadata, following the shard redirect once.
 *
 * A 330 carries the correct host in the body; asking that host is the entire
 * handshake. One hop only — a server that keeps redirecting is broken, and a
 * loop here would hang a screensaver.
 */
export async function fetchAlbum(token: string): Promise<IcloudAlbum> {
  let host = `${DEFAULT_PARTITION}-sharedstreams.icloud.com`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await postJson(`${baseUrl(host, token)}/webstream`, { streamCtag: null });

    if (res.status === 330) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const next = body["X-Apple-MMe-Host"];
      if (typeof next === "string" && isIcloudHost(next) && attempt === 0) {
        host = next.toLowerCase();
        continue;
      }
      throw new Error("icloud: redirected without a usable host");
    }

    if (res.status === 404) {
      throw new Error("icloud: album not found — is the public website still on?");
    }
    if (!res.ok) {
      throw new Error(`icloud: webstream returned ${res.status}`);
    }

    return parseWebstream(await res.json(), host);
  }

  throw new Error("icloud: too many redirects");
}

/** Turn `webasseturls` output into checksum → URL. Exported for the tests. */
export function parseAssetUrls(body: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const items = (body as Record<string, unknown> | null)?.items;
  if (!items || typeof items !== "object") return out;

  for (const [checksum, value] of Object.entries(items as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    const location = typeof item.url_location === "string" ? item.url_location : null;
    const path = typeof item.url_path === "string" ? item.url_path : null;
    if (!location || !path) continue;
    out.set(checksum, `https://${location}${path}`);
  }
  return out;
}

/**
 * The whole read, end to end: metadata, then signed URLs, then a flat list.
 *
 * One function because the two calls are not independently useful — a caller
 * that has metadata without URLs has nothing to show.
 */
export async function getSharedAlbumPhotos(
  token: string,
  limit = 100,
  format: IcloudAlbumFormat = "legacy",
): Promise<{ streamName: string; photos: IcloudResolvedPhoto[] }> {
  if (format === "cloudkit") return fetchCloudKitPhotos(token, limit);
  const album = await fetchAlbum(token);

  // Newest first: a shared album is chronological and the recent end is the
  // interesting one.
  const ordered = [...album.photos].sort((a, b) =>
    (b.dateCreated ?? "").localeCompare(a.dateCreated ?? ""),
  );
  const wanted = ordered.slice(0, limit);

  const chosen = wanted
    .map((photo) => ({ photo, derivative: pickBestDerivative(photo.derivatives) }))
    .filter((x): x is { photo: IcloudPhoto; derivative: IcloudDerivative } => x.derivative !== null);

  const photos: IcloudResolvedPhoto[] = [];
  const CHUNK = 100;

  for (let i = 0; i < chosen.length; i += CHUNK) {
    const slice = chosen.slice(i, i + CHUNK);
    const res = await postJson(`${baseUrl(album.host, token)}/webasseturls`, {
      photoGuids: slice.map((s) => s.photo.guid),
    });
    if (!res.ok) continue;
    const urls = parseAssetUrls(await res.json());

    for (const { photo, derivative } of slice) {
      const url = urls.get(derivative.checksum);
      if (!url) continue;
      photos.push({
        id: photo.guid,
        caption: photo.caption,
        dateCreated: photo.dateCreated,
        url,
        width: derivative.width,
        height: derivative.height,
      });
    }
  }

  return { streamName: album.streamName, photos };
}

// ── CloudKit shared albums ───────────────────────────────────────────
//
// iOS/macOS 26 retired Shared Streams: the current share link is
// `photos.icloud.com/shared/album/<token>` and the album lives in
// CloudKit, not on the sharedstreams shards — the legacy calls answer
// 404 for these tokens. CloudKit Web Services still needs no account:
// `records/resolve` trades the link's shortGUID for the shared zone plus
// a short-lived anonymous token, and `records/query` on the CPL index
// returns each photo's master record with signed download URLs inline.
// The URLs expire like the legacy ones, so nothing here caches either.

export type IcloudAlbumFormat = "legacy" | "cloudkit";

export function parseAlbumLink(
  input: string,
): { token: string; format: IcloudAlbumFormat } | null {
  const raw = input.trim();
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (host === "icloud.com" || host.endsWith(".icloud.com")) {
      const seg = url.pathname.split("/").filter(Boolean);
      const i = seg.indexOf("album");
      if (
        i > 0 &&
        seg[i - 1] === "shared" &&
        seg[i + 1] &&
        /^[0-9A-Za-z_-]{10,}$/.test(seg[i + 1])
      ) {
        return { token: seg[i + 1], format: "cloudkit" };
      }
    }
  } catch {
    // Not a URL at all — try the legacy shapes below.
  }
  const token = parseAlbumToken(raw);
  return token ? { token, format: "legacy" } : null;
}

const CK_HOST = "https://ckdatabasews.icloud.com";

// ── CPL's encoded fields ─────────────────────────────────────────────
//
// CloudKit assets carry some facts only in CPL's *Enc fields —
// locationEnc, filenameEnc, timeZoneNameEnc and friends. Each is a
// base64 string holding a binary plist; locationEnc's is a flat
// dictionary of the location's parts (lat, lon, alt, horzAcc, …), the
// shape CoreLocation serialises. The reader below walks just enough
// bplist to reach that dictionary. Anything malformed is "no
// location", never an exception — a photo with an unreadable location
// is still a photo.

/** Read a big-endian integer of `size` bytes at `pos`; throws when out of bounds. */
function bplistInt(buf: Buffer, pos: number, size: number): number {
  if (pos < 0 || size < 0 || pos + size > buf.length) throw new Error("bplist: out of bounds");
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i];
  return v;
}

/** Parse a binary plist into plain values (data stays a Buffer). Throws on anything malformed. */
function parseBplist(buf: Buffer): unknown {
  if (buf.length < 32 || buf.subarray(0, 6).toString("latin1") !== "bplist") {
    throw new Error("bplist: bad header");
  }
  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const numObjects = bplistInt(buf, trailer + 8, 8);
  const topObject = bplistInt(buf, trailer + 16, 8);
  const offsetTable = bplistInt(buf, trailer + 24, 8);
  if (numObjects < 1 || numObjects > 100_000 || offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) {
    throw new Error("bplist: implausible trailer");
  }
  const offsets: number[] = [];
  for (let i = 0; i < numObjects; i++) offsets.push(bplistInt(buf, offsetTable + i * offsetSize, offsetSize));

  const parseObject = (index: number, depth: number): unknown => {
    if (depth > 16 || index < 0 || index >= numObjects) throw new Error("bplist: bad reference");
    const pos = offsets[index];
    if (pos === undefined || pos >= buf.length) throw new Error("bplist: bad offset");
    const marker = buf[pos];
    const type = marker >> 4;
    const info = marker & 0x0f;
    let p = pos + 1;
    const readLength = (): number => {
      if (info !== 0x0f) return info;
      const lenMarker = buf[p];
      if (lenMarker === undefined || lenMarker >> 4 !== 0x1) throw new Error("bplist: bad length");
      const nbytes = 2 ** (lenMarker & 0x0f);
      const len = bplistInt(buf, p + 1, nbytes);
      p += 1 + nbytes;
      return len;
    };
    switch (type) {
      case 0x0:
        return info === 0x9 ? true : info === 0x8 ? false : null;
      case 0x1:
        return bplistInt(buf, p, 2 ** info);
      case 0x2: {
        const n = 2 ** info;
        if (n === 8) return buf.readDoubleBE(p);
        if (n === 4) return buf.readFloatBE(p);
        throw new Error("bplist: bad real");
      }
      case 0x3:
        // Seconds since 2001-01-01, as a double.
        if (p + 8 > buf.length) throw new Error("bplist: date out of bounds");
        return new Date(buf.readDoubleBE(p) * 1000 + Date.UTC(2001, 0, 1));
      case 0x4: {
        const len = readLength();
        if (p + len > buf.length) throw new Error("bplist: data out of bounds");
        return buf.subarray(p, p + len);
      }
      case 0x5: {
        const len = readLength();
        if (p + len > buf.length) throw new Error("bplist: string out of bounds");
        return buf.subarray(p, p + len).toString("latin1");
      }
      case 0x6: {
        const len = readLength();
        if (p + len * 2 > buf.length) throw new Error("bplist: string out of bounds");
        let s = "";
        for (let i = 0; i < len; i++) s += String.fromCharCode(buf.readUInt16BE(p + i * 2));
        return s;
      }
      case 0x8:
        return { uid: bplistInt(buf, p, info + 1) };
      case 0xa: {
        const len = readLength();
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) out.push(parseObject(bplistInt(buf, p + i * refSize, refSize), depth + 1));
        return out;
      }
      case 0xd: {
        const len = readLength();
        const out: Record<string, unknown> = {};
        for (let i = 0; i < len; i++) {
          const key = parseObject(bplistInt(buf, p + i * refSize, refSize), depth + 1);
          const value = parseObject(bplistInt(buf, p + (len + i) * refSize, refSize), depth + 1);
          if (typeof key === "string") out[key] = value;
        }
        return out;
      }
      default:
        throw new Error("bplist: unknown type");
    }
  };

  return parseObject(topObject, 0);
}

/**
 * Where a CloudKit asset was taken, from its `locationEnc` field, or
 * null when the field is absent, unreadable, or holds no plausible
 * position. The coordinates this returns are server-side only — see
 * IcloudResolvedPhoto.locationCoords.
 */
export function decodeCloudKitLocation(value: unknown): { lat: number; lng: number } | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const root = parseBplist(Buffer.from(value, "base64"));
    if (!root || typeof root !== "object" || Array.isArray(root) || Buffer.isBuffer(root)) return null;
    const { lat, lon } = root as Record<string, unknown>;
    if (typeof lat !== "number" || typeof lon !== "number") return null;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    if (lat === 0 && lon === 0) return null;
    return { lat, lng: lon };
  } catch {
    return null;
  }
}

/**
 * A host name on Apple's iCloud domain, and nothing else. The server follows
 * hosts that Apple's responses name (the legacy shard redirect, CloudKit's
 * database partition); checking them keeps a malformed or hostile answer from
 * pointing Tiedenwerk's server at some other machine.
 */
export function isIcloudHost(host: unknown): host is string {
  if (typeof host !== "string") return false;
  const h = host.trim().toLowerCase();
  return /^([a-z0-9-]+\.)*icloud\.com$/.test(h) && !h.startsWith(".");
}

/** The partition CloudKit names, as an https origin on iCloud, or the default host. */
export function cloudKitOrigin(raw: unknown): string {
  if (typeof raw !== "string" || !raw) return CK_HOST;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !isIcloudHost(url.hostname)) return CK_HOST;
    return `https://${url.hostname.toLowerCase()}`;
  } catch {
    return CK_HOST;
  }
}
const CK_CONTAINER = "com.apple.photos.cloud";
// Telemetry parameters the web app sends; the server accepts any value.
const CK_PARAMS = "clientBuildNumber=2620BuildBeta48&clientMasteringNumber=2620BuildBeta48";
const CK_INDEX = "CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted";

interface CkField {
  value?: unknown;
}
export interface CkRecord {
  recordName?: string;
  recordType?: string;
  created?: { timestamp?: number };
  fields?: Record<string, CkField | undefined>;
}

async function ckPost(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await postJson(url, body);
  if (!res.ok) throw new Error(`icloud: cloudkit returned ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function resolveCloudKitAlbum(token: string): Promise<{
  streamName: string;
  partition: string;
  accessToken: string;
  zone: { zoneName: string; ownerRecordName?: string; zoneType?: string };
}> {
  const data = await ckPost(
    `${CK_HOST}/database/1/${CK_CONTAINER}/production/public/records/resolve?${CK_PARAMS}`,
    { shortGUIDs: [{ value: token }] },
  );
  const results = data.results as Array<Record<string, unknown>> | undefined;
  const first = results?.[0];
  const zone = first?.zoneID as
    | { zoneName?: string; ownerRecordName?: string; zoneType?: string }
    | undefined;
  const access = first?.anonymousPublicAccess as
    | { token?: string; databasePartition?: string }
    | undefined;
  if (!zone?.zoneName || !access?.token) {
    throw new Error("icloud: album not found \u2014 is the public website still on?");
  }
  const share = first?.share as { fields?: Record<string, CkField | undefined> } | undefined;
  const title = share?.fields?.["cloudkit.title"]?.value;
  const partitionRaw = access.databasePartition;
  return {
    streamName: typeof title === "string" && title ? title : "iCloud Album",
    partition: cloudKitOrigin(partitionRaw),
    accessToken: access.token,
    zone: { zoneName: zone.zoneName, ownerRecordName: zone.ownerRecordName, zoneType: zone.zoneType },
  };
}

export async function fetchCloudKitPhotos(
  token: string,
  limit = 100,
): Promise<{ streamName: string; photos: IcloudResolvedPhoto[] }> {
  const { streamName, partition, accessToken, zone } = await resolveCloudKitAlbum(token);
  const url =
    `${partition}/database/1/${CK_CONTAINER}/production/shared/records/query?${CK_PARAMS}` +
    `&publicAccessAuthToken=${encodeURIComponent(accessToken)}`;
  const zoneID = {
    zoneName: zone.zoneName,
    ownerRecordName: zone.ownerRecordName ?? "",
    zoneType: zone.zoneType ?? "REGULAR_CUSTOM_ZONE",
  };

  const masters = new Map<string, CkRecord>();
  const assetOrder: {
    master: string;
    date: number | null;
    locationEnc?: unknown;
    tzOffsetSec: number | null;
  }[] = [];
  let marker: string | undefined;
  for (let page = 0; page < 25; page++) {
    const data = await ckPost(url, {
      query: {
        recordType: CK_INDEX,
        filterBy: [
          {
            fieldName: "direction",
            comparator: "EQUALS",
            fieldValue: { value: "DESCENDING", type: "STRING" },
          },
        ],
      },
      zoneID,
      resultsLimit: 200,
      ...(marker ? { continuationMarker: marker } : {}),
    });
    const records = (data.records as CkRecord[] | undefined) ?? [];
    for (const rec of records) {
      if (rec.recordType === "CPLMaster" && rec.recordName) {
        masters.set(rec.recordName, rec);
      } else if (rec.recordType === "CPLAsset") {
        const ref = rec.fields?.masterRef?.value as { recordName?: string } | undefined;
        const when = rec.fields?.assetDate?.value ?? rec.fields?.addedDate?.value;
        const tz = rec.fields?.timeZoneOffset?.value;
        if (ref?.recordName) {
          assetOrder.push({
            master: ref.recordName,
            date: typeof when === "number" ? when : null,
            locationEnc: rec.fields?.locationEnc?.value,
            tzOffsetSec: typeof tz === "number" && Number.isFinite(tz) && Math.abs(tz) <= 14 * 3600 ? tz : null,
          });
        }
      }
    }
    marker = typeof data.continuationMarker === "string" ? data.continuationMarker : undefined;
    // Stop once enough photos are in hand. Videos are skipped later, so they
    // must not count towards the limit, or a video-heavy album comes up short.
    let usable = 0;
    for (const rec of masters.values()) if (!isCloudKitVideo(rec)) usable++;
    if (!marker || usable >= limit) break;
  }

  const photos: IcloudResolvedPhoto[] = [];
  const seen = new Set<string>();
  const push = (rec: CkRecord, date: number | null, asset?: { locationEnc?: unknown; tzOffsetSec?: number | null }) => {
    if (!rec.recordName || seen.has(rec.recordName) || photos.length >= limit) return;
    seen.add(rec.recordName);
    const photo = cloudKitPhoto(rec, date, asset);
    if (photo) photos.push(photo);
  };
  for (const a of assetOrder) {
    const rec = masters.get(a.master);
    if (rec) push(rec, a.date, a);
  }
  // Masters whose asset record fell outside the fetched pages still count.
  for (const rec of masters.values()) push(rec, null);
  return { streamName, photos };
}

function isCloudKitVideo(rec: CkRecord): boolean {
  const v = rec.fields?.itemType?.value;
  const itemType = typeof v === "string" ? v.toLowerCase() : "";
  // Apple's UTIs: com.apple.quicktime-movie, public.mpeg-4, public.avi, …
  return /movie|video|quicktime|mpeg-?4|\bavi\b|m4v/.test(itemType);
}

/** One CloudKit master record as a photo, or null for a video or a record with no usable rendition. Exported for the tests. */
export function cloudKitPhoto(
  rec: CkRecord,
  assetDateMs: number | null,
  asset?: { locationEnc?: unknown; tzOffsetSec?: number | null },
): IcloudResolvedPhoto | null {
  const f = rec.fields ?? {};
  if (isCloudKitVideo(rec)) return null;
  // JPEG derivatives first: browsers cannot render the HEIC original.
  // Smallest that still covers a wall display, else the largest available.
  const cands: { url: string; width: number; height: number; jpeg: boolean }[] = [];
  for (const [k, fv] of Object.entries(f)) {
    if (!k.startsWith("res") || !k.endsWith("Res") || k.includes("Vid")) continue;
    const v = fv?.value as { downloadURL?: string } | undefined;
    if (!v?.downloadURL) continue;
    const base = k.slice(0, -3);
    const w = f[`${base}Width`]?.value;
    const h = f[`${base}Height`]?.value;
    cands.push({
      url: v.downloadURL,
      width: typeof w === "number" ? w : 0,
      height: typeof h === "number" ? h : 0,
      jpeg: k.includes("JPEG"),
    });
  }
  if (cands.length === 0) return null;
  const jpegs = cands.filter((c) => c.jpeg);
  const pool = jpegs.length > 0 ? jpegs : cands;
  const covering = pool.filter((c) => c.width >= 1600).sort((a, b) => a.width - b.width);
  const best = covering[0] ?? [...pool].sort((a, b) => b.width - a.width)[0];
  const imported = f.importDate?.value;
  const ts =
    assetDateMs ?? (typeof imported === "number" ? imported : null) ?? rec.created?.timestamp ?? null;
  return {
    id: rec.recordName ?? best.url,
    caption: null,
    dateCreated: ts ? new Date(ts).toISOString() : null,
    dateCreatedUtcOffsetSec: asset?.tzOffsetSec ?? null,
    locationCoords: decodeCloudKitLocation(asset?.locationEnc),
    url: best.url,
    width: best.width,
    height: best.height,
  };
}
