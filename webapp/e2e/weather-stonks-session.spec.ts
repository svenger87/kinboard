import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET as weatherGet } from "../src/app/api/weather/route";
import { GET as forecastGet } from "../src/app/api/weather/forecast/route";
import { GET as mapGet } from "../src/app/api/weather/map/route";
import { GET as tileGet } from "../src/app/api/weather/tile/[layer]/[z]/[x]/[y]/route";
import { GET as citiesGet } from "../src/app/api/cities/route";
import { GET as quoteGet } from "../src/app/api/stonks/quote/route";
import { GET as chartGet } from "../src/app/api/stonks/chart/route";
import { GET as searchGet } from "../src/app/api/stonks/search/route";
import { fetchWeather } from "../src/lib/attention/external-signals";
import { isStubDbUrl, STUB_FAMILY_ID, stubSessionAnswer, stubSessionCookie, withStubSession } from "./helpers/stub-session";

/**
 * The weather routes spend the household's OpenWeatherMap key, and the quote
 * routes ask Yahoo on its behalf: both answer a signed-in screen only, and
 * spend nothing for anyone else. And the attention board's rain signal, which
 * runs without a session, still gets the forecast: it asks the provider
 * directly rather than through the route.
 *
 * No stack: the provider is a stub fetch and so is the session
 * (helpers/stub-session.ts). Nothing leaves this machine.
 */

withStubSession();

const KEY = "owm-session-test-key";
const upstream: string[] = [];
const realFetch = globalThis.fetch;
let keyBefore: string | undefined;

const CURRENT = {
  dt: 1, coord: { lat: 53.55, lon: 10 }, main: { temp: 1, feels_like: 1, humidity: 1, temp_min: 1, temp_max: 1 },
  weather: [{ id: 800, main: "Clear", description: "", icon: "01d" }], wind: { speed: 1 }, visibility: 10000,
  sys: { sunrise: 1, sunset: 2 }, name: "Hamburg", timezone: 0,
};
function forecast() {
  // Eight 3-hour steps from the next midnight UTC: one whole day, rain likely.
  const start = Math.floor(Date.now() / 86_400_000 + 1) * 86_400;
  return {
    list: Array.from({ length: 16 }, (_, i) => ({
      dt: start + i * 3 * 3600,
      main: { temp: 5 + i, feels_like: 5, temp_min: 0, temp_max: 0, humidity: 70 },
      weather: [{ id: 500, main: "Rain", description: "", icon: "10d" }],
      wind: { speed: 3 }, pop: 0.8, dt_txt: "",
    })),
    city: { name: "Hamburg", coord: { lat: 53.55, lon: 10 }, timezone: 0 },
  };
}

test.beforeAll(() => {
  keyBefore = process.env.OPENWEATHERMAP_API_KEY;
  process.env.OPENWEATHERMAP_API_KEY = KEY;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    // The family's weather location, for the rain signal.
    if (isStubDbUrl(url) && new URL(url).searchParams.get("key") === "eq.weather_location") {
      return new Response(JSON.stringify([{ value: { type: "city", city: "Hamburg" } }]), { headers: { "content-type": "application/json" } });
    }
    const db = stubSessionAnswer(input, init);
    if (db) return db;
    upstream.push(url);
    const path = new URL(url).pathname;
    if (path.endsWith(".png")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
    if (path.endsWith("/direct")) return new Response(JSON.stringify([{ name: "Hamburg", lat: 53.55, lon: 10, country: "DE" }]));
    if (path.endsWith("/air_pollution")) return new Response(JSON.stringify({ list: [] }));
    if (path.endsWith("/forecast")) return new Response(JSON.stringify(forecast()));
    if (path.endsWith("/weather")) return new Response(JSON.stringify(CURRENT));
    return new Response("not stubbed", { status: 599 });
  }) as typeof fetch;
});

test.afterAll(() => {
  globalThis.fetch = realFetch;
  if (keyBefore === undefined) delete process.env.OPENWEATHERMAP_API_KEY;
  else process.env.OPENWEATHERMAP_API_KEY = keyBefore;
});

type Call = (signedIn: boolean) => Promise<Response>;
const req = (path: string, signedIn: boolean) =>
  new NextRequest(`http://localhost${path}`, signedIn ? { headers: { cookie: stubSessionCookie } } : undefined);

// With a session, each answers as it always has. The quote routes are asked
// with a parameter missing, so the signed-in answer (400) is theirs without
// a request to Yahoo; the point is that the session is checked first.
const ROUTES: [string, Call, number][] = [
  ["weather", (s) => weatherGet(req("/api/weather?city=Hamburg&lang=en&units=metric", s)), 200],
  ["weather/forecast", (s) => forecastGet(req("/api/weather/forecast?city=Hamburg&lang=en&units=metric", s)), 200],
  ["weather/map", (s) => mapGet(req("/api/weather/map?lat=53.55&lon=10", s)), 200],
  ["weather/tile", (s) => tileGet(req("/api/weather/tile/precipitation/6/33/21", s), { params: Promise.resolve({ layer: "precipitation", z: "6", x: "33", y: "21" }) }), 200],
  ["cities", (s) => citiesGet(req("/api/cities?q=Hamb", s)), 200],
  ["stonks/quote", (s) => quoteGet(req("/api/stonks/quote", s)), 400],
  ["stonks/chart", (s) => chartGet(req("/api/stonks/chart", s)), 400],
  ["stonks/search", (s) => searchGet(req("/api/stonks/search", s)), 400],
];

for (const [name, call, signedInStatus] of ROUTES) {
  test(`${name}: 401 without a session and nothing asked upstream; answers a signed-in screen`, async () => {
    upstream.length = 0;
    const anonymous = await call(false);
    expect(anonymous.status).toBe(401);
    expect(upstream).toEqual([]);

    const signedIn = await call(true);
    expect(signedIn.status, await signedIn.clone().text()).toBe(signedInStatus);
    if (signedInStatus === 200 && name !== "weather/map") expect(upstream.length).toBeGreaterThan(0);
  });
}

test("a quote request with symbols is refused without a session before Yahoo is asked", async () => {
  upstream.length = 0;
  const res = await quoteGet(req("/api/stonks/quote?symbols=AAPL,MSFT", false));
  expect(res.status).toBe(401);
  expect(upstream).toEqual([]);
});

test("the board's rain signal still gets today's forecast, without a session and with the family's key", async () => {
  upstream.length = 0;
  const weather = await fetchWeather(STUB_FAMILY_ID);
  expect(weather, "no weather: the signal would never fire").toBeDefined();
  expect(weather!.precipitationChance).toBe(80);
  expect(typeof weather!.temperatureMax).toBe("number");
  // Straight to the provider with the key, not through Tiedenwerk's own route.
  expect(upstream.some((u) => u.includes("/api/weather"))).toBe(false);
  expect(upstream.some((u) => new URL(u).pathname.endsWith("/forecast") && new URL(u).searchParams.get("appid") === KEY)).toBe(true);
});
