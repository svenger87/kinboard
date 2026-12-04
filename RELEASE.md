# Release process

How a new Tiedenwerk version reaches `ghcr.io` and the GitHub Releases page.

This document is the maintainer's checklist. End-users and contributors don't need to read it.

## Versioning

Tiedenwerk follows [Semantic Versioning 2.0.0](https://semver.org/):

- **Major (`X.0.0`)** — breaking change for self-hosters: schema migration that requires manual action, removed integration, env-var rename, dropped Node/Postgres/Docker version, etc.
- **Minor (`x.Y.0`)** — new feature, new integration, new locale, new settings page; everything is backwards-compatible.
- **Patch (`x.y.Z`)** — bug fix, security patch, doc fix, dep bump.

Breaking changes are documented in `CHANGELOG.md` under a `### Removed` or prominently flagged in `### Changed`. Avoid them when reasonable — self-hosters update on their own schedule and a noisy upgrade story erodes trust.

## Pre-releases (the `next` channel)

Community testers offered to try changes before they ship — issue #19's
reporter among them. Release candidates are how that happens, and the
publishing pipeline already handles them.

**Cutting one.** Release candidates come straight from `main`: a commit
that changes only the version, then a tag on that commit.

```bash
git switch main && git pull --ff-only

# 1. Bump the version FIRST (package.json and package-lock.json).
cd webapp && npm version 1.6.0-rc.1 --no-git-tag-version && cd ..
git add webapp/package.json webapp/package-lock.json
git commit -m "release: bump version for v1.6.0-rc.1"
git push origin main

# 2. Then tag the commit that carries the bump: annotated, one sentence.
git tag -a v1.6.0-rc.1 -m "Tiedenwerk 1.6.0-rc.1: <what is in it>"
git push origin v1.6.0-rc.1
```

**Why the bump matters on a pre-release.** It is tempting to skip it —
the version only "really" changes at the stable release. But Settings
shows `package.json`'s version, so an RC without the bump identifies itself
as the last stable release, and testers cannot report which candidate they
are on — which contradicts the instruction further down this page to report
against the exact version rather than "next". (1.6.0's rc.1 and rc.2 shipped
without it. The service worker's cache name carries the build's git revision
as well as the version since then, so a missed bump no longer keeps stale
chunks around; the version in Settings is still wrong.)

**Check `main` before you tag.** Other pull requests may be merged while you
work. Tag only after the bump's push has gone through, and only the bump
commit: `git ls-remote origin refs/heads/main` must show the commit you are
about to tag. A tag on a commit that never reached `main` builds and
publishes images from outside its history.

Any tag with a prerelease identifier (`-rc.1`, `-beta.2`, `-alpha.1`)
publishes the exact version (`1.6.0-rc.1`) and the moving `next` tag; see
[Image tags](#image-tags) for the full list.

After the multi-architecture image has been published, the Docker workflow
creates the GitHub Release from that tag and marks it as a pre-release. Its
notes are the candidate's own `## [X.Y.Z-rc.N]` section of `CHANGELOG.md` if it
has one, else `## [Unreleased]`, where the candidates' entries collect until
the stable cut (`scripts/release-notes.sh`); with nothing there, GitHub's
generated notes, and a warning in the job. It is
safe to rerun the workflow: if the release already exists, the publication job
leaves it alone. This keeps the candidate off the latest stable release and
avoids notifying everyone watching stable releases.

**What a pre-release cannot break.** `latest` is published only from a
stable version tag — a `v*` tag without a `-` in it — never from a push to
`main` and never from a release candidate. (It used to follow every push to
`main`, so a release candidate's version bump moved it: after v1.7.0,
`latest` pointed at 1.7.1-rc.1.) `docker/metadata-action` also omits the
`{{major}}` and `{{major}}.{{minor}}` aliases for prerelease versions, so
`v1.6.0-rc.1` cannot claim `1` or `1.6` either. Stable self-hosters see
nothing.

**Telling a tester how to opt in** — they set one line in
`webapp/docker/.env`:

```bash
TIEDENWERK_TAG=next
```

then `cd webapp/docker && ./start.sh up`. If they run the Diun
auto-update overlay they keep receiving each new RC automatically. To go
back to stable, remove the line (or set `TIEDENWERK_TAG=latest`; an older `.env` with `KINBOARD_TAG` works too) and bring
the stack up again.

Point testers at [Self-hosting → Pre-release channel](https://github.com/svenger87/tiedenwerk/wiki/Self-hosting#pre-release-channel)
rather than repeating the instructions in the issue thread.

**Ask testers to report against the exact version**, not "next" — `next`
moves, so "broken on next" is unactionable a week later. The version is
shown in Settings.

## Cadence

Since 15 December 2026 a stable release comes out **every second Tuesday**
(15 Dec, 29 Dec, 12 Jan, …).

- It is cut from the newest release candidate that has run on the
  maintainer's household for at least three days. A candidate that is
  younger, or that showed a problem there, waits for the next date.
- If nothing user-visible landed since the last stable release, that date is
  skipped.
- Between two dates, a stable **patch** release (`X.Y.Z+1`) comes out only for
  a security fix or a regression in the current stable release; see the
  hotfix workflow below.
- Release candidates go to `next` whenever they're ready, independent of the
  dates. Each one runs on the household before it is tagged.

Don't cut a release for a single typo fix unless it's user-visible enough to matter.

## Pre-release checklist

Before tagging:

- [ ] `[Unreleased]` section in `CHANGELOG.md` is accurate (compare against `git log` since the last release tag)
- [ ] No uncommitted local changes; `git status` is clean
- [ ] `npm run lint` passes locally
- [ ] CI is green on `main`
- [ ] If schema changed: a `migrations/NNN_topic.sql` file landed and is idempotent
- [ ] No new env vars without `.env.example` entries
- [ ] If a breaking change: it's flagged prominently in CHANGELOG and a migration note exists in the wiki

## Cutting the release

Pick the new version `X.Y.Z` based on what's in `[Unreleased]`. Every change
reaches `main` as a pull request that is squash-merged; a release is two more
commits on `main` and a tag.

### 1. Prepare: changelog and release notes, as a pull request

A pull request titled `release: prepare X.Y.Z, changelog and release notes`
that:

- moves the entries under `[Unreleased]` in `CHANGELOG.md` into a dated
  section, and leaves `[Unreleased]` empty at the top:

  ```diff
   ## [Unreleased]
   
  +## [X.Y.Z] - YYYY-MM-DD
  +
  +...the entries that were under [Unreleased]...
  ```

- updates the link references below the sections:

  ```diff
  -[Unreleased]: https://github.com/svenger87/tiedenwerk/compare/vA.B.C...HEAD
  +[Unreleased]: https://github.com/svenger87/tiedenwerk/compare/vX.Y.Z...HEAD
  +[X.Y.Z]: https://github.com/svenger87/tiedenwerk/compare/vA.B.C...vX.Y.Z
  ```

- adds the hand-written release notes, `docs/release-notes/vX.Y.Z.md`, with
  an **Upgrading** section first (see [The GitHub Release](#6-the-github-release)).

Squash-merge it like any other pull request.

### 2. Bump the version on `main`

A commit that changes only the version, pushed to `main`:

```bash
git switch main && git pull --ff-only
cd webapp && npm version X.Y.Z --no-git-tag-version && cd ..
git add webapp/package.json webapp/package-lock.json
git commit -m "release: bump version for vX.Y.Z"
git push origin main
git ls-remote origin refs/heads/main     # must be the bump commit
```

Only the webapp's `package.json` carries a version (the root has none).

### 3. Tag the release

```bash
git tag -a vX.Y.Z -m "Tiedenwerk X.Y.Z: <one-sentence summary>"
git push origin vX.Y.Z
```

Annotated tag, not lightweight. As with a release candidate, tag only after
the bump's push went through and `main` still points at it.

### 4. What the tag starts

The tag push runs `.github/workflows/docker.yml`, on GitHub's hosted runners:

1. builds every image for amd64 and arm64 and pushes the multi-architecture
   manifests under the tags in [Image tags](#image-tags), under the new and
   the old image names;
2. creates the GitHub Release (`scripts/publish-release.sh`, step 6) with
   `compose.yml` attached, made for this version;
3. builds the desktop app's packages and attaches them to that release
   (`.github/workflows/desktop.yml`).

`.github/workflows/release-rhythm.yml` then updates the bookkeeping: the
roadmap issue's "current stable" line, and the `release-due` issue for that
date is closed. It never tags or publishes anything itself.

### 5. Upgrade instructions in the release body

Write the upgrade command as:

```bash
git pull --ff-only
./start.sh up
```

**Not** a bare `docker compose pull && docker compose up -d`. Compose doesn't read
`COMPOSE_FILES` from `.env` (that is `start.sh`'s setting), so the bare form drops every
overlay an install chose there — Traefik, a source build — and skips `start.sh`'s checks.
Before 1.15 it also dropped the image overlay and quietly rebuilt the webapp from the
source on disk: a no-op upgrade with no error, reported in #106, where a self-hoster
stayed on 1.5.0 across several attempts. For a one-file install (`compose.yml`), the
release notes say so separately: there, `docker compose pull && docker compose up -d`
is the upgrade.

### 6. The GitHub Release

Stable release notes are written by hand, with an **Upgrading** section first
(see v1.17.0). Put them in `docs/release-notes/vX.Y.Z.md` **before tagging**,
in the commit the tag points at. Once the image is published, the Docker
workflow's `release` job (`scripts/publish-release.sh`) then:

- with `docs/release-notes/vX.Y.Z.md` in the tagged tree: publishes the
  release, titled "Tiedenwerk vX.Y.Z", with that file as its body;
- without it: creates the release as a **draft**, with the `## [X.Y.Z]`
  section of `CHANGELOG.md` as a starting point (`scripts/release-notes.sh`).
  Nothing is announced. Open it under **Releases**, write the Upgrading
  section, and publish it by hand.

A release candidate is published at once as a pre-release, as before (see
"Pre-releases" above). A release that already exists for the tag, published
or draft, is never touched, so a rerun is harmless and a release made by hand
first stays as it is.

### 7. Verify the published image

```bash
docker pull ghcr.io/svenger87/tiedenwerk:X.Y.Z
docker manifest inspect ghcr.io/svenger87/tiedenwerk:X.Y.Z | grep architecture
# the old name must carry the same digest until 2.0
docker buildx imagetools inspect ghcr.io/svenger87/tiedenwerk:X.Y.Z --format '{{json .Manifest}}' | jq -r .digest
docker buildx imagetools inspect ghcr.io/svenger87/kinboard:X.Y.Z --format '{{json .Manifest}}' | jq -r .digest
```

Should show both `amd64` and `arm64`. If only one arch is present, the merge job failed; investigate before announcing.

## Image tags

What each event publishes, from the `*_TAGS` lists in `docker.yml`:

| Event | `tiedenwerk`, `tiedenwerk-updater`, `tiedenwerk-webhook` | `tiedenwerk-aio` | `tiedenwerk-postgres` |
|---|---|---|---|
| Push to `main` | `main`, `sha-<short>` | `main`, `sha-<short>` | `17-main`, `17-sha-<short>` |
| Release candidate `vX.Y.Z-rc.N` | `X.Y.Z-rc.N`, `next`, `sha-<short>` | `X.Y.Z-rc.N`, `next`, `sha-<short>` | `17-X.Y.Z-rc.N`, `17-next`, `17-sha-<short>` |
| Stable `vX.Y.Z` | `X.Y.Z`, `X.Y`, `X`, `latest`, `sha-<short>` | `X.Y.Z`, `latest`, `sha-<short>` | `17-X.Y.Z`, `17`, `17-sha-<short>` |

- Version tags carry no `v` (`1.6.0`, not `v1.6.0`).
- A push to `main` that changes only documentation (`docs/`, `*.md`,
  `LICENSE`) builds no images. A tag always builds.
- Pull requests never push an image.
- Every image is published again under its old name (`ghcr.io/svenger87/kinboard`,
  `kinboard-updater`, `kinboard-webhook`, `kinboard-postgres`, `kinboard-aio`)
  with the same tags and the same digest, until 2.0: the 2.0 release removes
  the `LEGACY_*` names and the `images:` lines naming them from `docker.yml`.

## Post-release

- [ ] Test the published image on a fresh box (a git install's `./start.sh up`, or `compose.yml` with `docker compose up -d`)
- [ ] Tweet / Mastodon post / Discussions announcement (link to the GitHub Release page, mention 1–2 highlights)
- [ ] If breaking change: write a wiki migration note linked from the release notes
- [ ] If the release forces users to re-authenticate, or changes what the
      database enforces: write `docs/release-notes/vX.Y.Z.md` and use it as the
      release body instead of the changelog extract. The changelog says what
      changed; a note like that has to say what the reader must *do*, and say
      it before anything else. `docs/release-notes/v1.6.0.md` is the worked
      example — it leads with "write your join code down first", because
      upgrading without it locks you out of your own instance.
- [ ] If security fix: ensure CVE/advisory is published on GitHub Security tab

## Hotfix workflow (urgent patch)

If `X.Y.Z` ships with a critical bug and you need to ship `X.Y.Z+1` immediately:

1. Fix it on `main` first, as a normal pull request.
2. If `main` holds nothing else that should wait, cut `X.Y.Z+1` from `main`
   as above. Otherwise branch from the tag (`git switch -c hotfix/X.Y.Z+1 vX.Y.Z`),
   cherry-pick the fix, add a dated `## [X.Y.Z+1]` section to `CHANGELOG.md`
   and the release notes, bump the version, and tag that commit `vX.Y.Z+1`.
   A tag builds and publishes from whichever commit it is on.
3. On the hotfix-branch path, bring the changelog section and the release
   notes to `main` in a pull request afterwards, so the next release doesn't
   lose them.

## Yanking a release (last resort)

If a release ships with a regression bad enough to warrant pulling:

1. **Don't delete the git tag.** That breaks anyone who already pulled.
2. Edit the GitHub Release: mark as "pre-release" + prepend a `⚠️ Yanked: <reason> — please use vX.Y.Z+1` banner to the release notes.
3. Optionally, delete the `:latest` and `:X` Docker tags (but keep `:X.Y.Z` so existing pinned deployments don't break): use `gh api -X DELETE /user/packages/container/<package>/versions/<id>`, **once per package**: `tiedenwerk`, and `kinboard` for as long as the old name is published (until 2.0). The old name carries the same tags; skipping it leaves `:latest` on the yanked release for every install still on the old name.
4. Cut the next patch as a hotfix (above) ASAP.
5. Note the yank in the CHANGELOG of the replacement version.

This has never been needed yet. Keep it that way by following the pre-release checklist.
