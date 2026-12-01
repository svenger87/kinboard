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

**Cutting one:**

```bash
# 1. Bump the version FIRST — see below for why this is not optional.
#    webapp/package.json:  "version": "1.6.0-rc.1"
git add webapp/package.json
git commit -m "release: bump version for v1.6.0-rc.1"

# 2. Then tag the commit that carries the bump.
git tag v1.6.0-rc.1
git push origin v1.6.0-rc.1
```

**Why the bump matters on a pre-release.** It is tempting to skip it —
the version only "really" changes at the stable release. Two things break
if you do, and rc.1 and rc.2 of 1.6.0 both shipped with them broken:

- **The service worker never evicts its cache.** `CACHE_NAME` is
  `kinboard-<package.json version>`, substituted at build time, and the SW
  deletes every cache whose name doesn't match on activate. Leave the
  version alone and the key is identical across builds, so stale
  `_next/static/chunks/*` survive — which is exactly the ChunkLoadError
  the mechanism exists to prevent, aimed at the people most likely to be
  auto-updating.
- **Testers cannot report a version.** Settings shows
  `package.json`'s version, so an RC identifies itself as the last stable
  release. That directly contradicts the instruction further down this
  page to report against the exact version rather than "next".

Any tag with a prerelease identifier (`-rc.1`, `-beta.2`, `-alpha.1`)
publishes two image tags: the exact version (`1.6.0-rc.1`) and a moving
`next` tag pointing at the newest pre-release.

After the multi-architecture image has been published, the Docker workflow
creates the GitHub Release from that tag and marks it as a pre-release. Its
notes are the candidate's own `## [X.Y.Z-rc.N]` section of `CHANGELOG.md` if it
has one, else `## [Unreleased]`, where the candidates' entries collect until
the stable cut (`scripts/release-notes.sh`); with nothing there, GitHub's
generated notes, and a warning in the job. It is
safe to rerun the workflow: if the release already exists, the publication job
leaves it alone. This keeps the candidate off the latest stable release and
avoids notifying everyone watching stable releases.

**What a pre-release cannot break.** `latest` is gated on a push to the
default branch, and a tag push is never that — so a release candidate can
never become `latest`. `docker/metadata-action` also omits the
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

There's no fixed release cadence. Cut a release when:

- A meaningful chunk of `[Unreleased]` has accumulated (5+ entries, or one big feature), **or**
- A security fix needs to ship, **or**
- It's been ~6 weeks since the last release and there are queued items

Don't cut a release for a single typo fix unless it's user-visible enough to matter.

## Pre-release checklist

Before tagging:

- [ ] `[Unreleased]` section in `CHANGELOG.md` is accurate (compare against `git log` since the last release tag)
- [ ] No uncommitted local changes; `git status` is clean
- [ ] `npm run lint` passes locally
- [ ] CI is green on `tiedenwerk/main`
- [ ] If schema changed: a `migrations/NNN_topic.sql` file landed and is idempotent
- [ ] No new env vars without `.env.example` entries
- [ ] If a breaking change: it's flagged prominently in CHANGELOG and a migration note exists in the wiki
- [ ] **1.18.0 only:** remove the `# PRE-RELEASE:` line at the top of `compose.yml` and its test in `webapp/e2e/compose-file.spec.ts` ("before 1.18 is released"), and drop this item. It tells people who find the file on main that it needs the release that ships it (RFC-023)
- [ ] **1.18.0 only:** make the one-file install `install.sh`'s default: change the `git` in `INSTALL_MODE="${TIEDENWERK_INSTALL_MODE:-${KINBOARD_INSTALL_MODE:-git}}"` to `one-file`, `--git` and `TIEDENWERK_INSTALL_MODE=git` (or the old `KINBOARD_INSTALL_MODE=git`) keep the old path, update the default-path tests in `webapp/e2e/install-sh.spec.ts` and its RELEASE.md test, and point README's install line at it. Until then `--one-file` is an opt-in, because the newest release's image has no `kinboard-init` (RFC-023 §4.9, PR 8)
- [ ] **1.18.0 only:** remove the "from 1.18" notes in the docs, which keep people on 1.17 from following steps that need 1.18: the "From Tiedenwerk 1.18" box at the top of `docs/wiki/Compose-UIs.md`, the "Needs Tiedenwerk 1.18 or newer" box and the "until 1.18" sentences in `docs/wiki/Quick-start.md`, the "From 1.18"/"from 1.18" and "Until 1.18 is released" words in `README.md`'s Install section, and the "(from 1.18)"/"from 1.18" marks in `docs/wiki/Self-hosting.md`; `grep -rn "1\.18" README.md docs/wiki/` finds them. Keep `UPGRADING.md`'s 1.18 section. Drop this item (RFC-023 §4.10)

## Cutting the release

Pick the new version `X.Y.Z` based on what's in `[Unreleased]`.

### 1. Promote `[Unreleased]` to a dated section

Edit `CHANGELOG.md`:

```diff
 ## [Unreleased]
 
+## [X.Y.Z] - YYYY-MM-DD
+
+...the entries that were under [Unreleased]...
```

Leave `[Unreleased]` empty at the top. At the bottom, update the link references:

