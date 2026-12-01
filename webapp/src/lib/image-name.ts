/**
 * Which name this server's image was pulled under.
 *
 * The image is published as ghcr.io/svenger87/tiedenwerk and, until 2.0, also
 * as ghcr.io/svenger87/kinboard: the same bytes, the same digest, so nothing
 * inside the container can tell the two apart. Our compose file names the new
 * image and sets TIEDENWERK_IMAGE=tiedenwerk next to it; a compose file of
 * the install's own (or one from before the rename) does neither. Without
 * the variable, Settings shows a one-time note on changing the image line.
 *
 * Only in a production server: `next dev` runs from source, with no image.
 */
export const NEW_IMAGE = "ghcr.io/svenger87/tiedenwerk";
export const LEGACY_IMAGE = "ghcr.io/svenger87/kinboard";

/**
 * The line our compose file sets on the webapp, and the one the note asks an
 * own compose file to add. Changing the image line alone cannot end the note:
 * both names are the same image, so nothing in the container tells them apart.
 */
export const IMAGE_MARKER_LINE = "TIEDENWERK_IMAGE: tiedenwerk";

/** The all-in-one image's new name (kinboard-aio until 2.0, same bytes). */
export const NEW_AIO_IMAGE = "ghcr.io/svenger87/tiedenwerk-aio";

/**
 * The all-in-one container's marker, as a variable: what the Tiedenwerk
 * Unraid template sets (hidden), and what the note asks a template or
 * `docker run` of its own to add. The image itself never sets it.
 */
export const AIO_MARKER_VARIABLE = "TIEDENWERK_IMAGE=tiedenwerk";

/** Which note, if any: a compose file's image line, or an all-in-one container's image. */
export type LegacyImageKind = "compose" | "aio";

/**
 * Which note Settings shows, or null. The all-in-one image (TIEDENWERK_AIO=1 or KINBOARD_AIO=1,
 * or its new name) gets its own words: there is no compose file, only the
 * container's image (on Unraid the template's Repository field) and its
 * variables.
 */
export function legacyImageKind(
  env: Record<string, string | undefined> = process.env,
): LegacyImageKind | null {
  if (env.NODE_ENV !== "production" || env.TIEDENWERK_IMAGE === "tiedenwerk") return null;
  return env.TIEDENWERK_AIO === "1" || env.KINBOARD_AIO === "1" ? "aio" : "compose";
}

/** True when Settings shows either note. */
export function legacyImageNotice(env: Record<string, string | undefined> = process.env): boolean {
  return legacyImageKind(env) !== null;
}
