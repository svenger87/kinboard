# Install names: `tiedenwerk` for new installs, `kinboard` kept by existing ones

New installs are created in a folder called `tiedenwerk`, and their containers
are called `tiedenwerk-db`, `tiedenwerk-webapp` and so on. An install made
before the rename keeps its `kinboard-*` names, its compose project, its
network and its data folders, with nothing to do, at least until 2.0.

## What carries a name, and what renaming it would break

| Name | Where it comes from | What depends on it |
|---|---|---|
| Container names (`<prefix>-db`, `-webapp`, …) | `PROJECT_NAME` in `webapp/docker/.env`; the compose files fall back to `kinboard` | `start.sh migrate`/`seed-demo`/the migration log watch, the scheduler's filter (`--docker-filter name=<prefix>-webapp`), the Traefik router names, `kinboard-entry.sh retire`, tunnels and proxies that point at `<prefix>-webapp:3000`, people's own scripts and muscle memory |
| Compose project | `COMPOSE_PROJECT_NAME` in `.env`; without it, the folder compose runs in, which is always `webapp/docker`, so `docker` | **Identity.** Compose owns containers by this label; a different project name sees the running containers as strangers and fails on their names, ports and subnet |
| Network | `<compose project>_kinboard` (the key `kinboard` in every compose file) | **Identity.** The subnet (`NETWORK_SUBNET`) can only exist once, so a renamed network fails to create next to the old one; your own overrides (`cloudflared`, extra services) join it by the key `kinboard` |
| Data | bind mounts under `DATA_DIR` (default `./data`, inside the install folder) | **Identity: the data.** No named volumes are used, so no name above touches the data; only `DATA_DIR` and the folder do |
| Install folder | `install.sh` (`TIEDENWERK_DIR`, default `./tiedenwerk`) | `TIEDENWERK_PROJECT_DIR` (the Diun webhook mounts it at the same path) and the relative `./data` |

## The mechanism

**One setting that already exists, written differently for new installs.**

- `PROJECT_NAME` is already the container prefix, and every script
  that addresses a container by name already reads it. It carries no product
  name, so it is not renamed. `.env.example` now says `PROJECT_NAME=tiedenwerk`
  and `COMPOSE_PROJECT_NAME=tiedenwerk`.
