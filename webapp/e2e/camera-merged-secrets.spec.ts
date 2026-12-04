import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SECRET_FIELDS,
  SECRET_SENTINEL,
  applySentinels,
  mergeSecrets,
  mergeStoredSecrets,
  resolveSentinels,
  splitSecrets,
} from "../src/lib/integration-secrets";

/**
 * A camera's password is a registered secret (`cameras.*.auth.password`), so
 * after a settings save it lives in `integration_secrets` and the `settings`
 * row carries everything about that camera except the one field the proxy
 * cannot work without.
 *
 * Both camera routes read the row directly, which worked only for as long as
 * the password happened to still be sitting inline — the pre-v1.4.0 shape.
 * The moment a household saved anything on Settings → Cameras, the proxy
 * started building `rtsp://user:@host` and go2rtc answered
 * "streams: wrong user/pass". Observed on a real instance: it reads as a
 * wrong password rather than a missing one, which sends you to the camera.
 *
 * `getMergedSetting` is the one call server routes should use, and these
 * tests are here because the type system cannot tell the two reads apart —
 * both hand back a CameraSettings that looks complete.
 */

const KEY = "cameras";

const camera = (password?: string) => ({
  id: "cam-1",
  name: "Carport",
  stream_type: "rtsp",
  stream_url: "rtsp://10.0.0.5:554/Streaming/Channels/101",
  auth: { username: "admin", type: "digest", ...(password === undefined ? {} : { password }) },
  enabled: true,
  position: 0,
});

test("camera passwords are a registered secret, so they leave the settings row", () => {
  expect(SECRET_FIELDS[KEY]).toContain("cameras.*.auth.password");

  const { publicValue, secretValue } = splitSecrets(KEY, { cameras: [camera("hunter2")] });

  // What a route reading `settings` directly would get back:
  const asStored = publicValue as { cameras: { auth: Record<string, unknown> }[] };
  expect(asStored.cameras[0].auth.password).toBeUndefined();
  expect(asStored.cameras[0].auth.username).toBe("admin"); // everything else intact
  // Stored under the camera's id, not its position (see below).
  expect((secretValue as any).cameras["cam-1"].auth.password).toBe("hunter2");
});

test("merging puts the password back", () => {
  const { publicValue, secretValue } = splitSecrets(KEY, { cameras: [camera("hunter2")] });

  const merged = mergeSecrets(KEY, publicValue, secretValue) as {
    cameras: { auth: Record<string, unknown> }[];
  };
  expect(merged.cameras[0].auth.password).toBe("hunter2");
});

