import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { createAdminClient } from "../src/lib/db/server";
import { generateIntegrationToken } from "../src/lib/integration-auth";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { POST as callService } from "../src/app/api/integration/v1/services/[service]/route";
import { GET as recycleBin } from "../src/app/api/integration/v1/recycle-bin/route";

/**
 * Home Assistant's add_pocket_money and the recycle-bin listing, against a
 * real database, in process.
 *
 *  - It needs pocket_money:manage: a tasks:write token is refused.
 *  - Retries of one call carrying one Idempotency-Key, arriving together,
 *    book once.
 *  - The amount is exact and bounded, and only a child is booked for.
 *  - A deleted note's text is in the listing only for a token with
 *    notes:read.
 *
 * Needs a service-role key and POSTGREST_URL; skipped without. The family is
 * `claude-sessions-scopes-*` and removed afterwards, with its devices.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs a service-role key and POSTGREST_URL for a running stack");

const PREFIX = "claude-sessions-scopes-";
const STAMP = `${Date.now()}`;
const NOTE_TEXT = "the spare key is under the blue flowerpot";
let db: any;
let familyId: string;
let childId: string;
let adultId: string;
let accountId: string;
let noteId: string;

allowNewFamilies();

async function token(scopes: string[]): Promise<string> {
  const { token: plain, hash } = generateIntegrationToken();
  const { error } = await db.from("integration_tokens").insert({ family_id: familyId, name: `${PREFIX}${scopes.join(",")}`, token_hash: hash, scopes });
  if (error) throw new Error(error.message);
  return plain;
}

function service(name: string, bearer: string, key: string, body: unknown) {
  return callService(
    new NextRequest(`http://localhost:3000/api/integration/v1/services/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, "idempotency-key": key, ...lanPeer("10.88") },
    }),
    { params: Promise.resolve({ service: name }) },
  );
}

async function bookings(): Promise<number[]> {
  const { data, error } = await db.from("pocket_money_transactions").select("amount_cents").eq("account_id", accountId);
  if (error) throw new Error(error.message);
  return (data as { amount_cents: number }[]).map((r) => r.amount_cents);
}

test.beforeAll(async () => {
  db = createAdminClient();
  const hardwareId = `${PREFIX}${STAMP}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await createFamily(new NextRequest("http://localhost:3000/api/session/create", {
    method: "POST",
    body: JSON.stringify({ familyName: `${PREFIX}${STAMP}`, deviceName: "claude scopes", hardwareId }),
    headers: { "content-type": "application/json", ...lanPeer("10.88") },
  }));
  const json = await res.json();
  if (res.status !== 200) throw new Error(`could not make a family: ${JSON.stringify(json)}`);
  familyId = json.family.id;
  const one = async (q: Promise<{ data: any; error: any }>) => {
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return data;
  };
  childId = (await one(db.from("people").insert({ family_id: familyId, name: "Kid", is_child: true }).select("id").single())).id;
  adultId = (await one(db.from("people").insert({ family_id: familyId, name: "Grown-up", is_child: false }).select("id").single())).id;
  accountId = (await one(db.from("pocket_money_accounts").insert({ family_id: familyId, person_id: childId, currency: "EUR" }).select("id").single())).id;
  // An adult with an account, as one made before is_child was set would be.
  await one(db.from("pocket_money_accounts").insert({ family_id: familyId, person_id: adultId, currency: "EUR" }).select("id").single());
  noteId = (await one(db.from("notes").insert({ family_id: familyId, content: NOTE_TEXT }).select("id").single())).id;
  // Into the recycle bin: a delete is turned into a soft delete.
  await one(db.from("notes").delete().eq("id", noteId).select("id"));
});

test.afterAll(async () => {
  if (!db) return;
  const { data } = await db.from("families").select("id").like("name", `${PREFIX}%`);
  for (const f of data ?? []) await db.rpc("delete_family", { p_family_id: f.id });
  await db.from("devices").delete().like("hardware_id", `${PREFIX}%`);
});

test("add_pocket_money needs pocket_money:manage: a tasks:write token is refused and books nothing", async () => {
  const before = (await bookings()).length;
  const tasksOnly = await service("add_pocket_money", await token(["family:read", "tasks:write"]), `${PREFIX}${STAMP}-tasks-only`, { person_id: childId, amount: 1 });
  expect(tasksOnly.status).toBe(401);
  expect((await tasksOnly.json()).code).toBe("not_authenticated");
  expect((await bookings()).length).toBe(before);
});

test("retries of one add_pocket_money call arriving together book once", async () => {
  const ha = await token(["pocket_money:manage"]);
  const before = await bookings();
  const key = `${PREFIX}${STAMP}-same-key`;
  // "201" for the call that ran, "201 replay" for one that found its stored
  // answer (it arrived after the first had finished), "409" for one that
  // found it still running.
  const answers = await Promise.all(Array.from({ length: 8 }, () =>
    service("add_pocket_money", ha, key, { person_id: childId, amount: 1.5, reason: "dishes" })
      .then((r) => (r.headers.get("idempotent-replay") === "true" ? `${r.status} replay` : String(r.status)))));
  const after = await bookings();
  expect(after.length - before.length, `answers ${answers.join(",")}`).toBe(1);
  expect(answers.filter((s) => s === "201"), `answers ${answers.join(",")}`).toHaveLength(1);
  // The others were told it is running already, or got its answer back, and ran nothing.
  expect(answers.filter((s) => s !== "201").every((s) => s === "409" || s === "201 replay"), `answers ${answers.join(",")}`).toBe(true);
  // A later retry gets the stored answer back, and books nothing either.
  const replay = await service("add_pocket_money", ha, key, { person_id: childId, amount: 1.5, reason: "dishes" });
  expect(replay.status).toBe(201);
  expect(replay.headers.get("idempotent-replay")).toBe("true");
  expect((await bookings()).length).toBe(after.length);
});

test("an inexact or too large amount, or an adult, is refused and books nothing; the key stays usable", async () => {
  const ha = await token(["pocket_money:manage"]);
  const before = (await bookings()).length;
  const refused: Array<[unknown, number]> = [
    [{ person_id: childId, amount: 1.005 }, 400],
    [{ person_id: childId, amount: 1_000_000 }, 400],
    [{ person_id: childId, amount: -21_474_836.48 }, 400],
    [{ person_id: adultId, amount: 2 }, 400],
    [{ person: "grown-up", amount: 2 }, 400],
  ];
  for (const [i, [body, status]] of refused.entries()) {
    const res = await service("add_pocket_money", ha, `${PREFIX}${STAMP}-refused-${i}`, body);
    expect(res.status, JSON.stringify(body)).toBe(status);
  }
  expect((await bookings()).length).toBe(before);
  // A refusal gives the key back: the corrected call with it books.
  const fixed = await service("add_pocket_money", ha, `${PREFIX}${STAMP}-refused-0`, { person_id: childId, amount: 1.01 });
  expect(fixed.status).toBe(201);
  expect((await bookings()).slice(-1)).toEqual([101]);
});

test("a deleted note's text is listed only for a token that may read notes", async () => {
  const listing = async (scopes: string[]) => {
    const res = await recycleBin(new NextRequest("http://localhost:3000/api/integration/v1/recycle-bin", {
      headers: { authorization: `Bearer ${await token(scopes)}`, ...lanPeer("10.88") },
    }));
    expect(res.status).toBe(200);
    return (await res.json()) as { items: { id: string; type: string; title: string }[] };
  };
  const familyOnly = await listing(["family:read"]);
  expect(familyOnly.items.find((i) => i.id === noteId)).toMatchObject({ type: "note", title: "Note" });
  expect(JSON.stringify(familyOnly)).not.toContain("flowerpot");
  const withNotes = await listing(["family:read", "notes:read"]);
  expect(withNotes.items.find((i) => i.id === noteId)).toMatchObject({ type: "note", title: NOTE_TEXT });
});
