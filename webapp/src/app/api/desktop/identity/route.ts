import { NextRequest, NextResponse } from "next/server";
import { CHALLENGE, serverIdentity, signAddresses, signChallenge } from "@/lib/server-identity";
import { serverAddresses } from "@/lib/instance-config";

export const dynamic = "force-dynamic";

/**
 * GET /api/desktop/identity?challenge=<base64url> — the server's public key
 * and its signature over the challenge (RFC-025 §4). Public: the key is
 * public, and a signature over a caller's random bytes reveals nothing.
 *
 * Also the addresses this server is reachable at (§3.5), signed over the same
 * challenge, so the app can find it again off the home network. Left out when
 * they can't be read: the app then keeps the list it has.
 */
export async function GET(request: NextRequest) {
  const challenge = request.nextUrl.searchParams.get("challenge") ?? "";
  if (!CHALLENGE.test(challenge)) {
    return NextResponse.json({ error: "challenge" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  let identity;
  try {
    identity = await serverIdentity();
  } catch {
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  let listed: { addresses: string[]; addressesSignature: string } | Record<string, never> = {};
  try {
    const addresses = await serverAddresses();
    listed = { addresses, addressesSignature: signAddresses(identity, challenge, addresses) };
  } catch (err) {
    console.error("desktop/identity: addresses:", err);
  }
  return NextResponse.json(
    { version: 1, key: identity.publicKey, signature: signChallenge(identity, challenge), ...listed },
    { headers: { "Cache-Control": "no-store" } },
  );
}