test("both camera routes read the merged value, not the settings row", () => {
  // The failure this guards is silent at the type level: a raw read returns a
  // CameraSettings that looks complete and is missing exactly one field.
  for (const route of [
    "src/app/api/cameras/route.ts",
    "src/app/api/cameras/webrtc/route.ts",
  ]) {
    const source = readFileSync(join(process.cwd(), route), "utf8");

    expect(source, `${route} must read merged settings`).toContain("getMergedSetting");
    expect(source, `${route} must not query the settings table directly`).not.toMatch(
      /from\(\s*["']settings["']\s*\)/,
    );
  }
});

/**
 * Camera passwords are stored by camera id, not by list position.
 *
 * Stored by position, removing the first of two cameras moved the second to
 * position 0, where the save handed it the first camera's password — sent
 * from then on to the second camera's host — and reordering swapped them.
 * Each case below goes through a whole save the way Settings → Cameras does
 * it: the screen gets the list with placeholders where passwords are
 * (applySentinels), changes it, sends it back, and the server resolves the
 * placeholders against what it had (resolveSentinels), splits off the
 * secrets (splitSecrets) and stores them (mergeStoredSecrets). Then the
 * proxies read the list back (mergeSecrets).
 */
test.describe("camera passwords follow the camera, not its position", () => {
  type Cam = { id: string; name: string; auth?: Record<string, unknown>; webrtc_config?: Record<string, unknown> };
  interface Stored {
    publicValue: unknown;
    secrets: Record<string, unknown>;
  }

  const cam = (id: string, password?: string, extra: Partial<Cam> = {}): Cam => ({
    id,
    name: id,
    ...(password === undefined ? {} : { auth: { username: `user-${id}`, type: "digest", password } }),
    ...extra,
  });

  /** A first save of a list with real passwords in it. */
  function firstSave(cameras: Cam[]): Stored {
    const { publicValue, secretValue } = splitSecrets(KEY, { cameras });
    return { publicValue, secrets: mergeStoredSecrets(KEY, {}, secretValue ?? {}) };
  }

  /** What the settings screen is given: the list with placeholders. */
  function screenView(stored: Stored): Cam[] {
    return (applySentinels(KEY, stored.publicValue, stored.secrets) as { cameras: Cam[] }).cameras;
  }

  /** A save from the screen: placeholders sent back where passwords were kept. */
  function save(stored: Stored, cameras: Cam[]): Stored {
    const previous = mergeSecrets(KEY, stored.publicValue, stored.secrets);
    const { publicValue, secretValue } = splitSecrets(KEY, resolveSentinels(KEY, { cameras }, previous));
    return { publicValue, secrets: mergeStoredSecrets(KEY, stored.secrets, secretValue ?? {}) };
  }

  /** The password each camera's proxy would use, by camera id. */
  function passwords(stored: Stored): Record<string, unknown> {
    const merged = mergeSecrets(KEY, stored.publicValue, stored.secrets) as { cameras: Cam[] };
    return Object.fromEntries(merged.cameras.map((c) => [c.id, c.auth?.password]));
  }

  test("removing the first camera leaves the second its own password", () => {
    let stored = firstSave([cam("A", "pw-A"), cam("B", "pw-B")]);
    const view = screenView(stored);
    expect(view.map((c) => c.auth?.password)).toEqual([SECRET_SENTINEL, SECRET_SENTINEL]);

    stored = save(stored, view.filter((c) => c.id !== "A"));
    expect(passwords(stored)).toEqual({ B: "pw-B" });
    // And A's password is gone from storage, not left behind for someone else.
    expect(JSON.stringify(stored.secrets)).not.toContain("pw-A");
  });

  test("reordering keeps each camera's password with it", () => {
    let stored = firstSave([cam("A", "pw-A"), cam("B", "pw-B"), cam("C", "pw-C")]);
    const [a, b, c] = screenView(stored);
    stored = save(stored, [c, a, b]);
    expect(passwords(stored)).toEqual({ C: "pw-C", A: "pw-A", B: "pw-B" });
    stored = save(stored, screenView(stored).reverse());
    expect(passwords(stored)).toEqual({ A: "pw-A", B: "pw-B", C: "pw-C" });
  });

  test("adding a camera in the middle disturbs nobody's password", () => {
    let stored = firstSave([cam("A", "pw-A"), cam("B", "pw-B")]);
    const [a, b] = screenView(stored);
    stored = save(stored, [a, cam("N", "pw-N"), b]);
    expect(passwords(stored)).toEqual({ A: "pw-A", N: "pw-N", B: "pw-B" });
  });

  test("a camera without a password does not inherit one when the list shifts", () => {
    let stored = firstSave([cam("A", "pw-A"), cam("B", undefined, { auth: { username: "u", type: "basic" } }), cam("C", "pw-C")]);
    stored = save(stored, screenView(stored).filter((c) => c.id !== "A"));
    expect(passwords(stored)).toEqual({ B: undefined, C: "pw-C" });
  });

  test("a numeric id is a key, not a position", () => {
    let stored = firstSave([cam("1700000000000", "pw-1"), cam("5", "pw-5")]);
    expect(Array.isArray((stored.secrets as { cameras: unknown }).cameras)).toBe(false);
    stored = save(stored, screenView(stored).reverse());
    expect(passwords(stored)).toEqual({ "5": "pw-5", "1700000000000": "pw-1" });
  });

  test("the TURN password follows the camera too", () => {
    let stored = firstSave([
      cam("A", undefined, { webrtc_config: { turn_server: "turn:a", turn_password: "turn-A" } }),
      cam("B", undefined, { webrtc_config: { turn_server: "turn:b", turn_password: "turn-B" } }),
    ]);
    stored = save(stored, screenView(stored).filter((c) => c.id !== "A"));
    const merged = mergeSecrets(KEY, stored.publicValue, stored.secrets) as { cameras: Cam[] };
    expect(merged.cameras[0].webrtc_config?.turn_password).toBe("turn-B");
  });

  test("a stored password is never merged into a camera whose sign-in was removed", () => {
    const stored = firstSave([cam("A", "pw-A")]);
    // The camera's auth was taken off by some other write; its password is still stored.
    const merged = mergeSecrets(KEY, { cameras: [cam("A")] }, stored.secrets) as { cameras: Cam[] };
    expect(merged.cameras[0].auth).toBeUndefined();
  });

  test("a camera without a usable id gets no stored password, and takes nobody else's", () => {
    const { secretValue } = splitSecrets(KEY, { cameras: [{ ...cam("x", "pw-x"), id: "a.b" }, { ...cam("y", "pw-y"), id: undefined }] });
    expect(JSON.stringify(secretValue ?? {})).not.toContain("pw-");
    for (const bad of ["__proto__", "a/b", "", "x".repeat(200)]) {
      const stored = firstSave([cam("A", "pw-A")]);
      const merged = mergeSecrets(KEY, { cameras: [cam(bad, undefined, { auth: { username: "u", type: "basic" } })] }, stored.secrets) as { cameras: Cam[] };
      expect(merged.cameras[0].auth?.password, bad).toBeUndefined();
    }
  });

  test.describe("a secrets row from before, stored by position", () => {
    const legacy = (cameras: Cam[], secrets: Array<string | null>): Stored => ({
      publicValue: splitSecrets(KEY, { cameras }).publicValue,
      secrets: { cameras: secrets.map((p) => (p === null ? null : { auth: { password: p } })) },
    });

    test("is read by position against the list it was written with", () => {
      const stored = legacy([cam("A", "x"), cam("B", "x")], ["pw-A", "pw-B"]);
      expect(passwords(stored)).toEqual({ A: "pw-A", B: "pw-B" });
      expect(screenView(stored).map((c) => c.auth?.password)).toEqual([SECRET_SENTINEL, SECRET_SENTINEL]);
    });

    test("and the first save after the update keeps every password and stores them by id", () => {
      let stored = legacy([cam("A", "x"), cam("B", "x")], ["pw-A", "pw-B"]);
      stored = save(stored, screenView(stored).filter((c) => c.id !== "A"));
      expect(passwords(stored)).toEqual({ B: "pw-B" });
      expect((stored.secrets as { cameras: unknown }).cameras).toEqual({ B: { auth: { password: "pw-B" } } });
    });

    test("a reorder as the first save after the update keeps them right", () => {
      let stored = legacy([cam("A", "x"), cam("B", "x")], ["pw-A", "pw-B"]);
      stored = save(stored, screenView(stored).reverse());
      expect(passwords(stored)).toEqual({ B: "pw-B", A: "pw-A" });
    });

    test("with more passwords than cameras (one was removed before), none is guessed", () => {
      // [A, B] with A removed by the old code: the list is [B], the row still
      // holds two passwords, and which is B's cannot be told.
      const stored = legacy([cam("B", "x")], ["pw-A", "pw-B"]);
      expect(passwords(stored)).toEqual({ B: undefined });
      // The screen shows B's password as empty, so it is entered again ...
      expect(screenView(stored)[0].auth?.password).toBeUndefined();
      // ... and once it is, that is what B uses.
      const after = save(stored, [{ ...screenView(stored)[0], auth: { username: "user-B", type: "digest", password: "pw-B-new" } }]);
      expect(passwords(after)).toEqual({ B: "pw-B-new" });
      expect(JSON.stringify(after.secrets)).not.toContain("pw-A");
    });

    test("an entry whose camera has no id is dropped, not shifted onto the next", () => {
      const stored = legacy([{ ...cam("x", "x"), id: "" }, cam("B", "x")], ["pw-0", "pw-B"]);
      expect(passwords(stored)).toEqual({ "": undefined, B: "pw-B" });
    });
  });
});
