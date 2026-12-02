import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { countFamilies, newFamiliesAllowedByEnv } from "@/lib/family-gate";
import { insecureWanAllowed, isInsecureWan } from "@/lib/transport-guard";

export const dynamic = "force-dynamic";

/**
 * What the join page needs to know before it offers anything. Public by
 * design; it says nothing about any family.
 *
 *  - hasFamilies: false on a fresh install, so the page goes straight to
 *    "Create family" instead of asking for a code that doesn't exist yet.
 *  - newFamiliesAllowed: whether "Create family" and "Restore from backup"
 *    would be accepted (lib/family-gate.ts). False once a family exists,
 *    unless TIEDENWERK_ALLOW_NEW_FAMILIES=true, so the page can say "ask them
 *    for the join code" instead of failing.
 *  - insecureWan: this very request came over plain http from a public
 *    address; signInRefused: and sign-ins are refused because of it
 *    (lib/transport-guard.ts). Only about the caller's own connection.
 *
 * A count that fails answers as if families exist: never push anybody into
 * "Create" unless the database is known to be empty.
 */
export async function GET(request: NextRequest) {
  let count: number | null = null;
  try {
    count = await countFamilies(createAdminClient());
  } catch (err) {
    console.error("setup/status: unexpected error:", err);
  }
  if (count === null) console.error("setup/status: failed to count families");
  const hasFamilies = count === null || count > 0;
  const insecureWan = isInsecureWan(request.headers);
  return NextResponse.json(
    {
      hasFamilies,
      newFamiliesAllowed: !hasFamilies || newFamiliesAllowedByEnv(),
      insecureWan,
      signInRefused: insecureWan && !insecureWanAllowed(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
