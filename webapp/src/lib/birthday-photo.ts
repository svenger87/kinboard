import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { putObject, removeObjects } from "@/lib/files/store";
import { publicStorageUrl } from "@/lib/db/public-url";
import { safeFetch, BlockedAddressError } from "@/lib/safe-fetch";
import { keepRemoteImage, KEEP_IMAGE_USER_AGENT, type KeepImageDeps } from "@/lib/recipe-image-keep";

/**
 * A birthday's photo from an address book, kept on this server (#625).
 *
 * Two sources: a picture inside a vCard (base64, as phones and Apple
 * Contacts export them), and a link to one (Google Contacts exports only
 * links, to lh3.googleusercontent.com; the People API hands out the same
 * kind). A link is fetched ONCE, through the same keepRemoteImage the
 * recipes' web pictures go through (lib/recipe-image-keep.ts: safeFetch,
 * size cap, timeout, scaled to WebP), and the copy is what the birthday
 * points at — no screen ever loads it from Google.
 *
 * Every failure is "no photo", never an error: whether Google's links open
 * without signing in, and for how long, is not something this code can
 * promise, and a birthday without a photo is still a birthday.
 *
 * Kept in the birthday-images bucket under a 128-bit random name. The
 * bucket is public like the others (a link is the capability), which is why
 * the name is not the recipe pictures' time-and-six-characters.
 */

export const BIRTHDAY_BUCKET = "birthday-images";
/** Longest edge kept: the largest place a birthday photo is shown is the hero avatar. */
export const BIRTHDAY_PHOTO_EDGE = 512;
/** An embedded picture larger than this, decoded, is not kept. */
export const MAX_EMBEDDED_PHOTO_BYTES = 3 * 1024 * 1024;

export type PhotoOutcome =
  | { url: string }
  | { url: null; reason: "placeholder" | "failed" };

export class PlaceholderPhotoError extends Error {
  constructor() {
    super("placeholder");
  }
}

/**
 * Whether a picture is a generated letter avatar — one letter on a flat
 * colour, what Google Contacts shows for a contact nobody gave a photo —
 * rather than a photo.
 *
 * Read off the pixels, since nothing in the export marks them: shrunk to
 * 32×32, such a picture is almost entirely two colours (the background and
 * the letter), with the background the larger part. A photo, even one on a
 * plain wall, has shading, a face and edges spread over many colours. The
 * thresholds leave a logo-like picture (two flat colours) on the
 * placeholder side, which is the cheaper mistake: that birthday just has no
 * photo.
 */
