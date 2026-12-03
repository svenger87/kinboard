# Contributing to Tiedenwerk

Thanks for your interest. Tiedenwerk is a small project maintained on personal time, so the contribution process is deliberately lightweight — but a few conventions help keep things tidy.

## Quick links

- Bugs and feature requests: [GitHub Issues](https://github.com/svenger87/tiedenwerk/issues)
- Security issues: see [`SECURITY.md`](SECURITY.md) — please don't open public issues for vulnerabilities
- Code of conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)

## Dev environment

You'll need:

- **Node.js 20.9+** and **npm 11** — the lockfile is npm 11 shaped and `npm ci` fails on npm 10,
  which is what Node 20 bundles. `cd webapp && corepack enable npm` activates the pinned version
  from `packageManager` in `package.json` (the explicit `npm` argument is required; plain
  `corepack enable` only shims yarn and pnpm).
- **Docker** (for the bundled Postgres + PostgREST stack)
- A POSIX shell — the helper scripts assume `bash`. On Windows, use WSL2 or Git Bash

```bash
# Clone + bootstrap
git clone https://github.com/svenger87/tiedenwerk.git tiedenwerk
cd tiedenwerk
./setup.sh   # generates .env files and random secrets

# Bring up the stack (Postgres, PostgREST, and the published webapp on :3001)
cd webapp/docker
./start.sh up

# In a second terminal, run the Next.js dev server
cd webapp
npm install
npm run dev
```

Open `http://localhost:3000` and follow the in-app onboarding to create your first family.

The dev server talks to PostgREST directly on the server side, so it needs `POSTGREST_URL` in `webapp/.env.local` pointing at a PostgREST the host can reach. The stack does not publish `rest`'s port by default (inside the stack the webapp reaches it as `http://rest:3000`); the dev overlay does, on loopback: `docker compose -f docker-compose.yml -f ../../scripts/dev/docker-compose.dev.yml up -d db db-init rest` from `webapp/docker`, then `POSTGREST_URL=http://localhost:3010` (plus the `POSTGRES_*` and `FILES_DIR` lines from `webapp/.env.example`, for live updates and uploads). The browser needs no API address at all: it uses `/rest/v1` on the page's own origin, which the dev server forwards the same way the container does.

## Code style

The project enforces only ESLint — there is **no `next build` step in CI**. Run lint locally before sending a PR:

```bash
cd webapp
npm run lint
```

A handful of `<img>` warnings are pre-existing and acceptable. Treat anything else as a blocker.

The repo follows a few conventions worth knowing about:

