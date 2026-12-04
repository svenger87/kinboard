import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorMessageKey, requestErrorFrom, RequestError } from "../src/lib/user-error";
import { icsFailureReason, icsTestReasonKey, type IcsTestFailure } from "../src/lib/ics-failure";

/**
 * A failed request shows a translated sentence, never the server's English
 * text (lib/user-error.ts, lib/ics-failure.ts). Settings → CalDAV showed
 * "Authentication failed — check the username and password" in a German
 * form, the feed test "Feed error: ICS fetch failed: HTTP 404", and creating
 * an integration token toasted "HTTP 500".
 */

const WEBAPP = resolve(__dirname, "..");
const catalogue = (code: string) => JSON.parse(readFileSync(join(WEBAPP, "messages", `${code}.json`), "utf8"));

test.describe("errorMessageKey", () => {
  const keys = { reasons: { auth: "errors.auth" }, statuses: { 401: "errors.token", 409: "errors.dupe" }, fallback: "errors.generic" };

  test("prefers the reason the route named, then the status, then the fallback", () => {
    expect(errorMessageKey(new RequestError("x", { status: 401, reason: "auth" }), keys)).toBe("errors.auth");
    expect(errorMessageKey(new RequestError("x", { status: 401, reason: "unheard_of" }), keys)).toBe("errors.token");
    expect(errorMessageKey(new RequestError("x", { status: 409 }), keys)).toBe("errors.dupe");
    expect(errorMessageKey(new RequestError("x", { status: 500 }), keys)).toBe("errors.generic");
  });

  test("never hands back the error's own text", () => {
    expect(errorMessageKey(new Error("Failed to connect to Home Assistant. Check the URL."), keys)).toBe("errors.generic");
    expect(errorMessageKey(new TypeError("Failed to fetch"), keys)).toBe("errors.generic");
    expect(errorMessageKey("HTTP 500", keys)).toBe("errors.generic");
    expect(errorMessageKey(undefined, keys)).toBe("errors.generic");
  });
});

test("requestErrorFrom keeps the server's text for the log and the status and reason for the page", async () => {
  const withBody = await requestErrorFrom(
    new Response(JSON.stringify({ error: "Invalid access token", reason: "auth" }), { status: 401 }),
  );
  expect(withBody).toBeInstanceOf(RequestError);
  expect([withBody.message, withBody.status, withBody.reason]).toEqual(["Invalid access token", 401, "auth"]);

  const htmlBody = await requestErrorFrom(new Response("<html>Bad gateway</html>", { status: 502 }));
  expect([htmlBody.message, htmlBody.status, htmlBody.reason]).toEqual(["HTTP 502", 502, undefined]);
});

test.describe("ICS feed test failures", () => {
  const cases: [unknown, IcsTestFailure][] = [
    [new Error("ICS URL must be http(s) or webcal"), "bad_url"],
    [new TypeError("Failed to parse URL from https://"), "bad_url"],
    [new Error("ICS fetch failed: HTTP 401"), "denied"],
    [new Error("ICS fetch failed: HTTP 403"), "denied"],
    [new Error("ICS fetch failed: HTTP 404"), "not_found"],
    [new Error("ICS fetch failed: HTTP 410"), "not_found"],
    [new Error("ICS fetch failed: HTTP 503"), "http"],
    [new Error("ICS response too large: 99999999 bytes (max 10485760)"), "too_large"],
    [new Error("Response was not an iCalendar document (content-type: text/html). Existing events were left untouched."), "not_calendar"],
    [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "unreachable"],
    [Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }), "unreachable"],
    [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "unreachable"],
    [new Error("something nobody planned for"), "unknown"],
  ];

  for (const [i, [err, reason]] of cases.entries()) {
    test(`#${i} ${(err as Error).message} -> ${reason}`, () => {
      expect(icsFailureReason(err)).toBe(reason);
    });
  }

  test("every reason has a sentence in all four catalogues, and anything else falls back to one", () => {
    const reasons = new Set(cases.map(([, r]) => r));
    for (const code of ["en", "de", "fr", "zh"]) {
      const sentences = catalogue(code).settings.ics.testReasons as Record<string, string>;
      for (const reason of reasons) expect(typeof sentences[icsTestReasonKey(reason)], `${code} ${reason}`).toBe("string");
      expect(typeof sentences[icsTestReasonKey(undefined)]).toBe("string");
      expect(typeof sentences[icsTestReasonKey("from_a_newer_server")]).toBe("string");
    }
  });
});
