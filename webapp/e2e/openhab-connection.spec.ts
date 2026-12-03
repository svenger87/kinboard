import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OH_TIMEOUT_MS,
  openhabAuthorization,
  openhabBase,
  openhabConnection,
  openhabConnectionFrom,
  testOpenhab,
} from "../src/lib/openhab/client";
import { HomeUnavailable } from "../src/lib/home/errors";
import {
  SECRET_FIELDS,
  SECRET_SENTINEL,
  applySentinels,
  splitSecrets,
} from "../src/lib/integration-secrets";
import { SETTINGS_KEYS } from "../src/lib/settings-keys";
import { homeProviderFromSetting, isHomeProviderId } from "../src/lib/home/provider";
import { haProvider } from "../src/lib/home/ha-provider";
import { callHaService, getHaState, getHaStates } from "../src/lib/home/ha-client";
import type { HomeAssistantSettings } from "../src/types/home-assistant";

/**
 * RFC-013 phase 1: the openHAB connection (settings, secret, Test) and the
 * home-provider seam with Home Assistant as provider #1.
 *
 * openHAB is a stub `fetch` answering with what a real openHAB 4.3.11 sent
 * (e2e/fixtures/openhab/), and every request is recorded, so "the token never
 * went anywhere else" and "the anonymous probe carried no credential" are
 * assertions. No stack and no openHAB needed; the live run against a real
 * openHAB is described in the PR.
 */

const ROOT = readFileSync(join(__dirname, "fixtures/openhab/rest-root-4.3.11.json"), "utf8");
const TOKEN = "oh.tiedenwerk.secret-token-value";

type Seen = { url: string; method: string; headers: Record<string, string>; redirect?: string; body?: unknown };

