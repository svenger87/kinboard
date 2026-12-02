import { randomInt } from "node:crypto";

/** The alphabet every join code uses: no 0/O, 1/I. */
export const JOIN_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const JOIN_CODE_LENGTH = 6;

/**
 * A family join code, from the system's secure random source.
 *
 * The code is all that stands between a stranger and a family's screen, so it
 * must not come from Math.random, whose output can be predicted from earlier
 * output. Server-only: creating, importing and rotating a family all use it.
 */
export function generateJoinCode(): string {
  let code = "";
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) code += JOIN_CODE_CHARS[randomInt(JOIN_CODE_CHARS.length)];
  return code;
}
