import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { LOCALE_COOKIE, negotiateLocale } from "@/i18n/locales";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import {
  loadTriviaBank,
  resolveTriviaBankLanguage,
  triviaBankSource,
} from "@/lib/trivia/banks";
import type { ScreensaverSettings } from "@/types/screensaver";

// The banks never change at runtime, but every call samples anew.
export const dynamic = "force-dynamic";

/**
 * A random handful of trivia questions for the screensaver's quiz card,
 * from the bank for the family's trivia language: the choice in
 * Settings -> Screensaver when the family made one, else the language
 * this request is being read in, else English (the one rule is
 * resolveTriviaBankLanguage in lib/trivia/banks.ts, shared with the
 * Trivia game). The banks are baked into the app (sources and licences
 * in lib/trivia/NOTICE.md), so this works with no internet and never
 * touches an outside service. The full choice set travels with each
 * question: the card shows every answer and crosses the wrong ones out
 * one by one. The bank's source travels too, so the card credits the
 * bank the questions actually came from.
 */
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const supabase = createAdminClient();
  const { data } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", auth.session.familyId)
    .eq("key", SETTINGS_KEYS.screensaver)
    .maybeSingle();
  const settings = (data as { value: ScreensaverSettings | null } | null)?.value ?? null;

  const locale = negotiateLocale(
    request.cookies.get(LOCALE_COOKIE)?.value,
    request.headers.get("accept-language"),
  );
  const language = resolveTriviaBankLanguage(settings?.triviaLanguage, locale);
  const { cats, qs } = await loadTriviaBank(language);

  const raw = parseInt(request.nextUrl.searchParams.get("count") ?? "10", 10);
  const count = Number.isFinite(raw) ? Math.min(25, Math.max(1, raw)) : 10;
  const picked = new Set<number>();
  while (picked.size < Math.min(count, qs.length)) {
    picked.add(Math.floor(Math.random() * qs.length));
  }
  const questions = [...picked].map((i) => {
    const [ci, , q, a, w1, w2, w3] = qs[i];
    return { q, a, c: cats[ci] ?? "", wrong: [w1, w2, w3] };
  });
  return NextResponse.json({ questions, source: triviaBankSource(language) });
}