function stubOpenhab(opts: {
  root?: { status: number; body: string };
  items?: { status: number; body: string };
  anonymous?: { status: number; body: string };
  unreachable?: boolean;
}) {
  const seen: Seen[] = [];
  const fetchStub = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init?.method ?? "GET", headers, redirect: init?.redirect, body: init?.body });
    if (opts.unreachable) throw new TypeError("fetch failed");
    const authed = "Authorization" in headers;
    let answer: { status: number; body: string };
    if (url.endsWith("/rest/")) answer = opts.root ?? { status: 200, body: ROOT };
    else if (!authed) answer = opts.anonymous ?? { status: 401, body: "" };
    else answer = opts.items ?? { status: 200, body: JSON.stringify([{ name: "A" }, { name: "B" }, { name: "C" }]) };
    return new Response(answer.body || null, { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

test.describe("the openHAB address", () => {
  test("accepts http and https, with or without a base path", () => {
    expect(openhabBase("http://openhab.local:8080")?.href).toBe("http://openhab.local:8080/");
    expect(openhabBase("https://home.example/openhab/")?.pathname).toBe("/openhab/");
    expect(openhabBase("  http://10.0.0.5:8080  ")?.host).toBe("10.0.0.5:8080");
  });

  test("refuses anything a credential must not be sent to", () => {
    for (const bad of [
      "",
      "openhab.local:8080",
      "ftp://openhab.local",
      "file:///etc/passwd",
      "http://user:pass@openhab.local",
      "http://openhab.local/?x=1",
      "http://openhab.local/#frag",
      "javascript:alert(1)",
      42,
      null,
    ]) {
      expect(openhabBase(bad), String(bad)).toBeNull();
    }
  });
});

test.describe("the credential", () => {
  test("a token is sent as Bearer, and wins over a login", () => {
    expect(openhabAuthorization({ api_token: TOKEN })).toBe(`Bearer ${TOKEN}`);
    expect(openhabAuthorization({ api_token: ` ${TOKEN} `, username: "u", password: "p" })).toBe(`Bearer ${TOKEN}`);
  });

  test("a user name and password are Basic, both required", () => {
    expect(openhabAuthorization({ username: "anna", password: "pässword" })).toBe(
      `Basic ${Buffer.from("anna:pässword", "utf8").toString("base64")}`,
    );
    expect(openhabAuthorization({ username: "anna" })).toBeNull();
    expect(openhabAuthorization({ password: "x" })).toBeNull();
    expect(openhabAuthorization({})).toBeNull();
  });

  test("no connection without both an address and a credential", () => {
    expect(openhabConnectionFrom(null)).toBeNull();
    expect(openhabConnectionFrom({ url: "http://oh.local" })).toBeNull();
    expect(openhabConnectionFrom({ url: "nope", api_token: TOKEN })).toBeNull();
    expect(openhabConnectionFrom({ url: "http://oh.local", api_token: TOKEN })?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test("a stored connection that is missing or unusable is HomeUnavailable, with no secret in it", async () => {
    for (const settings of [null, { url: "http://oh.local" }, { url: "ftp://oh.local", api_token: TOKEN }]) {
      const err = await openhabConnection("fam", { loadSettings: async () => settings }).catch((e) => e);
      expect(err).toBeInstanceOf(HomeUnavailable);
      expect(String(err.message)).not.toContain(TOKEN);
    }
    const unreadable = await openhabConnection("fam", {
      loadSettings: async () => {
        throw new Error(`db down ${TOKEN}`);
      },
    }).catch((e) => e);
    expect(unreadable).toBeInstanceOf(HomeUnavailable);
    expect(String(unreadable.message)).not.toContain(TOKEN);
  });
});

test.describe("the Test button", () => {
  test("a real openHAB's answer: version, item count, and closed to anonymous requests", async () => {
    const oh = stubOpenhab({});
    const result = await testOpenhab({ url: "http://openhab.local:8080/", api_token: TOKEN }, { fetch: oh.fetch });
    expect(result).toEqual({ ok: true, version: "4.3.11", items: 3, openWithoutCredentials: false });

    expect(oh.seen.map((s) => s.url)).toEqual([
      "http://openhab.local:8080/rest/",
      "http://openhab.local:8080/rest/items?fields=name",
      "http://openhab.local:8080/rest/items?fields=name",
    ]);
    // The credential went with the first two, never anywhere else, and never
    // with the probe that asks whether openHAB answers without one.
    expect(oh.seen[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(oh.seen[1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(oh.seen[2].headers.Authorization).toBeUndefined();
    for (const s of oh.seen) {
      expect(s.redirect).toBe("error");
      expect(s.method).toBe("GET");
      expect(s.url).not.toContain(TOKEN);
    }
    expect(OH_TIMEOUT_MS).toBe(10_000);
  });

  test("implicitUserRole at its default: openHAB lists its items to anyone, and the result says so", async () => {
    const oh = stubOpenhab({ anonymous: { status: 200, body: JSON.stringify([{ name: "A" }]) } });
    const result = await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch });
    expect(result).toMatchObject({ ok: true, openWithoutCredentials: true });
  });

  test("implicitUserRole off: openHAB 4.3 answers the anonymous list with 404, which is closed", async () => {
    const oh = stubOpenhab({ anonymous: { status: 404, body: "" } });
    expect(await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch })).toMatchObject({
      ok: true,
      openWithoutCredentials: false,
    });
  });

  test("a refused token is unauthorized", async () => {
    const oh = stubOpenhab({ items: { status: 401, body: "" } });
    expect(await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch })).toEqual({
      ok: false,
      error: "unauthorized",
      status: 401,
    });
  });

  test("nothing listening is unreachable", async () => {
    const oh = stubOpenhab({ unreachable: true });
    expect(await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch })).toEqual({
      ok: false,
      error: "unreachable",
    });
  });

  test("something that is not openHAB is said to be so", async () => {
    for (const root of [
      { status: 200, body: "<html>router login</html>" },
      { status: 200, body: JSON.stringify({ hello: "world" }) },
      { status: 500, body: "" },
    ]) {
      const oh = stubOpenhab({ root });
      const result = await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch });
      expect(result).toMatchObject({ ok: false, error: "not_openhab" });
    }
  });

  test("no address or no credential: nothing is sent at all", async () => {
    const oh = stubOpenhab({});
    expect(await testOpenhab({ url: "http://u:p@oh.local", api_token: TOKEN }, { fetch: oh.fetch })).toEqual({
      ok: false,
      error: "bad_url",
    });
    expect(await testOpenhab({ url: "http://oh.local" }, { fetch: oh.fetch })).toEqual({
      ok: false,
      error: "no_credentials",
    });
    expect(oh.seen).toEqual([]);
  });

  test("no answer ever carries the token", async () => {
    for (const opts of [{}, { items: { status: 401, body: "" } }, { unreachable: true }]) {
      const oh = stubOpenhab(opts);
      const result = await testOpenhab({ url: "http://oh.local", api_token: TOKEN }, { fetch: oh.fetch });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
  });
});

test.describe("the token is stored like Home Assistant's", () => {
  test("api_token and password are secret fields of the openhab setting", () => {
    expect(SETTINGS_KEYS.openhab).toBe("openhab");
    expect(SECRET_FIELDS[SETTINGS_KEYS.openhab]).toEqual(["api_token", "password"]);
    expect(SECRET_FIELDS[SETTINGS_KEYS.homeAssistant]).toEqual(["access_token"]);
  });

  test("a save splits them off the public row, as for Home Assistant's access_token", () => {
    const { publicValue, secretValue } = splitSecrets(SETTINGS_KEYS.openhab, {
      url: "http://oh.local",
      api_token: TOKEN,
      username: "anna",
      password: "pw",
    });
    expect(publicValue).toEqual({ url: "http://oh.local", username: "anna" });
    expect(secretValue).toEqual({ api_token: TOKEN, password: "pw" });

    const ha = splitSecrets(SETTINGS_KEYS.homeAssistant, { url: "http://ha.local", access_token: "eyJ" });
    expect(ha.publicValue).toEqual({ url: "http://ha.local" });
    expect(ha.secretValue).toEqual({ access_token: "eyJ" });
  });

  test("the browser only ever sees the sentinel", () => {
    expect(applySentinels(SETTINGS_KEYS.openhab, { url: "http://oh.local" }, { api_token: TOKEN })).toEqual({
      url: "http://oh.local",
      api_token: SECRET_SENTINEL,
    });
  });

  test("the export scrubs the openhab row through the same SECRET_FIELDS table", () => {
    const exportRoute = readFileSync(join(__dirname, "../src/app/api/export/route.ts"), "utf8");
    expect(exportRoute).toMatch(/SECRET_FIELDS\[key\]/);
    // The export reads integration_secrets for nobody; it is excluded outright.
    expect(exportRoute).toMatch(/integration_secrets/);
  });
});

