/**
 * The cookie the family store (stores/family-store.ts) is persisted to: which
 * family this device belongs to and which device it is. AuthGuard gates on
 * it, so a device without it lands on the join screen.
 *
 * It was called `family-calendar-storage` before the rename. A wall screen
 * that updates must not have to join again, so reading falls back to the old
 * name, writes the value under the new one and expires the old; removing
 * removes both, so a signed-out device can't be signed back in by the old
 * cookie. Until 2.0.
 */

export const FAMILY_STORE_COOKIE = "tiedenwerk-family";

/** Names the cookie had before. Until 2.0. */
export const LEGACY_FAMILY_STORE_COOKIES = ["family-calendar-storage"] as const;

/** How long the cookie lives; every write renews it. */
const DAYS = 365;

type CookieJar = { cookie: string };

function jar(doc?: CookieJar): CookieJar | null {
  if (doc) return doc;
  return typeof document === "undefined" ? null : document;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getCookie(name: string, doc?: CookieJar): string | null {
  const d = jar(doc);
  if (!d) return null;
  const match = d.cookie.match(new RegExp("(^|; ?)" + escapeRegExp(name) + "=([^;]+)"));
  if (!match) return null;
  try {
    return decodeURIComponent(match[2]);
  } catch {
    return match[2];
  }
}

export function setCookie(name: string, value: string, doc?: CookieJar, days: number = DAYS): void {
  const d = jar(doc);
  if (!d) return;
  const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  d.cookie = `${name}=${encodeURIComponent(value)};expires=${expires.toUTCString()};path=/;SameSite=Lax`;
}

export function deleteCookie(name: string, doc?: CookieJar): void {
  const d = jar(doc);
  if (!d) return;
  d.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
}

/**
 * A localStorage-shaped storage over cookies for zustand's persist, with the
 * old cookie names as a fallback (until 2.0). `doc` is for tests.
 */
export function familyStoreCookieStorage(legacyNames: readonly string[] = LEGACY_FAMILY_STORE_COOKIES, doc?: CookieJar) {
  return {
    getItem: (name: string): string | null => {
      const current = getCookie(name, doc);
      const legacyName = legacyNames.find((n) => getCookie(n, doc) !== null);
      if (current !== null) {
        if (legacyName) for (const n of legacyNames) deleteCookie(n, doc);
        return current;
      }
      if (!legacyName) return null;
      const old = getCookie(legacyName, doc)!;
      setCookie(name, old, doc);
      for (const n of legacyNames) deleteCookie(n, doc);
      return old;
    },
    setItem: (name: string, value: string): void => setCookie(name, value, doc),
    removeItem: (name: string): void => {
      deleteCookie(name, doc);
      for (const n of legacyNames) deleteCookie(n, doc);
    },
  };
}
