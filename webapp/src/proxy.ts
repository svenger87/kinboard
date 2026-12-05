import { NextResponse, type NextRequest } from "next/server";
import {
  CORRELATION_HEADER,
  newCorrelationId,
  sanitiseCorrelationId,
} from "@/lib/correlation";
import { carryLegacySessionCookie } from "@/lib/session-cookie";
import {
  INSECURE_TRANSPORT_MESSAGE,
  INSECURE_TRANSPORT,
  isGuardedPath,
  insecureWanAllowed,
  isInsecureWan,
  TRANSPORT_HEADER,
  transportVerdictValue,
} from "@/lib/transport-guard";

export async function proxy(request: NextRequest) {
  // Correlation ID. This proxy used to also refresh Supabase auth cookies on
  // every request; nothing here has ever had a GoTrue session to refresh
  // (lib/require-session.ts is how the app authenticates), so that went with
  // the auth container in 1.15.
  //
  // This lives here rather than in a middleware.ts of its own: Next 16 renamed
  // middleware to proxy, and having both files is a hard build error —
  //   "Both middleware file and proxy file are detected."
  // One file per project, so the ID is set here.
  //
  // An inbound header is honoured rather than replaced, so an ID minted by
  // Home Assistant, the Bridge or a reverse proxy survives the hop and one ID
  // covers the whole chain. Sanitised first: it is echoed into log lines and
  // into a response header, so an unbounded caller-controlled string would be
  // a log-injection and header-splitting vector.
  const correlationId =
    sanitiseCorrelationId(request.headers.get(CORRELATION_HEADER)) ?? newCorrelationId();
  request.headers.set(CORRELATION_HEADER, correlationId);

  // Sign-ins and access tokens over plain http from the internet are refused
  // (lib/transport-guard.ts). Here rather than in each route, so a new
  // integration or OAuth route is covered without remembering to. The
  // verdict goes on to the routes too, worked out once, here. (Under `next
  // start` Next fills in a missing X-Forwarded-Proto/-Host/-For for the
  // routes, after the proxy, in base-server.js; under `next dev` the proxy
  // already sees them filled in by dev's internal hop. Either way the peer
  // stamp records whether the request itself carried X-Forwarded-Proto.)
  const insecure = isInsecureWan(request.headers);
  request.headers.set(TRANSPORT_HEADER, transportVerdictValue(insecure));
  if (insecure && !insecureWanAllowed() && isGuardedPath(request.nextUrl.pathname)) {
    const refused = NextResponse.json(
      { error: INSECURE_TRANSPORT, message: INSECURE_TRANSPORT_MESSAGE },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
    refused.headers.set(CORRELATION_HEADER, correlationId);
    return refused;
  }

  const response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  // Back to the caller too, so a client can log the ID without parsing a body
  // — including on responses that have none.
  response.headers.set(CORRELATION_HEADER, correlationId);

  // A device signed in before the rename holds its session as
  // `kinboard_session`: it gets the same token back as `tiedenwerk_session`
  // and the old cookie expires, so it stays signed in. Until 2.0.
  carryLegacySessionCookie(request, response.cookies);

  return response;
}

export const config = {
  matcher: [
    // Every API path, whatever it ends in: the transport check
    // (lib/transport-guard.ts) must not be skipped by a path like
    // /api/integration/v1/recipes/x.png. The entry below would.
    //
    // Except /api/import/archive, a backup archive's restore: Next buffers a
    // request body for the proxy, up to proxyClientMaxBodySize, and cuts off
    // the rest, and an archive is gigabytes. The route streams it and does the
    // transport check itself.
    "/api/((?!import/archive$).*)",
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder files
     * - the archive restore above
     */
    "/((?!_next/static|_next/image|favicon.ico|api/import/archive$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
