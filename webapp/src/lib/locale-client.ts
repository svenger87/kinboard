// Shared client-side helper for POSTing a locale change to /api/locale.
// Used by the settings language page, the locale switcher pill, and the
// join-page family-creation flow.
//
// postLocale(locale, familyId): this device's language (the cookie). With a
// familyId the family's language is filled in too, but only when the family
// has none yet (RFC-015 §4.1): one device switching no longer changes the
// language of everyone's pushes.
//
// postLocale(locale, familyId, { family: true }): the family's language, from
// Settings → Language. This device's cookie is left alone.
export async function postLocale(locale: string, familyId?: string | null, options: { family?: boolean } = {}) {
  const response = await fetch("/api/locale", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ locale, familyId, ...(options.family ? { family: true } : {}) }),
  });
  if (!response.ok) throw new Error("locale change failed");
  return response;
}
