# Contributing to Tiedenwerk

Thanks for your interest. Tiedenwerk is a small project maintained on personal time, so the contribution process is deliberately lightweight — but a few conventions help keep things tidy.

## Quick links

- Bugs and feature requests: [GitHub Issues](https://github.com/svenger87/tiedenwerk/issues)
- Security issues: see [`SECURITY.md`](SECURITY.md) — please don't open public issues for vulnerabilities
- Code of conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- How the pieces fit together: [Architecture](docs/wiki/Architecture.md)

## Dev environment

You'll need:

- **Node.js 22.11 or newer** (`engines` in `webapp/package.json`; `.nvmrc` at the
  repository root says `22`) and **npm 11**. The lockfile is npm 11 shaped and
  `npm ci` fails on npm 10, which is what Node 22 bundles.
  `cd webapp && corepack enable npm` activates the version pinned in
  `packageManager` (the explicit `npm` argument is required; plain
  `corepack enable` only shims yarn and pnpm).
- **Docker** with Compose v2, for Postgres and PostgREST.
- A POSIX shell — the helper scripts assume `bash`. On Windows, use WSL2, and
  clone inside the WSL filesystem rather than under `/mnt/c`: PostgreSQL
  cannot initialise its data folder on a Windows drive.

### Running the app from source

The app runs as `next dev` on your machine; Docker runs only the database
(`db`, its one-shot `db-init`) and PostgREST (`rest`). The development
overlay in `scripts/dev/` publishes PostgREST on `127.0.0.1:3010`, which the
dev server forwards its own `/rest/v1` to, so the browser needs no API address
of its own.

```bash
git clone https://github.com/svenger87/tiedenwerk.git tiedenwerk
cd tiedenwerk/webapp/docker

# 1. The stack's settings. Two secrets are all the database and PostgREST
#    need: fill in POSTGRES_PASSWORD= and JWT_SECRET= in .env, each with the
#    output of `openssl rand -hex 32` (hex: the password ends up in a URL).
cp .env.example .env

# 2. Postgres + PostgREST, with PostgREST published on loopback
docker compose -f docker-compose.yml -f ../../scripts/dev/docker-compose.dev.yml up -d db db-init rest

# 3. The schema. A new database has only init.sql; this applies
#    migrations/NNN_*.sql (one run is enough, a second applies nothing).
./start.sh migrate

# 4. The dev server's settings: copy the example, then set POSTGRES_PASSWORD
#    and JWT_SECRET to the same two values as in docker/.env.
cd ..
cp .env.example .env.local

# 5. Install and start
corepack enable npm
npm ci
npm run dev
```

Open `http://localhost:3000` and follow the in-app onboarding to create your
first family. To fill the database with a demo family instead (join code
`DEMO01`), run `./start.sh seed-demo` in `webapp/docker`.

What `webapp/.env.example` already has right for this setup:
`POSTGREST_URL=http://localhost:3010`, the `POSTGRES_*` lines (live updates
listen on Postgres directly; `POSTGRES_PORT` must match the one in
`docker/.env`, 5432 unless you changed it) and `FILES_DIR=./.files` for
uploads. The push keys (`VAPID_*`) are only needed to try push notifications;
`npx web-push generate-vapid-keys` makes a pair.

A few things worth knowing:

- **`setup.sh` is for installs, not for development.** It fills in
  `docker/.env` too, but it also writes a secret into the tracked
  `webapp/docker/diun/diun.yml`. If you ran it, don't commit that change.
- **The dev server runs as you, the database in Docker.** Its data lives in
  `webapp/docker/data/` (gitignored). `docker compose … down` keeps it; to
  start over with an empty database, stop the stack and remove `data/db`
  (the files belong to the container's user, so this may need `sudo`).
- **`./start.sh up` is not the development path.** It starts the whole
  install, including the published webapp image on port 3001, and doesn't
  publish PostgREST to the host.
- Opening the dev server from another device (a tablet on the LAN) needs
  that address in `NEXT_DEV_ORIGINS` (comma-separated hosts, read into
  `allowedDevOrigins` in `next.config.mjs`): Next blocks cross-origin requests
  to `/_next` in development, and the page then stays on its loading screen.

## Running the tests

All tests are Playwright specs in `webapp/e2e/`, and `webapp/e2e/README.md`
has the details. The short version, from `webapp/`:

```bash
# The fast suite: ~430 spec files that need no browser and no stack
# (source checks, pure functions): the files the "Specs" check runs.
npx playwright test --project=unit $(ls e2e/*.spec.ts | grep -vE '/(smoke|secrets|restore|health-endpoint|visual-audit)\.spec\.ts$')

# One spec file
npx playwright test e2e/festivals.spec.ts
```

The `unit` project runs every spec that never opens a page, once; `desktop`,
`mobile` and `webkit` run the ones that do, against a running app
(`PLAYWRIGHT_BASE_URL`, default `http://localhost:3000`). Browser specs need
the browsers once: `npx playwright install chromium webkit`.

Specs against a running stack need a family and a few settings:

| Variable | What |
|---|---|
| `FAMILY_CODE` | The join code of a family on that server (`DEMO01` after `./start.sh seed-demo`). Without it, most stack specs skip. |
| `PLAYWRIGHT_BASE_URL` | The app's address, if not `http://localhost:3000`. |
| `POSTGREST_URL` | PostgREST on loopback, `http://localhost:3010`, for specs that talk to it with the service-role key. |
| `JWT_SECRET` | The value from `webapp/docker/.env`; the service-role key and family tokens are derived from it. `TIEDENWERK_SERVICE_ROLE_KEY` sets the key directly instead. |
| `SUPABASE_URL` | The app's address again, for specs that act as a browser from Node (the name is historical). |
| `TIEDENWERK_DB_CONTAINER` | The database container for specs that run SQL with `docker exec`. Unset, the first of `tiedenwerk-db` and `kinboard-db` that answers is used. |

Specs that create families of their own over HTTP need the server started with
`TIEDENWERK_ALLOW_NEW_FAMILIES=true` (in `.env.local` for `next dev`), and long
runs may need `SESSION_RATE_LIMIT_PER_MINUTE` raised there too, or joins start
answering 429. `.github/workflows/e2e.yml` boots a stack and runs the stack
specs; its steps are the reference for which specs need what.

Running `npx playwright test` with no file list and no `FAMILY_CODE` currently
collects nothing: `e2e/visual-audit.spec.ts` (a screenshot tool, not a test)
stops the whole run at import. That is being fixed; until then, name the
files as above.

## Code style and CI

ESLint and the TypeScript compiler, from `webapp/`:

```bash
npm run lint
npx tsc --noEmit
```

Treat any lint error as a blocker. Every pull request also runs a production
build (`npm run build`), the fast spec suite, the translation check, the
migration checks below and a few more; `.github/workflows/ci.yml` lists them.

The repo follows a few conventions worth knowing about:

- **Translations.** All user-facing strings live in `webapp/messages/<code>.json`, one file per language in `webapp/src/i18n/locales.ts`. New strings need entries in every maintained language (see [Translations](#translations)). Use `useTranslations("namespace")` rather than hardcoding text; server code (pushes, assistant texts) uses the translators in `src/lib/notifications/messages.ts`.
- **Date and number formatting.** In a component, use `useDateFnsLocale()` with `date-fns` and `useIntlLocale()` with `Intl` (both in `src/hooks/use-intl-locale.ts`): they give the screen's language written the way the family's region writes it. For a day and month use `formatDay()` (`src/lib/format-day.ts`), not a date-fns pattern like `"d. MMM"`, which fixes one language's word order for all of them. On the server, `getFamilyFormat(familyId)`. Never hardcoded month/day names, a bare `toLocaleDateString()` (the browser's language) or a hard-coded `"de-DE"`/`"en-US"`. A tag like `en-GB` that only feeds `formatToParts` for time-zone arithmetic is fine; anything a person reads follows the language.
- **Server vs. client state.** Server state goes through TanStack Query (`webapp/src/hooks/`). UI state goes through Zustand (`webapp/src/stores/`).
- **`webapp/docker` is for installs only; `webapp/image` is what the images are built from.** Every git install starts and updates from `webapp/docker`, so it holds only what an install runs, mounts, builds from or copies, each file with its reason in `e2e/docker-dir-contents.spec.ts`. The webapp image's `Dockerfile`, the scripts it copies in, `aio/` and `postgres/` live in `webapp/image/`; CI checks in `scripts/ci/`, the dev overlay in `scripts/dev/`, rigs in `scripts/rigs/`. A file an install has in `webapp/docker` can't simply move: a pull that deletes a file a household changed (`kong.yml`, a copied overlay) is refused, and the self-update with it.
- **Rigs are developer tests.** The tests that boot a whole throwaway stack (fresh install, upgrade and rollback, backup and restore, the Integration API) live in `scripts/rigs/`, away from `start.sh`, so nobody takes one for an updater. They refuse to start unless asked for, with `TIEDENWERK_RIG=1` or `--i-am-testing`, and they rewrite `webapp/docker/.env` for their own stack, so run them in a worktree of your own, never in an installed copy: `TIEDENWERK_RIG=1 scripts/rigs/test-upgrade.sh --rollback`. `.github/workflows/rigs.yml` runs them weekly and on demand. A run that fails or is interrupted tears its stack down; if one was killed outright, `docker compose -p kbupg down -v --remove-orphans` (or `kbinstall`, `kbbak`) removes what is left.
- **Settings pages share one frame.** A page under `webapp/src/app/settings/<name>/page.tsx` opens with the shell every other one uses:

  ```tsx
  <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
    <div className="relative z-10 max-w-2xl mx-auto">
      <PageHeader icon={Icon} title={t("title")} subtitle={t("subtitle")} className="mb-8" />
  ```

  The `pt-16` is not decoration: `settings/layout.tsx` renders a *floating* back button over the top-left corner of every sub-page, and a page without that padding puts its own heading underneath it. Widen `max-w-2xl` if the content needs it; keep the rest.

- **Never pass `backHref="/settings"` to `PageHeader` on a settings sub-page.** The layout already renders that control for you, so passing it again gives the page two back buttons pointing at the same place. (A `backHref` to a *different* parent, as `settings/caldav` does, is a separate case and fine.)

- **Conventional Commits.** Commit messages follow the [Conventional Commits](https://www.conventionalcommits.org/) format: `feat(scope): …`, `fix(scope): …`, `docs(scope): …`, `ci(scope): …`, `refactor(scope): …`, `test(scope): …`, `chore(scope): …`. The scope (`weather`, `realtime`, `settings`, …) is optional but encouraged. The changelog is written by hand, but the subjects are what the release history is read by.

## Adding a migration

Schema changes ship as a new file in `webapp/docker/migrations/`, named
`NNN_topic.sql` with the next free number (three digits). `migrate.sh` applies
the files in numeric order and records each one, with a checksum, in
`tiedenwerk.schema_migrations`. The webapp container runs it on every start;
in development, `./start.sh migrate` in `webapp/docker` runs it by hand. A
file whose content changes is applied again, and every file after it too, so
every migration must stay idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`,
guarded `DO` blocks). `init.sql` is reserved for fresh installs and runs once.

- **Migrations are additive.** When an update doesn't come up, the previous image is started again on the schema the new one already migrated, so nothing an older image reads or writes may disappear or change shape: no `DROP TABLE`/`DROP COLUMN`, no `RENAME`, no `ALTER COLUMN … TYPE`, no `SET NOT NULL` on an existing column or `NOT NULL` column without a `DEFAULT`, no `TRUNCATE`, no `DELETE` without `WHERE`. Add the new column and keep the old one until a later release stops reading it. A change that truly cannot be additive carries a `-- not-additive: <reason>` line and an entry in `scripts/ci/migrations-not-additive.json`, which review then has to accept; the upgrade rig's rollback case (`scripts/rigs/test-upgrade.sh --rollback`) starts the previous release on the newest schema.
- **A new table the browser reads needs an explicit `GRANT`.** `ALTER DEFAULT PRIVILEGES` in this database grants new tables to `service_role`, `authenticator` and the supabase admin roles — and to nobody else. Without `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.<table> TO anon, authenticated;` in the same migration, the table is invisible to the app however correct its RLS policy is, and the symptom is a form that silently does nothing. See the header of `migrations/048_schema_hardening.sql`.
- **Live updates come from a trigger.** A table that should update live on other screens needs the change-feed trigger in the migration that creates it (`CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.<table> FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();`; files before `100` used the old `kinboard_` names, which a new file must not) and its name in `ALL_TABLES` in `src/hooks/use-realtime.ts`; `e2e/realtime-change-feed.spec.ts` fails when one has the name but not the trigger. Nothing needs restarting. Don't add it to the `supabase_realtime` publication: nothing has read that since 1.15, and CI refuses `ALTER PUBLICATION … ADD`, `SET` or `CREATE PUBLICATION` in any migration after `095`.
- **Regenerate the database types.** `src/types/database.generated.ts` is generated from the migrations, never edited by hand: run `npm run db:generate` in `webapp/` (it starts a throwaway PostgreSQL in Docker, applies everything and writes the file) and commit the result.

What CI checks on a migration:

- `scripts/ci/check-migration-order.mjs` — no file alters a table that only a later file creates;
- `scripts/ci/check-additive-migrations.mjs` — the additive rule above, and nothing added to a publication;
- `npm run db:check` (the "Database types" check) — the committed types match the migrated schema;
- the E2E job boots a stack, applies every migration and runs them a second time, which must apply nothing.

## Changelog

Tiedenwerk follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/). **Every PR with user-visible behavior must update `CHANGELOG.md`** under `[Unreleased]` in the matching section (`Added` / `Changed` / `Fixed` / `Security` / `Removed`).

You do not need to worry about conflicting with other branches there. `CHANGELOG.md` is marked `merge=union` in `.gitattributes`, so git keeps both sides when two branches add entries to the same section instead of raising a conflict. Add your line and leave it alone — just skim the merged section when cutting a release, since union can order two same-section entries oddly.

The reader is a self-hoster deciding whether to update — write for them, not for the maintainer. Lead with the user-visible effect; reference the implementation only when the cause matters (e.g. a security fix).

Skip the changelog entry for: CI/lockfile-only changes, pure internal refactors with no behavioral effect, doc-only edits.

**How the check works.** The "Changelog entry" check fails a pull request
that changes anything under `webapp/src/` without touching `CHANGELOG.md`.
A change there with nothing user-visible skips it with the `skip-changelog`
label. Only maintainers can set labels, so from a fork, say in the pull
request that it needs no entry and a maintainer adds the label. A second
check, "Changelog format", keeps the section headings in shape
(`scripts/check-changelog-sections.mjs`).

## Pull request workflow

1. Fork and create a branch off `main`.
2. Keep PRs focused — one concern per PR. Smaller diffs get reviewed faster.
3. Include a brief description of the change and the user-facing impact. Screenshots help for UI changes.
4. Make sure `npm run lint` passes, and run the specs that touch what you changed.
5. New strings: add them to every maintained language (`en`, `de`, `fr`, `zh` today); `npm run i18n:check` in `webapp/` runs the same check as CI.
6. Update `CHANGELOG.md` if the change is user-visible (see [Changelog](#changelog) for the label).
7. Commit message follows Conventional Commits (see above).
8. Every commit is signed off: `git commit -s` (see [Sign your commits](#sign-your-commits-dco)).

Pull requests are squash-merged, so the pull request's title becomes the
commit on `main`: write it as a Conventional Commit too.

## Plugins

Niche integrations (Tesla, Zendure SolarFlow, etc.) are designed to live as opt-in plugins under `webapp/src/plugins/`. The plugin API is still being shaped — if you want to write one, open a discussion first so we can align on the contract.

## Translations

Tiedenwerk ships English, German, French and Simplified Chinese. The
translations live in git, in `webapp/messages/<code>.json` (nested next-intl
JSON with [ICU messages](https://formatjs.github.io/docs/core-concepts/icu-syntax/)),
and come in by pull request like any other change.

### Two kinds of language

| | Maintained | Community |
|---|---|---|
| Coverage | 100%, enforced in CI | any: a missing key reads in English |
| Review | a named reviewer per language | best effort |
| New keys | translated in the same PR as the English key | filled in by volunteers |
| How many | at most four (today: en, de, fr, zh) | no limit |

A language's tier is its `status` in `webapp/src/i18n/locales.ts`. Every
language starts as `community`.

### Improving an existing language

Edit `webapp/messages/<code>.json` and open a PR. Keep the key, translate the
text, and leave anything in `{curly braces}` and `<tags>` exactly as the
English has it: `{count}` is filled in by the app, `{count, plural, one {…}
other {…}}` picks a form by number (only the text inside the inner braces is
yours), and `<link>…</link>` wraps a link. Write the plural forms your language
needs: German and French need `one` and `other`, Chinese only `other`, Polish
`one`, `few` and `many`. "Tiedenwerk" is a name and stays untranslated.

### Adding a language

1. Add an entry to `LOCALES` in `webapp/src/i18n/locales.ts`:
   `{ code: "nl", label: "NL", native: "Nederlands", bcp47: "nl-NL", status: "community", dir: "ltr" }`.
2. Start the catalog from the English text:
   `cd webapp && npm run i18n:missing -- nl --json > messages/nl.json`, then
   translate the values. You can leave keys out: they read in English.
3. Fill in the tables `tsc` now asks for, each typed by language:
   `src/i18n/locale-data.ts` (weather and image-search words),
   `src/lib/date-fns-locale.ts`, `RDP_LOCALES` in
   `src/components/ui/calendar.tsx`, and `STRINGS` in
   `src/app/global-error.tsx` (the crash screen, which has no translations
   loaded). `e2e/locale-registry.spec.ts` names any you miss.
4. Add the language to the desktop app's own words in `desktop/ui/i18n.js`.

Everything else (the language pickers, the server's pushes and assistant
texts, dates and numbers) follows from the registry entry.

### Tools

Run these in `webapp/`:

- `npm run i18n:missing` shows how many keys each language lacks;
  `npm run i18n:missing -- fr` lists them with the English text, and
  `-- fr --json` prints them as JSON to translate and merge.
- `npm run i18n:check` is the check CI runs: valid JSON, no keys that English
  doesn't have, no empty values, every message valid ICU, the same
  `{placeholders}` and `<tags>` as English, every plural with `other` and the
  forms the language needs, maintained languages complete, and the desktop
  app's strings in step. Community languages report their coverage instead of
  failing on a missing key.

### Becoming a language's reviewer

A language becomes **maintained** when someone who reads it natively agrees to
review its new strings, roughly an hour or two a month. Say so in the issue or
PR ("I'll review Dutch"), and the language's `status` changes in the same PR
that lists you. Use the *Translate Tiedenwerk into …* issue template to start a
new language.

Translations are contributions like code: the [licensing grant
below](#licensing-of-contributions) covers them.

## Sign your commits (DCO)

Every commit in a pull request needs a `Signed-off-by` line with your name and
the email the commit is authored with:

```text
feat(weather): show the wind direction

Signed-off-by: Random J Developer <random@developer.example.org>
```

`git commit -s` (`--signoff`) adds it for you. With it you certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/): that
you wrote the change, or otherwise have the right to submit it under the
project's license, and that the contribution and your sign-off are public and
kept with the project's history. It is a statement about where the code comes
from, not a signature: no GPG or SSH key is involved.

The `DCO sign-off` check on your pull request tells you when a commit is
missing the line, or carries one whose email isn't the commit author's. To
sign off every commit on your branch at once:

```bash
git rebase --signoff origin/main
git push --force-with-lease
```

For only the last commit: `git commit --amend --signoff --no-edit`. Merge
commits don't need one, and neither do fix-ups the maintainer pushes onto your
branch. When a pull request is squash-merged, the sign-offs go into the squash
commit's message, so they stay in `main`'s history.

The sign-off is in addition to the license grant below, not instead of it.

## Licensing of contributions

Tiedenwerk is licensed under the
[GNU Affero General Public License, version 3 only](LICENSE) (AGPL-3.0-only).
By submitting a contribution you confirm that it is your own work, and you
license it to the project under those same terms. You also grant Sven Rosema a
perpetual, worldwide, royalty-free, irrevocable license to use, modify,
sublicense and relicense your contribution, including under commercial
license terms — that is what lets the project offer commercial licenses at all.
You keep the copyright in your contribution.

If you can't agree to that, say so in the PR before it is merged.

## Reviewer expectations

Reviews are best-effort. If your PR has been sitting for more than two weeks, ping the issue or PR — it's almost certainly just life, not disinterest.
