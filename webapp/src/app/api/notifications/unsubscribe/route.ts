import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";

export const dynamic = "force-dynamic";

interface UnsubscribeRequest {
  endpoint?: string;
  deviceId?: string;
}

/**
 * POST /api/notifications/unsubscribe
 * Remove a push subscription
 *
 * This one never took a family_id at all, which sounds safer than it was:
 * it deleted whatever row matched the endpoint or device id it was handed,
 * across every family. Knowing another household's device id was enough to
 * switch their notifications off and leave them wondering why the shopping
 * list stopped nudging. The session supplies the family now, and the delete
 * is scoped to it.
 *
 * And to the session's device: within a family, one screen could still
 * switch off another's notifications by naming its device id. A body
 * `deviceId` that is not the session's own is refused.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  try {
    const body: UnsubscribeRequest = await request.json();
    const { endpoint, deviceId } = body;

    if (!endpoint && !deviceId) {
      return NextResponse.json(
        { error: "Either endpoint or deviceId is required" },
        { status: 400 }
      );
    }

    if (!auth.session.deviceId || (deviceId && deviceId !== auth.session.deviceId)) {
      return NextResponse.json(
        { error: "a device can only unsubscribe itself", code: "forbidden" },
        { status: 403 }
      );
    }

    const supabase = createAdminClient();

    let query = supabase
      .from("push_subscriptions")
      .delete()
      .eq("family_id", auth.session.familyId)
      .eq("device_id", auth.session.deviceId);

    if (endpoint) {
      query = query.eq("endpoint", endpoint);
    }

    const { error } = await query;

    if (error) {
      console.error("Error removing subscription:", error);
      return NextResponse.json(
        { error: "Failed to remove subscription" },
        { status: 500 }
      );
    }

    console.log(`[Unsubscribe] Removed push subscription`);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error in unsubscribe:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
