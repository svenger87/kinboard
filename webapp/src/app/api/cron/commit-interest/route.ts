import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { commitInterest, type PocketMoneyClient } from "@/lib/pocket-money/runs";
import { requireCronAuth } from "@/lib/cron-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  const result = await commitInterest(createAdminClient() as unknown as PocketMoneyClient, new Date());
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 500 });
  return NextResponse.json({ ok: true, committed: result.committed });
}