- `setup.sh` copies `.env.example` only when there is no `.env`, and on a
  re-run adds secrets, and never changes these two keys. So a new install gets
  `tiedenwerk`, and an existing `.env` keeps what it says. One addition: an
  `.env` with no `PROJECT_NAME` (or an empty one) is given
  `PROJECT_NAME=kinboard` at its end, the name the fallback below already
  gives it. The self-update runs `setup.sh` after every pull, so every install
  on the auto-update, and every one whose owner runs `setup.sh` again, stops
  depending on the fallback, and 2.0 can drop it. `start.sh` does not do this:
  it never writes `.env` (#539). `setup.sh --force`
  starts again from `.env.example`, but carries both names over from the
  `.env` it replaces (a key that was absent stays absent), so even that does
  not rename an install.
- The compose files keep `${PROJECT_NAME:-kinboard}` until 2.0: an `.env`
  without the key keeps today's names. This fallback is the one place a
  household that updates by hand (`git pull && docker compose up -d`, never
  through `setup.sh` or `start.sh`) depends on; a fallback of `tiedenwerk`
  would recreate its containers under new names, and every proxy, tunnel and
  script pointing at `kinboard-webapp:3000` would lose it.
  `COMPOSE_PROJECT_NAME` absent keeps today's project (`docker`), and with it
  the network.
- `install.sh` puts a new install in `./tiedenwerk`. It still refuses a target
  that exists. If no folder was named and `./kinboard` exists, it stops too:
  that is the old default folder, and running the installer again there is far
  more often an attempt to update than a wish for a second install that would
  compete for the same ports and subnet. `TIEDENWERK_DIR` overrides it.

Three places addressed a container by a fixed `kinboard-` name and would have
broken a new install:

- the self-update restarted `kinboard-diun` by name; it now restarts the
  compose service `diun`;
- Diun's `diun.yml` sends to `http://kinboard-webhook:9000/hooks/kinboard-update`.
  The file is not changed (`setup.sh` writes the webhook secret into it, so
  every install has a modified copy and a change upstream would stop `git
  pull --ff-only`); instead `setup.sh`, when it writes the secret, also points
  the endpoint at the service name `webhook`, which resolves under either
  name, and at the hook's new id `tiedenwerk-update`. The webhook serves the
  hook under both ids until 2.0 (`diun/hooks.yaml`), so an install whose copy
  already has its secret keeps calling `kinboard-update` and keeps working;
- the demo overlay's scheduler reads `ofelia.demo.ini`, which names
  `kinboard-webapp`/`kinboard-db`; the overlay now rewrites the prefix to
  `PROJECT_NAME` when the scheduler starts.

## The one-file install (`compose.yml`)

This table and the mechanism above are the git install's. `compose.yml` has
no `.env` to carry a name, so it writes its names out: containers
`tiedenwerk-*`, network key `tiedenwerk`, volumes `tiedenwerk-db`,
`tiedenwerk-storage` and `tiedenwerk-config` (fixed `name:`), the same for
every install. A one-file household updates by replacing the file, so an
install made before the rename gets the new names on its next Up, and its
data is moved once from the `kinboard-*` volumes, which the file still
declares until 2.0 (`webapp/image/tiedenwerk-volume-move.sh`; UPGRADING.md,
"The one-file install: new names"):

| Data | Moved by | When nothing writes it |
|---|---|---|
| `kinboard-config` → `tiedenwerk-config` | `init` | the old init has exited; the old updater only appends its log, which isn't moved again |
| `kinboard-db` → `tiedenwerk-db` | the new `db` container, before PostgreSQL | Compose stops the old database before it starts the new one; a cluster a running PostgreSQL still reads is refused |
| `kinboard-storage` → `tiedenwerk-storage` | the new webapp, before its server | the old webapp is stopped first |

A folder set as `KINBOARD_*_DIR` is the same folder under the old and the
new mount: nothing moves, and Compose, which creates only the volumes a
service mounts, creates no Docker volume. The old mounts read the old
variable alone, so `TIEDENWERK_*_DIR` alone moves the old volume's data into
its folder (and the three old volumes exist, empty after the move); a new
install with Docker volumes has them too, empty. Compose
leaves the old network (`<project>_kinboard`) behind, unused.

The listings follow (`dist/tiedenwerk.yaml`): slug `tiedenwerk`; Portainer's
stack keeps the old volumes with the move, the folder-based ones start new.

## Renamed, with the old name working until 2.0

| Was | Is | What keeps the old one working |
|---|---|---|
| `kinboard-self-update.sh`, `kinboard-entry.sh`, `kinboard-updater.sh` (and the image's `/usr/local/bin/kinboard-self-update.sh`, `/usr/local/bin/kinboard-updater`) | `tiedenwerk-self-update.sh`, `tiedenwerk-entry.sh`, `tiedenwerk-updater.sh` (`/usr/local/bin/tiedenwerk-self-update.sh`, `/usr/local/bin/tiedenwerk-updater`) | The old files stay as wrappers that `exec` the new one beside them with every argument. A self-update running when `git pull` brings the rename finishes as the copy it started with and calls the old names; so does a webhook created before it (its tick loop's path is fixed in its entrypoint), every updater container started as `kinboard-updater`, and people's cron lines and notes. |
| Diun hook `kinboard-update` | `tiedenwerk-update` | `diun/hooks.yaml` serves both ids; `setup.sh` writes the new one only into a `diun.yml` it is filling in for the first time. |
| `/var/lib/kinboard-update` on the host, `kinboard-update.log` | `/var/lib/tiedenwerk-update`, `tiedenwerk-update.log` | A webhook created before the rename keeps its old mount and `LOG_FILE` until it is recreated; the script writes wherever `LOG_FILE` says and shows the matching host path. Nothing reads the log back (Settings reads the status record in the database), so the old history simply stays in the old folder. |
| `kinboard-webapp:local`, `kinboard-webhook:local` | `tiedenwerk-webapp:local`, `tiedenwerk-webhook:local` | `start.sh` recognises a source build under either tag, and still runs an existing `kinboard-webhook:local` when the published webhook can't be fetched. Both overlays build at every `up`, so the new tag appears by itself. |
| `.git/kinboard-update.lock`, `-state`, `-hashes`, `.tick`, `kinboard-local-copies/`; `/tmp/kinboard-update-tick.lock` | the same with `tiedenwerk-` | Every run takes the old lock first and the new one second, so a run of the script from before the rename still keeps a new one out; a tick writes both markers. The state and an unfinished hashes file are taken over once. |
| labels `app.kinboard.move` (move-to-aio), `app.kinboard.updater-tick`, `-secrets-read`, `-webhook-refresh`, `-unraid-status` | `app.tiedenwerk.*` | move-to-aio recognises what it created under either label. The others are on short-lived containers nothing looks up by label. |

## Inside the images

The images name their own things `tiedenwerk` too; each old name keeps working
until 2.0, so a container or a `compose.yml` from before the rename runs the
newest image unchanged, and the previous image still runs what the new one
wrote (a rollback):

| Old | New | The old one, until 2.0 |
|---|---|---|
| `KINBOARD_<X>` settings | `TIEDENWERK_<X>` | read when the new one is unset (`env-names.sh`, `image/image-env.mjs`, `lib/env.ts`); the all-in-one image sets both |
| mounts `/kinboard`, `/kinboard-db` | `/tiedenwerk`, `/tiedenwerk-db` | used when only the old one is mounted; `compose.yml` mounts the config at `/kinboard` too, for the updater |
| `kinboard-init`, `kinboard-db-init`, `kinboard` (export/import); `/app/kinboard-*.{mjs,sh}`; `kinboard-postgres-guard.sh`; `/usr/local/lib/kinboard-aio`, `/etc/kinboard-aio` | `tiedenwerk-…` | links to the new files |
| labels `app.kinboard.aio`, `app.kinboard.compose-revision` | `app.tiedenwerk.…` | both set: an older updater finds the container by the old one |
| data markers `KINBOARD_AIO`, `KINBOARD_POSTGRES` | `TIEDENWERK_…` | both written; either one is accepted |
| `kinboard-backup-…tar.gz`, `kinboard-export` (archive and JSON) | `tiedenwerk-…` | listed, rotated, imported |
| the all-in-one image's account `kinboard` (PUID) | `tiedenwerk` | only a name for the uid; files keep their owner |

`/tiedenwerk-legacy` (where the one-file install mounts its old volumes for
the move) was never released as `/kinboard-legacy`, so it has no old name.

## Left as `kinboard` on purpose

- the git install's network key `kinboard` (identity, see above; the Traefik
  overlay no longer names it, so it fits `compose.yml`'s `tiedenwerk` too).
  A renamed key creates a second network: with `NETWORK_SUBNET` it fails
  outright ("Pool overlaps with other one on this address space"), without
  it every container moves to the new network, and every override file that
  joins `networks: [kinboard]` (cloudflared, extra services) stops parsing. A
  renamed key pinned with `name: <project>_kinboard` keeps the old token in
  the file anyway and still recreates every container. A new install's
  network is `tiedenwerk_kinboard`;
- the compose files' fallback `${PROJECT_NAME:-kinboard}`, until 2.0 (see
  above);
- the demo's `ofelia.demo.ini` container names `kinboard-…`: the demo host's
  `docker-compose.demo.yml` is its own copy of the example, and both older
  copies (which mount the file as it is) and current ones (which rewrite the
  `kinboard-` prefix to `PROJECT_NAME`) need that prefix in it;
- `diun/diun.yml`, the shipped file (see above);
- the database's transaction settings `kinboard.hard_delete`,
  `kinboard.series_write`, `kinboard.todo_system`, `kinboard.actor_id` and
  `kinboard.event_source`: only functions that applied migrations define set
  and read them. (The schema itself is `tiedenwerk` since
  `migrations/100_tiedenwerk_schema.sql`; `kinboard.schema_migrations`,
  `kinboard.server_identity` and `kinboard.push_key_check()` stay as views and
  a wrapper until 2.0, for a rollback.)
- `UPGRADING.md` and the CHANGELOG, which are about installs that keep
  `kinboard-*`.