- **Translations.** All user-facing strings live in `webapp/messages/{en,de,fr}.json`. New strings need entries in all locales. Use `useTranslations("namespace")` rather than hardcoding text.
- **Date formatting.** Use `date-fns` with `de | enUS` locales rather than hardcoded month/day names.
- **Server vs. client state.** Server state goes through TanStack Query (`webapp/src/hooks/`). UI state goes through Zustand (`webapp/src/stores/`).
- **Database changes.** Schema changes ship as new `webapp/docker/migrations/NNN_topic.sql` files — take the next free number. `migrate.sh` applies them in numeric order and records each one, with a checksum, in `tiedenwerk.schema_migrations`; the webapp container runs it on every start, and `./start.sh migrate` runs it by hand. A file whose content changes is applied again, so every migration must stay idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`, type checks). `init.sql` is reserved for fresh installs and runs once. A table that should update live on other screens needs the change-feed trigger in the migration that creates it (`CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.<table> FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();`; files before `100` used the old `kinboard_` names, which a new file must not) and its name in `ALL_TABLES` in `src/hooks/use-realtime.ts`; `e2e/realtime-change-feed.spec.ts` fails when one has the name but not the trigger. Nothing needs restarting. Don't add it to the `supabase_realtime` publication: nothing has read that since 1.15, and CI refuses `ALTER PUBLICATION … ADD`, `SET` or `CREATE PUBLICATION` in any migration after `095`. The older files keep theirs.
- **Migrations are additive.** When an update doesn't come up, the previous image is started again on the schema the new one already migrated, so nothing an older image reads or writes may disappear or change shape: no `DROP TABLE`/`DROP COLUMN`, no `RENAME`, no `ALTER COLUMN … TYPE`, no `SET NOT NULL` on an existing column or `NOT NULL` column without a `DEFAULT`, no `TRUNCATE`, no `DELETE` without `WHERE`. Add the new column and keep the old one until a later release stops reading it. `scripts/ci/check-additive-migrations.mjs` enforces this in CI. A change that truly cannot be additive carries a `-- not-additive: <reason>` line and an entry in `scripts/ci/migrations-not-additive.json`, which review then has to accept; the upgrade rig's rollback case (`scripts/rigs/test-upgrade.sh --rollback`) starts the previous release on the newest schema.
- **`webapp/docker` is what a git install uses; `webapp/image` is what the images are built from.** Every household with a git checkout works in `webapp/docker`, so only files an install runs, mounts or builds from belong there, each with its reason in `e2e/docker-dir-contents.spec.ts`. The webapp image's `Dockerfile`, the scripts it copies in, `aio/` and `postgres/` live in `webapp/image/`. A file an install has in `webapp/docker` can't simply move: a pull that deletes a file a household changed (`kong.yml`, a copied overlay) is refused, and the self-update with it.
- **Rigs are developer tests.** The tests that boot a whole throwaway stack (fresh install, upgrade and rollback, backup and restore, the Integration API) live in `scripts/rigs/`, away from `start.sh`, so nobody takes one for an updater. They refuse to start unless asked for, with `TIEDENWERK_RIG=1` or `--i-am-testing`, and they rewrite `webapp/docker/.env` for their own stack, so run them in a worktree of your own, never in an installed copy: `TIEDENWERK_RIG=1 scripts/rigs/test-upgrade.sh --rollback`. `.github/workflows/rigs.yml` runs them weekly and on demand. A run that fails or is interrupted tears its stack down; if one was killed outright, `docker compose -p kbupg down -v --remove-orphans` (or `kbinstall`, `kbbak`) removes what is left.
- **`webapp/docker` is for installs only.** Every git install starts and updates from that folder, so it holds only what an install runs, mounts, builds from or copies (`e2e/docker-dir-contents.spec.ts` lists each file and why). Developer and CI files go elsewhere: CI checks in `scripts/ci/`, the dev overlay in `scripts/dev/`, rigs in `scripts/rigs/`.
- **Settings pages share one frame.** A page under `webapp/src/app/settings/<name>/page.tsx` opens with the shell every other one uses:

  ```tsx
  <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
    <div className="relative z-10 max-w-2xl mx-auto">
      <PageHeader icon={Icon} title={t("title")} subtitle={t("subtitle")} className="mb-8" />
  ```

  The `pt-16` is not decoration: `settings/layout.tsx` renders a *floating* back button over the top-left corner of every sub-page, and a page without that padding puts its own heading underneath it. Widen `max-w-2xl` if the content needs it; keep the rest.

- **Never pass `backHref="/settings"` to `PageHeader` on a settings sub-page.** The layout already renders that control for you, so passing it again gives the page two back buttons pointing at the same place. (A `backHref` to a *different* parent, as `settings/caldav` does, is a separate case and fine.)

- **A new table the browser reads needs an explicit `GRANT`.** `ALTER DEFAULT PRIVILEGES` in this database grants new tables to `service_role`, `authenticator` and the supabase admin roles — and to nobody else. Without `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.<table> TO anon, authenticated;` in the same migration, the table is invisible to the app however correct its RLS policy is, and the symptom is a form that silently does nothing. This has now been hit twice; see the header of `migrations/048_schema_hardening.sql`.

- **Conventional Commits.** Commit messages follow the [Conventional Commits](https://www.conventionalcommits.org/) format: `feat(scope): …`, `fix(scope): …`, `docs(scope): …`, `ci(scope): …`, `refactor(scope): …`, `test(scope): …`, `chore(scope): …`. The scope (`weather`, `realtime`, `settings`, …) is optional but encouraged. This keeps the commit log scannable and unblocks future automation (`release-please` etc.).

## Changelog

Tiedenwerk follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/). **Every PR with user-visible behavior must update `CHANGELOG.md`** under `[Unreleased]` in the matching section (`Added` / `Changed` / `Fixed` / `Security` / `Removed`).

You do not need to worry about conflicting with other branches there. `CHANGELOG.md` is marked `merge=union` in `.gitattributes`, so git keeps both sides when two branches add entries to the same section instead of raising a conflict. Add your line and leave it alone — just skim the merged section when cutting a release, since union can order two same-section entries oddly.

The reader is a self-hoster deciding whether to update — write for them, not for the maintainer. Lead with the user-visible effect; reference the implementation only when the cause matters (e.g. a security fix).

Skip the changelog entry for: CI/lockfile-only changes, pure internal refactors with no behavioral effect, doc-only edits.

## Pull request workflow

1. Fork and create a branch off `main`.
2. Keep PRs focused — one concern per PR. Smaller diffs get reviewed faster.
3. Include a brief description of the change and the user-facing impact. Screenshots help for UI changes.
4. Make sure `npm run lint` passes.
5. New strings: add `en`, `de`, and `fr` translations.
6. Update `CHANGELOG.md` if the change is user-visible.
7. Commit message follows Conventional Commits (see above).
8. Every commit is signed off: `git commit -s` (see [Sign your commits](#sign-your-commits-dco)).

## Plugins

Niche integrations (Tesla, Zendure SolarFlow, etc.) are designed to live as opt-in plugins under `webapp/src/plugins/`. The plugin API is still being shaped — if you want to write one, open a discussion first so we can align on the contract.

## Translations

EN, DE, and FR ship in the box. Adding another locale is two steps:

1. Add one entry to the `LOCALES` array in `webapp/src/i18n/locales.ts`
   (`{ code, label, native, bcp47 }`) and a matching `case` to
   `getDateFnsLocale()` in `webapp/src/lib/date-fns-locale.ts`. That one entry
   drives locale negotiation, both language switchers, and date/number
   formatting — you don't touch anything else.
2. Add `webapp/messages/<code>.json` with your translations.

**Partial coverage is fine.** Any key you haven't translated falls back to
English automatically — so you can open a PR at 30% and fill in over time. The
easiest start is to copy `en.json` and translate top-down; untranslated keys can
stay in English (or be omitted). Only `en` and `de` are held to full parity in
CI; additional locales just report their coverage.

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