test.describe("the home provider", () => {
  test("absent or unknown means Home Assistant", () => {
    expect(homeProviderFromSetting(undefined)).toBe("ha");
    expect(homeProviderFromSetting(null)).toBe("ha");
    expect(homeProviderFromSetting("homeassistant")).toBe("ha");
    expect(homeProviderFromSetting("openhab")).toBe("openhab");
    expect(isHomeProviderId("ha")).toBe(true);
    expect(isHomeProviderId("OpenHAB")).toBe(false);
  });

  test("the settings route refuses any other value and guards the key with the PIN", () => {
    const route = readFileSync(join(__dirname, "../src/app/api/settings/route.ts"), "utf8");
    expect(route).toMatch(/key === SETTINGS_KEYS\.homeProvider && !isHomeProviderId\(value\)/);
    expect(route).toMatch(/!SECRET_FIELDS\[key\] && key !== SETTINGS_KEYS\.homeProvider/);
    expect(route).toMatch(/key === SETTINGS_KEYS\.openhab && \(.*!openhabBase\(value\.url\)\)/);
  });

  test("a new catalogue row takes the family's provider from the server, never the request", () => {
    const route = readFileSync(join(__dirname, "../src/app/api/catalogue/route.ts"), "utf8");
    expect(route).toMatch(/provider = await readHomeProvider\(familyId\)/);
    expect(route).not.toMatch(/payload\.provider/);
  });
});

test.describe("Home Assistant as provider #1 sends exactly what it sent before", () => {
  const SETTINGS: HomeAssistantSettings = { url: "http://ha.local:8123/base", access_token: "eyJ.token", dashboards: [] };
  const STATES = [
    { entity_id: "light.kitchen", state: "on", attributes: { brightness: 128 } },
    { entity_id: "cover.garage", state: "closed", attributes: { device_class: "garage" } },
  ];

  function recorder() {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchStub = (async (input: URL | string, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      const url = String(input);
      if (url.endsWith("/api/states")) return new Response(JSON.stringify(STATES), { status: 200 });
      if (url.includes("/api/states/")) return new Response(JSON.stringify(STATES[0]), { status: 200 });
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    // AbortSignal objects differ per call; everything else must match.
    const shape = () => calls.map((c) => ({ url: c.url, ...c.init, signal: typeof c.init.signal }));
    return { fetch: fetchStub, shape, calls };
  }

  const io = (fetchStub: typeof fetch) => ({ fetch: fetchStub, loadSettings: async () => SETTINGS });

  test("states, one state and a service call: same URL, method, headers and body", async () => {
    const direct = recorder();
    const viaSeam = recorder();
    const provider = haProvider("fam", io(viaSeam.fetch));

    const a = await getHaStates("fam", ["cover.garage", "light.kitchen", "light.missing"], io(direct.fetch));
    const b = await provider.getStates(["cover.garage", "light.kitchen", "light.missing"]);
    expect([...b.entries()]).toEqual([...a.entries()]);
    expect([...b.keys()]).toEqual(["cover.garage", "light.kitchen"]);

    expect(await provider.getState("light.kitchen")).toEqual(await getHaState("fam", "light.kitchen", io(direct.fetch)));

    await callHaService("fam", "light", "turn_on", "light.kitchen", { brightness_pct: 40 }, io(direct.fetch));
    await provider.callService("light", "turn_on", "light.kitchen", { brightness_pct: 40 });

    expect(viaSeam.shape()).toEqual(direct.shape());
    expect(viaSeam.calls.map((c) => c.url)).toEqual([
      "http://ha.local:8123/base/api/states",
      "http://ha.local:8123/base/api/states/light.kitchen",
      "http://ha.local:8123/base/api/services/light/turn_on",
    ]);
    expect(viaSeam.calls[2].init.body).toBe(JSON.stringify({ brightness_pct: 40, entity_id: "light.kitchen" }));
  });

  test("listing every state reads the same single /api/states", async () => {
    const r = recorder();
    const all = await haProvider("fam", io(r.fetch)).listStates();
    expect(all.map((s) => s.entity_id)).toEqual(["light.kitchen", "cover.garage"]);
    expect(r.calls.map((c) => c.url)).toEqual(["http://ha.local:8123/base/api/states"]);
  });
});
