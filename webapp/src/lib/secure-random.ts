import { randomInt } from "node:crypto";

/**
 * A short random string over `alphabet`, from the system's secure random
 * source. For values that end up in an identifier (an uploaded file's name, a
 * digest-auth nonce): Math.random is fine for jitter and shuffles, not for
 * anything someone might guess. Server-only.
 */
export function randomString(length: number, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"): string {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}
