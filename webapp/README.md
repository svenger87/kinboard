# Tiedenwerk webapp

The Next.js app behind Tiedenwerk: every page, the `/api/*` routes, the
browser's database API at `/rest/v1` (forwarded to PostgREST), uploaded files
and live updates, all on one address. It runs as the published
`ghcr.io/svenger87/tiedenwerk` image, inside the all-in-one image, or as
`next dev` while you work on it.

- **Stack:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS with
  shadcn/ui, TanStack Query for server state, Zustand for UI state, next-intl
  for translations (`messages/`).
- **Data:** PostgreSQL behind PostgREST, with row-level security. Live
  updates come from a database trigger that the app listens for and streams
  to the screens; there is no separate realtime service.
- **Tooling:** npm 11 (pinned in `packageManager`), Node.js 22.11 or newer,
  Playwright for every test (`e2e/`).

## Where to go next

- Running it from source, the tests, migrations and translations:
  [`CONTRIBUTING.md`](../CONTRIBUTING.md).
- How the pieces fit together: [Architecture](../docs/wiki/Architecture.md).
- The tests in detail: [`e2e/README.md`](e2e/README.md).
- Installing Tiedenwerk for a household: the
  [wiki](https://github.com/svenger87/tiedenwerk/wiki), starting at
  [Quick start](../docs/wiki/Quick-start.md).

## Layout

```
webapp/
├── docker/      What a git install runs: start.sh, compose files, init.sql, migrations/
├── image/       What the published images are built from (Dockerfile, aio/, postgres/)
├── e2e/         Playwright specs: unit, desktop, mobile and webkit projects
├── messages/    Translations, one JSON file per language
├── scripts/     Developer tools (i18n checks, database types, screen matrix)
├── public/      Static assets
└── src/
    ├── app/         Pages and API routes (App Router)
    ├── components/  UI, including components/ui (shadcn/ui)
    ├── hooks/       React hooks, TanStack Query
    ├── i18n/        The language registry (locales.ts)
    ├── lib/         Server and shared code
    ├── plugins/     Opt-in integrations
    ├── stores/      Zustand stores
    └── types/       TypeScript types, including the generated database types
```

## License

Tiedenwerk (formerly Kinboard) is licensed under the GNU AGPL 3.0 only (`AGPL-3.0-only`) — see [`LICENSE`](../LICENSE) and [`NOTICE`](../NOTICE). Earlier releases keep their original licences (MIT up to v1.12.1-rc.3, PolyForm Noncommercial 1.0.0 after that); a commercial license is available on request. The name Tiedenwerk and its logos are not covered by any of these licences; see [`TRADEMARK.md`](../TRADEMARK.md).
