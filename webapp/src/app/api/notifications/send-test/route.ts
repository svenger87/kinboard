import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { sendPushNotification, isVapidConfigured, type DatabaseSubscription } from "@/lib/push-sender";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { requestServerLocale } from "@/lib/family-locale";
import { getPushTranslator } from "@/lib/notifications/messages";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  try {
    if (!isVapidConfigured()) {
      return NextResponse.json({
        success: false,
        error: "Push notifications not configured",
      });
    }

    const { deviceId, familyId } = await request.json();

    if (!deviceId || !familyId) {
      return NextResponse.json(
        { success: false, error: "deviceId and familyId are required" },
        { status: 400 }
      );
    }

    if (!familyMatchesSession(auth.session, familyId)) {
      return NextResponse.json({ error: "not authenticated" }, { status: 401 });
    }

    const supabase = createAdminClient();

    // Get the most recent active subscription for this device
    const { data: subscriptions, error: subError } = await supabase
      .from("push_subscriptions")
      .select("*")
      .eq("device_id", deviceId)
      .eq("family_id", familyId)
      .eq("is_active", true)
      .order("updated_at", { ascending: false })
      .limit(1);

    const subscription = subscriptions?.[0] ?? null;

    if (subError || !subscription) {
      console.log("[SendTest] No active subscription found for device:", deviceId);
      return NextResponse.json({
        success: false,
        error: "No active push subscription found. Please enable notifications first.",
      });
    }

    // In the language the family's pushes come in, else this device's
    // (RFC-015 §4.1). It was German for everyone.
    const t = getPushTranslator(await requestServerLocale(request, familyId, supabase));

    // Send actual push notification via web-push
    const result = await sendPushNotification(subscription as DatabaseSubscription, {
      title: t("testTitle"),
      body: t("testBody"),
      tag: "test",
      url: "/settings/notifications",
    });

    if (result.success) {
      console.log("[SendTest] Test notification sent successfully to device:", deviceId);
      return NextResponse.json({ success: true });
    }

    // Only a definitive "this subscription is gone" deactivates here. A
    // single test send has no batch to compare against, so an ambiguous 4xx
    // can't be told apart from a bad request on our side — and the whole
    // point of the test button is to diagnose that, not to punish the device.
    if (result.shouldDeactivate === "gone") {
      console.log("[SendTest] Deactivating stale subscription for device:", deviceId);
       
      const sub = subscription as any;
      await (supabase as any)
        .from("push_subscriptions")
        .update({ is_active: false })
        .eq("id", sub.id);
    }

    return NextResponse.json({
      success: false,
      error: result.error || "Failed to send push notification",
    });
  } catch (error) {
    console.error("[SendTest] Error:", error);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 }
    );
  }
}
