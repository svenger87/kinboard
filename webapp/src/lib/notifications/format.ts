/**
 * Server-side time/date formatting for push notification bodies.
 *
 * The webapp container's clock runs in whatever timezone the host
 * sets via the `TZ` env var (default `UTC` in `.env.example` and on
 * stock Docker hosts). Without an explicit `timeZone` option,
 * `toLocaleTimeString` formats in the runtime zone — so a CEST 08:00
 * event renders as "06:00" inside a UTC container and the user gets
 * a push notification that's two hours off.
 *
 * Resolves the formatter zone in this order:
 *   1. `process.env.TZ` (set by docker-compose from `.env`)
 *   2. `Europe/Berlin` (the project's first households)
 *
 * Self-hosters elsewhere should set `TZ=America/New_York` (or
 * equivalent) in their `.env` so server-rendered times match their
 * household's wall clock.
 */
function notificationTimeZone(): string {
  return process.env.TZ || "Europe/Berlin";
}

/**
 * "08:00" / "8:00 AM": the event's start in the family's way of writing a
 * time. `intlLocale` is the family's Intl tag (getFamilyIntlLocale). Until
 * RFC-015 this was always "de-DE", so an English family read 24-hour times
 * in a push whose words were English.
 */
export function formatEventTime(iso: string, intlLocale: string): string {
  return new Date(iso).toLocaleTimeString(intlLocale, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: notificationTimeZone(),
  });
}
