import { test, expect } from "@playwright/test";
import { NextRequest, NextResponse } from "next/server";
import vm from "node:vm";
import {
  STORAGE_MIGRATION_INIT_SCRIPT,
  legacyStorageKey,
  migrateLegacyStorage,
  readStoredItem,
  renamedStorageKey,
} from "../src/lib/storage-keys";
import {
  FAMILY_STORE_COOKIE,
  LEGACY_FAMILY_STORE_COOKIES,
  familyStoreCookieStorage,
} from "../src/lib/family-store-cookie";
import { LEGACY_SESSION_COOKIES, SESSION_COOKIE, sessionTokenFrom, setSessionCookie } from "../src/lib/session-cookie";
import { proxy } from "../src/proxy";
import { PEER_HEADER, peerStamp } from "../src/lib/client-ip";
import { useFamilyStore } from "../src/stores/family-store";

/**
 * The browser-side names moved from Kinboard to Tiedenwerk, and a device that
 * updates keeps everything it had under the old names: its session, its
 * family store (which is what keeps a wall screen signed in), and its local
 * preferences. The old names are read until 2.0. e2e/rename-browser-ids-live.spec.ts
 * shows the same against a running app in a browser.
 */

/** An in-memory Storage, with the bits of the real one these helpers use. */
class MemoryStorage {
  private m = new Map<string, string>();
  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) this.m.set(k, v);
  }
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  dump() {
    return Object.fromEntries([...this.m.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
}

/** What a device kept before the rename, one key of every separator and both prefix kinds. */
const OLD_LOCAL = {
  "kinboard.palette": "fjord",
  kinboard_motion: "off",
  kinboard_text_scale: "1.25",
  "kinboard:getting_started_collapsed": "1",
  "kinboard-einkaufen-entered-from": "/",
  "kinboard:plugin_discover_dismissed:weather-radar": "1",
  "family-calendar-migrated-to-cookies": "true",
  "some-other-app": "x",
  kinboardish: "not ours: no separator",
};
const NEW_LOCAL = {
  "tiedenwerk.palette": "fjord",
  tiedenwerk_motion: "off",
  tiedenwerk_text_scale: "1.25",
  "tiedenwerk:getting_started_collapsed": "1",
  "tiedenwerk-einkaufen-entered-from": "/",
  "tiedenwerk:plugin_discover_dismissed:weather-radar": "1",
  "family-calendar-migrated-to-cookies": "true",
  "some-other-app": "x",
  kinboardish: "not ours: no separator",
};

test.describe("storage keys: the old name moves to the new one", () => {
  test("names map both ways, and only our own keys", () => {
    expect(renamedStorageKey("kinboard.palette")).toBe("tiedenwerk.palette");
    expect(renamedStorageKey("kinboard_layout_draft:48:abc")).toBe("tiedenwerk_layout_draft:48:abc");
    expect(renamedStorageKey("kinboard-stale-bundle-retries")).toBe("tiedenwerk-stale-bundle-retries");
    expect(renamedStorageKey("kinboard:home-automation:tab")).toBe("tiedenwerk:home-automation:tab");
    expect(renamedStorageKey("kinboardish")).toBeNull();
    expect(renamedStorageKey("tiedenwerk.palette")).toBeNull();
    expect(renamedStorageKey("x-kinboard.palette")).toBeNull();
    expect(legacyStorageKey("tiedenwerk_motion")).toBe("kinboard_motion");
    expect(legacyStorageKey("tiedenwerkish")).toBeNull();
  });

  test("every old key moves, prefix keys too; nothing else is touched", () => {
    const local = new MemoryStorage(OLD_LOCAL);
    expect(migrateLegacyStorage(local as unknown as Storage)).toBe(6);
    expect(local.dump()).toEqual(new MemoryStorage(NEW_LOCAL).dump());
    // A second run has nothing left to do.
    expect(migrateLegacyStorage(local as unknown as Storage)).toBe(0);
  });

  test("a key under both names keeps the new value, and the old one goes", () => {
    const s = new MemoryStorage({ "kinboard.palette": "old", "tiedenwerk.palette": "new" });
    migrateLegacyStorage(s as unknown as Storage);
    expect(s.dump()).toEqual({ "tiedenwerk.palette": "new" });
  });

  test("session-storage keys move the same way (settings unlock, layout drafts)", () => {
    const s = new MemoryStorage({
      kinboard_settings_unlock: "unlocked",
      "kinboard_layout_draft:48:L1": "{}",
      "kinboard_layout_draft:L2": "{}",
    });
    migrateLegacyStorage(s as unknown as Storage);
    expect(s.dump()).toEqual({
      tiedenwerk_settings_unlock: "unlocked",
      "tiedenwerk_layout_draft:48:L1": "{}",
      // The pre-grid draft shape keeps its shape; layout-editor.tsx's legacyDraftKey removes it.
      "tiedenwerk_layout_draft:L2": "{}",
    });
  });

  test("readStoredItem: new wins, old is moved on first read, neither is null", () => {
    const s = new MemoryStorage({ kinboard_motion: "reduced", "tiedenwerk.palette": "new", "kinboard.palette": "old" });
    expect(readStoredItem(s as unknown as Storage, "tiedenwerk.palette")).toBe("new");
    expect(readStoredItem(s as unknown as Storage, "tiedenwerk_motion")).toBe("reduced");
    expect(s.getItem("kinboard_motion")).toBeNull();
    expect(s.getItem("tiedenwerk_motion")).toBe("reduced");
    expect(readStoredItem(s as unknown as Storage, "tiedenwerk_festival")).toBeNull();
    expect(readStoredItem(null, "tiedenwerk_motion")).toBeNull();
  });

  test("storage that throws (private mode) is no error", () => {
    const broken = {
      get length(): number {
        throw new Error("SecurityError");
      },
      key: () => null,
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(migrateLegacyStorage(broken as unknown as Storage)).toBe(0);
    expect(readStoredItem(broken as unknown as Storage, "tiedenwerk_motion")).toBeNull();
  });

  test("the inline init script does what migrateLegacyStorage does, in both storages", () => {
    const localStorage = new MemoryStorage({ ...OLD_LOCAL, "tiedenwerk.palette": "kept" });
    const sessionStorage = new MemoryStorage({ kinboard_settings_unlock: "unlocked", "kinboard_layout_draft:48:L1": "{}" });
    vm.runInNewContext(STORAGE_MIGRATION_INIT_SCRIPT, { localStorage, sessionStorage });
    const viaFunction = new MemoryStorage({ ...OLD_LOCAL, "tiedenwerk.palette": "kept" });
    migrateLegacyStorage(viaFunction as unknown as Storage);
    expect(localStorage.dump()).toEqual(viaFunction.dump());
    expect(localStorage.getItem("tiedenwerk.palette")).toBe("kept");
    expect(sessionStorage.dump()).toEqual({ tiedenwerk_settings_unlock: "unlocked", "tiedenwerk_layout_draft:48:L1": "{}" });
    // No storage at all (a sandboxed frame) is no error either.
    expect(() => vm.runInNewContext(STORAGE_MIGRATION_INIT_SCRIPT, {})).not.toThrow();
  });

  test("the root layout runs the init script before every other script", async () => {
    const { readFileSync } = await import("node:fs");
    const layout = readFileSync("src/app/layout.tsx", "utf8");
    const first = layout.indexOf("<script");
    expect(first).toBeGreaterThan(-1);
    expect(layout.slice(first, first + 120)).toContain("STORAGE_MIGRATION_INIT_SCRIPT");
  });
});

/** A document.cookie that behaves like a browser's for name=value;expires=…;path=/ writes. */
class CookieJar {
  private m = new Map<string, string>();
  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) this.m.set(k, v);
  }
  get cookie() {
    return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  set cookie(line: string) {
    const [pair, ...attrs] = line.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const expires = attrs.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith("expires="));
    if (expires && new Date(expires.slice(8)).getTime() <= Date.now()) this.m.delete(name);
    else this.m.set(name, pair.slice(eq + 1));
  }
  names() {
    return [...this.m.keys()].sort();
  }
  raw(name: string) {
    return this.m.get(name);
  }
}

const STORE = { state: { family: { id: "fam-1", name: "Test" }, device: { id: "dev-1", name: "Kitchen" } }, version: 0 };
const encoded = encodeURIComponent(JSON.stringify(STORE));

test.describe("the family store cookie: a signed-in device stays signed in", () => {
  test("names", () => {
    expect(FAMILY_STORE_COOKIE).toBe("tiedenwerk-family");
    expect(LEGACY_FAMILY_STORE_COOKIES).toEqual(["family-calendar-storage"]);
  });

  test("only the old cookie: it is read, written under the new name, and expired", () => {
    const jar = new CookieJar({ "family-calendar-storage": encoded, NEXT_LOCALE: "de" });
    const storage = familyStoreCookieStorage(LEGACY_FAMILY_STORE_COOKIES, jar);
    expect(JSON.parse(storage.getItem(FAMILY_STORE_COOKIE)!)).toEqual(STORE);
    expect(jar.names()).toEqual(["NEXT_LOCALE", "tiedenwerk-family"]);
    expect(decodeURIComponent(jar.raw("tiedenwerk-family")!)).toBe(JSON.stringify(STORE));
  });

  test("both cookies: the new one wins and the old one goes", () => {
    const newer = encodeURIComponent(JSON.stringify({ ...STORE, state: { ...STORE.state, device: { id: "dev-2" } } }));
    const jar = new CookieJar({ "family-calendar-storage": encoded, "tiedenwerk-family": newer });
    const storage = familyStoreCookieStorage(LEGACY_FAMILY_STORE_COOKIES, jar);
    expect(JSON.parse(storage.getItem(FAMILY_STORE_COOKIE)!).state.device.id).toBe("dev-2");
    expect(jar.names()).toEqual(["tiedenwerk-family"]);
  });

  test("signing out removes both, so the old cookie can't sign the device back in", () => {
    const jar = new CookieJar({ "family-calendar-storage": encoded, "tiedenwerk-family": encoded });
    const storage = familyStoreCookieStorage(LEGACY_FAMILY_STORE_COOKIES, jar);
    storage.removeItem(FAMILY_STORE_COOKIE);
    expect(jar.names()).toEqual([]);
    expect(storage.getItem(FAMILY_STORE_COOKIE)).toBeNull();
  });

  test("the real zustand store hydrates its family and device from the old cookie", async () => {
    const jar = new CookieJar({ "family-calendar-storage": encoded });
    const g = globalThis as unknown as { document?: unknown; window?: unknown };
    const prior = { document: g.document, window: g.window };
    g.document = jar;
    try {
      // Created at import with no document, so empty; this is the read a page load does.
      await useFamilyStore.persist.rehydrate();
      expect(useFamilyStore.getState().family?.id).toBe("fam-1");
      expect(useFamilyStore.getState().device?.id).toBe("dev-1");
      expect(jar.names()).toEqual(["tiedenwerk-family"]);
    } finally {
      g.document = prior.document;
      g.window = prior.window;
    }
  });
});

test.describe("the session cookie: the old name still signs in, and is re-issued", () => {
  const req = (path: string, cookie: string, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost${path}`, { headers: { cookie, ...headers } });

  test("names", () => {
    expect(SESSION_COOKIE).toBe("tiedenwerk_session");
    expect(LEGACY_SESSION_COOKIES).toEqual(["kinboard_session"]);
  });

  test("readers take the new cookie first, the old one second", () => {
    expect(sessionTokenFrom(req("/", "kinboard_session=OLD").cookies)).toBe("OLD");
    expect(sessionTokenFrom(req("/", "tiedenwerk_session=NEW; kinboard_session=OLD").cookies)).toBe("NEW");
    expect(sessionTokenFrom(req("/", "other=1").cookies)).toBeUndefined();
  });

  const setCookies = (res: Response) => res.headers.getSetCookie();

  test("the proxy re-issues an old cookie under the new name, a year long, and expires the old", async () => {
    const res = await proxy(req("/calendar", "kinboard_session=TOKEN123; NEXT_LOCALE=de"));
    const set = setCookies(res);
    const fresh = set.find((c) => c.startsWith("tiedenwerk_session="));
    expect(fresh, set.join("\n")).toBeTruthy();
    expect(fresh).toMatch(/^tiedenwerk_session=TOKEN123;/);
    expect(fresh).toMatch(/Max-Age=31536000/i);
    expect(fresh).toMatch(/Path=\//i);
    expect(fresh).toMatch(/HttpOnly/i);
    expect(fresh).toMatch(/SameSite=lax/i);
    expect(fresh).not.toMatch(/Secure/i);
    const gone = set.find((c) => c.startsWith("kinboard_session="));
    expect(gone).toMatch(/^kinboard_session=;/);
    expect(gone).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    // The request this rides on is answered with the old cookie too.
    const api = await proxy(req("/api/realtime", "kinboard_session=TOKEN123"));
    expect(setCookies(api).some((c) => c.startsWith("tiedenwerk_session=TOKEN123;"))).toBe(true);
  });

  test("behind TLS the re-issued cookie is Secure, like the one the routes set", async () => {
    // From a proxy on the docker network, so its forwarded scheme counts (lib/client-ip.ts).
    const res = await proxy(req("/", "kinboard_session=T", { "x-forwarded-proto": "https", [PEER_HEADER]: peerStamp("172.18.0.2", false) }));
    expect(setCookies(res).find((c) => c.startsWith("tiedenwerk_session="))).toMatch(/Secure/);
  });

  test("with both cookies only the old one goes; with only the new one nothing is set", async () => {
    const both = setCookies(await proxy(req("/", "tiedenwerk_session=NEW; kinboard_session=OLD")));
    expect(both.some((c) => c.startsWith("tiedenwerk_session="))).toBe(false);
    expect(both.some((c) => c.startsWith("kinboard_session=;"))).toBe(true);
    expect(setCookies(await proxy(req("/", "tiedenwerk_session=NEW")))).toEqual([]);
    expect(setCookies(await proxy(req("/", "")))).toEqual([]);
  });

  test("the routes that mint a session are left alone: they set the fresh token themselves", async () => {
    for (const path of ["/api/session/join", "/api/session/create", "/api/session/resume"]) {
      expect(setCookies(await proxy(req(path, "kinboard_session=OLD"))), path).toEqual([]);
    }
    // But not the other session routes, which only read it.
    expect(setCookies(await proxy(req("/api/session/token", "kinboard_session=OLD"))).some((c) => c.startsWith("tiedenwerk_session=OLD;"))).toBe(true);
  });

  test("signing in again sets the new cookie and expires an old one", () => {
    const res = NextResponse.json({});
    setSessionCookie(req("/api/session/join", "kinboard_session=STALE"), res.cookies, "FRESH");
    const set = setCookies(res);
    expect(set.find((c) => c.startsWith("tiedenwerk_session="))).toMatch(/^tiedenwerk_session=FRESH;.*Max-Age=31536000/i);
    expect(set.some((c) => c.startsWith("kinboard_session=;"))).toBe(true);
  });
});
