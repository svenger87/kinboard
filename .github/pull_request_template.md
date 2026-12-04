<!-- Thanks for the contribution. Keep PRs focused — one concern per PR. -->

## Summary

<!-- One paragraph: what changes and why. -->

## Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor (no user-facing change)
- [ ] Documentation
- [ ] Translation
- [ ] Plugin / integration

## Test plan

<!-- Bullet list of what you actually exercised — manual steps, browsers, scenarios. -->

- [ ]
- [ ]

## Screenshots

<!-- For UI changes, include before/after screenshots or a short clip. -->

## Checklist

- [ ] `npm run lint` passes
- [ ] New strings added to every maintained language (`messages/en.json`, `de.json`, `fr.json`, `zh.json`); `npm run i18n:check` passes
- [ ] Schema changes ship as a new `webapp/docker/migrations/NNN_topic.sql` file: idempotent (`IF NOT EXISTS`), additive, with `npm run db:generate` re-run ([how](../CONTRIBUTING.md#adding-a-migration))
- [ ] No secrets, real API keys, or personal hostnames in the diff
- [ ] I agree to the [licensing of contributions](../CONTRIBUTING.md#licensing-of-contributions)
- [ ] Every commit is signed off (`git commit -s`), certifying the [Developer Certificate of Origin](../CONTRIBUTING.md#sign-your-commits-dco)
- [ ] **`CHANGELOG.md` updated** under `[Unreleased]` if the change is user-visible (Added / Changed / Fixed / Security / Removed). Nothing user-visible but `webapp/src/` changed? Say so here and a maintainer adds the `skip-changelog` label. See [CONTRIBUTING.md → Changelog](../CONTRIBUTING.md#changelog).
- [ ] Commit follows [Conventional Commits](https://www.conventionalcommits.org/): `feat(scope): …` / `fix(scope): …` / `docs(scope): …` / `ci(scope): …` / `refactor(scope): …` / `test(scope): …` / `chore(scope): …`
