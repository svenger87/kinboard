import { test, expect } from "@playwright/test";
import { isNewerVersion, readCurrentVersion } from "../src/lib/app-version";
import { GET as versionCheck } from "../src/app/api/version-check/route";

/**
 * Settings' "update available" note comes from /api/version-check, which
 * compares this build's version with GitHub's latest release.
 *
 * It used to cut everything after the `-` off both versions, so an install
 * on 1.52.0-rc.3 compared equal to v1.52.0 and was never told its stable
 * release was out. And it kept a failed GitHub call for six hours, the same
 * as an answer: one rate-limited request at start-up hid any update until
 * the afternoon.
 */

test.describe("isNewerVersion", () => {
  test("a release is newer than its own release candidates", () => {
    expect(isNewerVersion("v1.52.0", "1.52.0-rc.3")).toBe(true);
    expect(isNewerVersion("1.52.0", "v1.52.0-rc.13")).toBe(true);
  });

  test("a later candidate is newer, an earlier one is not", () => {
    expect(isNewerVersion("v1.52.0-rc.13", "1.52.0-rc.9")).toBe(true);
    expect(isNewerVersion("v1.52.0-rc.2", "1.52.0-rc.3")).toBe(false);
  });

  test("the same version, or an older one, is not an update", () => {
    expect(isNewerVersion("v1.52.0", "1.52.0")).toBe(false);
    expect(isNewerVersion("v1.51.4", "1.52.0-rc.3")).toBe(false);
    expect(isNewerVersion("v1.52.0-rc.3", "1.52.0")).toBe(false);
  });

  test("numbers compare as numbers", () => {
    expect(isNewerVersion("v1.10.0", "1.9.9")).toBe(true);
    expect(isNewerVersion("v2.0.0", "1.99.99")).toBe(true);
  });
});

test.describe("/api/version-check caching", () => {
  test("a failed GitHub call is retried within minutes; an answer is kept for hours", async () => {
    const current = await readCurrentVersion();
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    let calls = 0;
    let fail = true;
    let offset = 0;
    // Far in the future, so whatever an earlier test cached has expired.
    const base = realNow() + 365 * 24 * 3600_000;
    Date.now = () => base + offset;
    globalThis.fetch = (async () => {
      calls++;
      if (fail) return new Response("rate limited", { status: 403 });
      return Response.json({
        tag_name: `v${current}`,
        html_url: "https://example.invalid/release",
        published_at: "2026-12-01T00:00:00Z",
      });
    }) as typeof fetch;
    try {
      const first = await (await versionCheck()).json();
      expect(first.latest).toBeNull();
      expect(calls).toBe(1);

      // A minute later: still the cached failure.
      offset = 60_000;
      await versionCheck();
      expect(calls).toBe(1);

      // Twenty minutes later GitHub answers again, and is asked.
      fail = false;
      offset = 20 * 60_000;
      const later = await (await versionCheck()).json();
      expect(calls).toBe(2);
      expect(later.latest).toBe(`v${current}`);
      expect(later.updateAvailable).toBe(false);

      // An answer is kept: an hour on, GitHub is not asked again.
      offset = 80 * 60_000;
      await versionCheck();
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
      Date.now = realNow;
    }
  });
});
