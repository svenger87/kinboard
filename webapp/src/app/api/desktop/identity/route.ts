import { NextRequest, NextResponse } from "next/server";
import { CHALLENGE, serverIdentity, signChallenge } from "@/lib/server-identity";

export const dynamic = "force-dynamic";

/**
 * GET /api/desktop/identity?challenge=<base64url> — the server's public key
 * and its signature over the challenge (RFC-025 §4). Public: the key is
 * public, and a signature over a caller's random bytes reveals nothing.
 */
export async function GET(request: NextRequest) {
  const challenge = request.nextUrl.searchParams.get("challenge") ?? "";
  if (!CHALLENGE.test(challenge)) {
    return NextResponse.json({ error: "challenge" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const identity = await serverIdentity();
    return NextResponse.json(
      { version: 1, key: identity.publicKey, signature: signChallenge(identity, challenge) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
