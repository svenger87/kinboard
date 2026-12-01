/**
 * Which credential a presence report (POST /api/presence) is checked with,
 * and which device a session may report for (RFC-025 §7.1, §8.2).
 *
 * Two senders:
 *
 * - The Pi/PC sensor script: a bearer token (the family's presence token or
 *   the server's PRESENCE_SENSOR_TOKEN) and a `device_id` copied from
 *   Settings -> Devices. Unchanged.
 * - The desktop app's radar: the dashboard's own session cookie, as
 *   /api/desktop/pin, so nothing has to be copied to the wall PC. The app
 *   does not know its device id; the session does. So `device_id` may be
 *   left out and then means the session's own device, and when it is given
 *   it must be that device: a session reports for its own screen only, never
 *   for another one of the family.
 *
 * Kept free of Next and the database so the decision is tested directly
 * (e2e/presence-session.spec.ts).
 */

/** The session path is taken only without an Authorization header, so a sensor's bearer request is untouched. */
export function presenceAuthPath(hasAuthorizationHeader: boolean, hasSessionCookie: boolean): "bearer" | "session" {
  return !hasAuthorizationHeader && hasSessionCookie ? "session" : "bearer";
}

/**
 * The device a session-authenticated report is for: the session's own, or a
 * refusal. A mismatch gets the same 401 as no session at all, so a caller
 * learns nothing about a device id it guessed.
 */
export function presenceDeviceForSession(
  sessionDeviceId: string | null | undefined,
  bodyDeviceId: unknown,
): { ok: true; deviceId: string } | { ok: false; status: 400 | 401; error: string } {
  if (!sessionDeviceId) return { ok: false, status: 401, error: "not authenticated" };
  if (bodyDeviceId === undefined || bodyDeviceId === null) return { ok: true, deviceId: sessionDeviceId };
  if (typeof bodyDeviceId !== "string") return { ok: false, status: 400, error: "device_id must be a string" };
  if (bodyDeviceId.toLowerCase() !== sessionDeviceId.toLowerCase()) {
    return { ok: false, status: 401, error: "not authenticated" };
  }
  return { ok: true, deviceId: sessionDeviceId };
}
