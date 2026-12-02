import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { appUserAgent, browserCompatibleUserAgent } from "../src/lib/user-agent";

/*
  Every service the server calls hears the same name, version and contact:
  Open Food Facts, Photon, OpenHolidays and Wikimedia ask for exactly that in
  their usage policies, and a stray "Kinboard/1.0" left in one caller would
  quietly introduce the app under its old name.
*/

test("the header names the app, its version and how to reach it", () => {
  expect(appUserAgent(undefined, "1.17.0")).toBe("Tiedenwerk/1.17.0 (+https://tiedenwerk.com)");
  expect(appUserAgent("ICS sync", "1.17.0")).toBe("Tiedenwerk/1.17.0 ICS sync (+https://tiedenwerk.com)");
  expect(browserCompatibleUserAgent("reader mode", "1.17.0")).toBe(
    "Mozilla/5.0 (compatible; Tiedenwerk/1.17.0 reader mode) AppleWebKit/537.36",
  );
});

test("the browser-compatible header carries no link, and feeds use it (#661)", () => {
  // A CDN bot filter held CBC's feed open until the timeout for any request
  // whose User-Agent carried our link; without it the feed answered at once.
  expect(browserCompatibleUserAgent("news", "1.51.0")).not.toMatch(/https?:|\+/);
  for (const route of ["src/app/api/news/route.ts", "src/app/api/news/discover/route.ts"]) {
    const source = readFileSync(join(process.cwd(), route), "utf8");
    expect(source, route).toContain("browserCompatibleUserAgent(");
    expect(source, route).not.toContain("appUserAgent(");
  }
});

test("no caller writes its own User-Agent with the app's name in it", () => {
  const files = execFileSync("git", ["grep", "-l", "-i", "user-agent", "--", "src"], { cwd: process.cwd(), encoding: "utf8" })
    .split("\n")
    .filter((f) => f && f !== "src/lib/user-agent.ts");
  const offenders = files.filter((f) => /["'`][^"'`\n]*\b(Kinboard|Tiedenwerk)\b[^"'`\n]*["'`]/.test(
    readFileSync(join(process.cwd(), f), "utf8").split("\n").filter((l) => /user-agent|USER_AGENT|\bUA\b/i.test(l) || /^\s*["'`]Mozilla|^\s*["'`](Kinboard|Tiedenwerk)\//.test(l)).join("\n"),
  ));
  expect(offenders).toEqual([]);
});
