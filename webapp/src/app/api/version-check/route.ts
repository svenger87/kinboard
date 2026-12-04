import { NextResponse } from "next/server";
import { isNewerVersion, readCurrentVersion } from "@/lib/app-version";
import { legacyImageKind } from "@/lib/image-name";
import { appUserAgent } from "@/lib/user-agent";

// Module-level cache: every container instance hits the GitHub API at
// most once per 6h. Self-hoster's running stack does ~4 calls/day total,
// well under the unauthenticated rate limit (60/hr). An answer without a
// release (GitHub unreachable, rate limited) is kept for minutes only, so a
// blip at start-up doesn't hide an update for the next six hours.
let cache: { data: VersionCheckResult; expiresAt: number } | null = null;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 15 * 60 * 1000;

const REPO = "svenger87/tiedenwerk";

interface VersionCheckResult {
  current: string;
  latest: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  updateAvailable: boolean;
  // null = couldn't reach GitHub (rate limited, offline, etc.)
  // The frontend treats this as "show current only, no badge"
  fetchedAt: string;
}

interface GithubRelease {
  tag_name: string;
  html_url: string;
  published_at: string;
}

async function fetchLatestRelease(): Promise<GithubRelease | null> {
  try {
    const r = await fetch(
      `https://api.github.com/repos/${REPO}/releases/latest`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": appUserAgent("version check"),
        },
        // Edge cache hint; module cache above is the real cache
        next: { revalidate: 6 * 3600 },
      },
    );
    if (!r.ok) return null;
    return (await r.json()) as GithubRelease;
  } catch {
    return null;
  }
}

// Not cached with the rest: it is read from this process's environment, and
// costs nothing. True when Settings should show the image-name note
// (lib/image-name.ts).
function withImageNotice(data: VersionCheckResult) {
  const kind = legacyImageKind();
  return { ...data, legacyImageName: kind !== null, legacyImageKind: kind };
}

export async function GET() {
  if (cache && cache.expiresAt > Date.now()) {
    return NextResponse.json(withImageNotice(cache.data));
  }
  const current = await readCurrentVersion();
  const latest = await fetchLatestRelease();
  const data: VersionCheckResult = {
    current,
    latest: latest?.tag_name ?? null,
    releaseUrl: latest?.html_url ?? null,
    publishedAt: latest?.published_at ?? null,
    updateAvailable: latest ? isNewerVersion(latest.tag_name, current) : false,
    fetchedAt: new Date().toISOString(),
  };
  cache = { data, expiresAt: Date.now() + (latest ? CACHE_TTL_MS : FAILURE_TTL_MS) };
  return NextResponse.json(withImageNotice(data));
}