```diff
 [Unreleased]: https://github.com/svenger87/tiedenwerk/compare/vX.Y.Z...HEAD
+[X.Y.Z]: https://github.com/svenger87/tiedenwerk/releases/tag/vX.Y.Z
```

### 2. Bump `webapp/package.json`

```diff
-  "version": "x.y.z-old",
+  "version": "X.Y.Z",
```

Only the webapp's `package.json` (root has no version of its own).

### 3. Commit on local `main`

```bash
git add CHANGELOG.md webapp/package.json
git commit -m "release: cut vX.Y.Z — promote [Unreleased] entries to dated section"
```

### 4. Cherry-pick onto `tiedenwerk` remote

`tiedenwerk` is the remote for `github.com/svenger87/tiedenwerk` (a clone made before the rename
has it as `kinboard`: `git remote rename kinboard tiedenwerk && git remote set-url tiedenwerk https://github.com/svenger87/tiedenwerk.git`).
`tiedenwerk/main` is squashed-history; commits land via cherry-pick. From local main:

```bash
SHA=$(git rev-parse HEAD)
git fetch tiedenwerk main
git checkout -b release-vX.Y.Z tiedenwerk/main
git cherry-pick "$SHA"
```

### 5. Tag the release

On the cherry-picked branch:

```bash
git tag -a vX.Y.Z -m "<one-sentence release summary>"
```

Annotated tag, not lightweight. The message becomes the default body when GitHub auto-generates the release.

### 6. Push commit + tag

```bash
git push tiedenwerk release-vX.Y.Z:main
git push tiedenwerk vX.Y.Z
```

The tag push triggers `.github/workflows/docker.yml`, which builds amd64 + arm64 images on the Unraid runner and publishes to:

- `ghcr.io/svenger87/tiedenwerk:X.Y.Z`
- `ghcr.io/svenger87/tiedenwerk:X.Y`
- `ghcr.io/svenger87/tiedenwerk:X`
- `ghcr.io/svenger87/tiedenwerk:latest`

and every one of those tags again under the old name `ghcr.io/svenger87/kinboard`,
with the same digest. The old name is kept until 2.0: the 2.0 release removes
its entry from `docker.yml` (`LEGACY_IMAGE_NAME` and the `images:` lines naming it).

### 7. Clean up local

```bash
git checkout main
git branch -D release-vX.Y.Z
```

Local `main` keeps full history; `origin` (gitlab) gets the regular push later.

### 7b. Upgrade instructions in the release body

Write the upgrade command as:

```bash
git pull --ff-only
./start.sh up
```

**Not** a bare `docker compose pull && docker compose up -d`. Compose auto-loads only
`docker-compose.yml` and `docker-compose.override.yml`, so the bare form drops the image
overlay and silently rebuilds the webapp from whatever source is on disk. For anyone
running the published image that is a no-op upgrade with no error — reported in #106,
where a self-hoster stayed on 1.5.0 across several attempts while holding the correct
image on disk the whole time.

### 8. The GitHub Release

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

### 9. Verify the published image

```bash
docker pull ghcr.io/svenger87/tiedenwerk:X.Y.Z
docker manifest inspect ghcr.io/svenger87/tiedenwerk:X.Y.Z | grep architecture
# the old name must carry the same digest until 2.0
docker buildx imagetools inspect ghcr.io/svenger87/tiedenwerk:X.Y.Z --format '{{json .Manifest}}' | jq -r .digest
docker buildx imagetools inspect ghcr.io/svenger87/kinboard:X.Y.Z --format '{{json .Manifest}}' | jq -r .digest
```

Should show both `amd64` and `arm64`. If only one arch is present, the merge job failed; investigate before announcing.

## Post-release

- [ ] Test the published image on a fresh box (`docker compose pull && docker compose up -d`)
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

1. Branch from the `vX.Y.Z` tag (not from current main): `git checkout -b hotfix/X.Y.Z+1 vX.Y.Z`
2. Cherry-pick the fix commit(s) from main onto the hotfix branch
3. Bump `webapp/package.json` to `X.Y.Z+1`, update CHANGELOG (add a new dated section before `[X.Y.Z]`)
4. Cherry-pick onto `tiedenwerk/main`, tag `vX.Y.Z+1`, push tag
5. Merge the hotfix back into local `main` so the fix isn't lost (`git checkout main && git cherry-pick <fix-shas>`)

## Yanking a release (last resort)

If a release ships with a regression bad enough to warrant pulling:

1. **Don't delete the git tag.** That breaks anyone who already pulled.
2. Edit the GitHub Release: mark as "pre-release" + prepend a `⚠️ Yanked: <reason> — please use vX.Y.Z+1` banner to the release notes.
3. Optionally, delete the `:latest` and `:X` Docker tags (but keep `:X.Y.Z` so existing pinned deployments don't break): use `gh api -X DELETE /user/packages/container/<package>/versions/<id>`, **once per package**: `tiedenwerk`, and `kinboard` for as long as the old name is published (until 2.0). The old name carries the same tags; skipping it leaves `:latest` on the yanked release for every install still on the old name.
4. Cut the next patch as a hotfix (above) ASAP.
5. Note the yank in the CHANGELOG of the replacement version.

This has never been needed yet. Keep it that way by following the pre-release checklist.
