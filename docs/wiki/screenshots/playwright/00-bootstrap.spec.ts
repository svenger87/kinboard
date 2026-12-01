import { test, expect, request as pwRequest } from "@playwright/test";
import { getDemoJoinCode } from "./helpers";

/**
 * One-shot spec: joins the demo family through the API and writes
 * storageState.json, so every other project is already signed in.
 *
 * Two cookies are needed: the session cookie POST /api/session/join sets,
 * and `family-calendar-storage`, the client store AuthGuard gates on
 * ({state:{family,device},version:0}, URL-encoded). The device carries a
 * `wiki-shots-` hardware id, so a re-run is recognised rather than added.
 *
 * UI_LANG (default en) sets the NEXT_LOCALE cookie.
 */
const BASE = process.env.BASE_URL || "http://localhost:3201";
const UI_LANG = process.env.UI_LANG || "en";

test("join the demo family and persist storage state", async () => {
  test.setTimeout(180_000); // the dev server compiles the route on first use
  const code = getDemoJoinCode();
  const api = await pwRequest.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const res = await api.post("/api/session/join", {
    data: { joinCode: code, deviceName: "Tablet", hardwareId: "wiki-shots-bootstrap" },
    timeout: 170_000,
  });
  expect(res.ok(), await res.text()).toBe(true);
  const body = await res.json();

  const state = await api.storageState();
  const host = new URL(BASE).hostname;
  state.cookies.push(
    {
      name: "family-calendar-storage",
      value: encodeURIComponent(JSON.stringify({ state: { family: body.family, device: body.device }, version: 0 })),
      domain: host, path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax",
    },
    { name: "NEXT_LOCALE", value: UI_LANG, domain: host, path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
  );
  const { writeFileSync } = await import("node:fs");
  writeFileSync("./playwright/storageState.json", JSON.stringify(state, null, 2));
  console.log(`  joined as device ${String(body.device.id).slice(0, 8)}…; wrote playwright/storageState.json (${state.cookies.length} cookies)`);
  await api.dispose();
});