export function looksLikeLetterAvatar(rgb: Uint8Array | Buffer, channels = 3): boolean {
  const pixels = Math.floor(rgb.length / channels);
  if (pixels === 0) return false;
  const close = (i: number, c: [number, number, number]) =>
    Math.abs(rgb[i] - c[0]) + Math.abs(rgb[i + 1] - c[1]) + Math.abs(rgb[i + 2] - c[2]) <= 48;

  // The most common colour, on a coarse grid so anti-aliasing doesn't split it.
  const counts = new Map<number, number>();
  for (let i = 0; i < pixels * channels; i += channels) {
    const key = ((rgb[i] >> 4) << 8) | ((rgb[i + 1] >> 4) << 4) | (rgb[i + 2] >> 4);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const centre = (key: number): [number, number, number] => [((key >> 8) & 15) * 16 + 8, ((key >> 4) & 15) * 16 + 8, (key & 15) * 16 + 8];
  const background = centre(ranked[0][0]);

  let onBackground = 0;
  const rest: number[] = [];
  for (let i = 0; i < pixels * channels; i += channels) {
    if (close(i, background)) onBackground++;
    else rest.push(i);
  }
  if (onBackground / pixels < 0.5) return false;
  if (rest.length === 0) return true; // a flat colour: no photo either

  // The letter: the most common colour among what is left.
  const restCounts = new Map<number, number>();
  for (const i of rest) {
    const key = ((rgb[i] >> 4) << 8) | ((rgb[i + 1] >> 4) << 4) | (rgb[i + 2] >> 4);
    restCounts.set(key, (restCounts.get(key) ?? 0) + 1);
  }
  const letter = centre([...restCounts.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  const onLetter = rest.filter((i) => close(i, letter)).length;
  return (onBackground + onLetter) / pixels >= 0.9;
}

async function isPlaceholder(data: Uint8Array): Promise<boolean> {
  const { data: rgb, info } = await sharp(data, { limitInputPixels: 24_000_000 })
    .rotate()
    .resize(32, 32, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return looksLikeLetterAvatar(rgb, info.channels);
}

export interface BirthdayPhotoDeps {
  fetchRemote: KeepImageDeps["fetchRemote"];
  store: (key: string, data: Uint8Array) => Promise<void>;
}

const defaultDeps: BirthdayPhotoDeps = {
  fetchRemote: (url, signal) =>
    safeFetch(url, { signal, headers: { "User-Agent": KEEP_IMAGE_USER_AGENT, Accept: "image/*" } }),
  store: (key, data) => putObject(BIRTHDAY_BUCKET, key, data),
};

function keepDeps(deps: BirthdayPhotoDeps, placeholders: { seen: boolean }): KeepImageDeps {
  return {
    fetchRemote: deps.fetchRemote,
    isBlocked: (error) => error instanceof BlockedAddressError,
    scale: async (data, edge) => {
      if (await isPlaceholder(data)) {
        placeholders.seen = true;
        throw new PlaceholderPhotoError();
      }
      return new Uint8Array(
        await sharp(data, { limitInputPixels: 24_000_000 })
          .rotate()
          .resize(edge, edge, { fit: "cover", withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer(),
      );
    },
    store: deps.store,
    urlFor: (key) => publicStorageUrl(BIRTHDAY_BUCKET, key),
    stamp: () => randomBytes(16).toString("hex"),
  };
}

/** A linked photo: fetched once, checked, scaled, stored. */
export async function keepLinkedBirthdayPhoto(
  url: string, familyId: string, deps: BirthdayPhotoDeps = defaultDeps,
): Promise<PhotoOutcome> {
  const placeholders = { seen: false };
  try {
    return { url: await keepRemoteImage(url, familyId, keepDeps(deps, placeholders), BIRTHDAY_PHOTO_EDGE) };
  } catch (error) {
    if (placeholders.seen) return { url: null, reason: "placeholder" };
    console.warn(`[birthdays/import] photo link not kept: ${error instanceof Error ? error.message : String(error)}`);
    return { url: null, reason: "failed" };
  }
}

/** A photo that came inside the file, base64. */
export async function keepEmbeddedBirthdayPhoto(
  base64: string, familyId: string, deps: BirthdayPhotoDeps = defaultDeps,
): Promise<PhotoOutcome> {
  const placeholders = { seen: false };
  try {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) return { url: null, reason: "failed" };
    const data = new Uint8Array(Buffer.from(base64, "base64"));
    if (data.byteLength === 0 || data.byteLength > MAX_EMBEDDED_PHOTO_BYTES) return { url: null, reason: "failed" };
    const k = keepDeps(deps, placeholders);
    const scaled = await k.scale(data, BIRTHDAY_PHOTO_EDGE);
    const key = `${familyId}/${k.stamp()}.webp`;
    await k.store(key, scaled);
    return { url: k.urlFor(key) };
  } catch (error) {
    if (placeholders.seen) return { url: null, reason: "placeholder" };
    console.warn(`[birthdays/import] embedded photo not kept: ${error instanceof Error ? error.message : String(error)}`);
    return { url: null, reason: "failed" };
  }
}

/** Removes kept photos again (by their stored URLs), for rows that were never written. */
export async function removeKeptBirthdayPhotos(urls: string[]): Promise<void> {
  const prefix = `/${BIRTHDAY_BUCKET}/`;
  const keys = urls.flatMap((u) => {
    const at = u.indexOf(prefix);
    return at < 0 ? [] : [decodeURI(u.slice(at + prefix.length))];
  });
  if (keys.length > 0) await removeObjects(BIRTHDAY_BUCKET, keys);
}
