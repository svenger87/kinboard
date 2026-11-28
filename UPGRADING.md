# Upgrading Kinboard

Most upgrades need nothing from you: pull the new image, restart, and the
entrypoint applies any new database migrations on boot.

The releases below are the exceptions.

---

## 1.18 — a one-file install, and nothing changes for yours

**Nothing to do**, unless you once copied `docker-compose.diun.yml.example`, or pin `KINBOARD_TAG` to an older version with the Diun auto-update (both below). An install made with `git clone`, `setup.sh` or the
one-line installer updates exactly as before: `git pull` and `./start.sh up`,
or the Diun auto-update. Its `webapp/docker/docker-compose.yml`, `.env`,
overlays and data folder are not touched, no new folder appears in `DATA_DIR`,
and its scheduled jobs stay with the `kinboard-cron` container.

### What is new

1.18 adds a second way to run Kinboard: **`compose.yml`**, one file with the
whole stack, attached to every release as
`releases/latest/download/compose.yml`. It is for households that run their
containers from a Compose UI (OpenMediaVault, Portainer, Unraid's Compose
Manager, Dockge) or want no git checkout:

- every secret creates itself at the first start (the `kinboard-init` step),
  in a config volume, so there is no `.env` and no `setup.sh`;
- the data lives in three Docker volumes, `kinboard-db`, `kinboard-storage`
  and `kinboard-config`, or in folders you name;
- the webapp runs the scheduled jobs itself, so no container gets the Docker
  socket;
- updating is Pull, then Up.

`install.sh --one-file` sets it up from a terminal. From 1.18 on, a new
install with the one-line installer gets this file. The wiki's
[Compose UIs](https://github.com/svenger87/kinboard/wiki/Compose-UIs) page
has the steps for each tool.

### If you copied `docker-compose.diun.yml.example`

Earlier wiki pages said to copy `docker-compose.diun.yml.example` over
`docker-compose.diun.yml`. 1.18 deletes the example and changes the tracked
file, and git refuses to update a tracked file you changed, even to the same
content. The 1.17 auto-update then logs `git still behind` and goes on with
the new image on your old compose files. Once, in your Kinboard folder:

```bash
git checkout -- webapp/docker/docker-compose.diun.yml
docker exec kinboard-webhook sh -c 'sh "$PROJECT_DIR/webapp/docker/kinboard-self-update.sh"'
```

The second line runs the update now instead of at the next release. From 1.18
on the auto-update puts such a copy back by itself.

### If your Kinboard folder belongs to your own user, not root

**Only with the Diun auto-update, and only if you cloned Kinboard as a normal
user** (`git clone` without `sudo`, the usual way). The auto-update runs as
root inside the `webhook` container, and git refuses to work in a folder that
belongs to another user. Up to 1.17 the auto-update therefore stopped at its
first step, every time, without saying so anywhere but its log: your install
may not have updated itself at all. To check:

```bash
grep -c "dubious ownership" /var/lib/kinboard-update/kinboard-update.log
```

Anything above 0 means you're affected. 1.18's auto-update handles such a
folder by itself, but the 1.17 one that runs now can't get there on its own,
so once, in your Kinboard folder, as your own user:

```bash
git pull --ff-only origin main
docker exec kinboard-webhook sh -c 'sh "$PROJECT_DIR/webapp/docker/kinboard-self-update.sh"'
```

The first line brings the new update script; the second runs the update now
instead of at the next release (or run `cd webapp/docker && ./start.sh up`).
From then on the auto-update keeps the files it changes, and a `.env` an
earlier update gave to root, owned by you. If it ever can't fetch or pull
again, Settings says so at the top, with the command that fixes it.

### The auto-update's webhook is downloaded, not built

With the Diun auto-update (`docker-compose.diun.yml`), the `webhook`
container used to be built on your machine at the first `up`
(`kinboard-webhook:local`). From 1.18 it is a published image,
`ghcr.io/svenger87/kinboard-webhook`, that follows your `KINBOARD_TAG` like
the webapp. **Nothing to do:** the first automatic update to 1.18 downloads
it and, once that update has finished, switches the webhook over by itself
(so does your next `./start.sh up`). Afterwards `docker rmi
kinboard-webhook:local` frees the old local image.

Two special cases:

- `KINBOARD_TAG` pinned to a version **before 1.18** (`KINBOARD_TAG=1.17.0`):
  that version has no webhook image. `./start.sh up` then runs another one
  (the published `latest`, the `kinboard-webhook:local` built here before, or
  a published build of main) and says which; the auto-update keeps the
  webhook it has. `KINBOARD_WEBHOOK_TAG=latest` in `.env` names one for good.
- You **want** to build the webhook yourself: add
  `-f docker-compose.webhook-build.yml` after `docker-compose.diun.yml` in
  `COMPOSE_FILES`.

### Moving an existing install to it

Optional, by hand, and only when you want it. Nothing moves on its own. You
copy your secrets from `.env` into the new file's `KINBOARD_` variables,
point it at your existing `db` and `storage` folders, stop the old stack and
start the new one; the database, the devices' sign-ins and push keep working.
The steps:
[Compose UIs → Moving a git install to this file](https://github.com/svenger87/kinboard/wiki/Compose-UIs#moving-a-git-install-to-this-file).

Stay where you are if you use the Diun auto-update: it needs the git folder,
and the automatic update doesn't run `compose.yml` yet.

### Optional: move to the all-in-one image

1.18 also brings a third shape for release candidates: the **all-in-one
image**, `ghcr.io/svenger87/kinboard-aio`. It is for households that want
one container instead of six or seven, updates by its own updater or by the
NAS (Unraid's Docker page, Portainer), and scheduled backups switched on in
Settings. Anyone happy with their git install or `compose.yml` stays where
they are: both stay supported, and nothing moves on its own.

The move is an export from your install and an import into a new all-in-one
container, about a minute of downtime, with the screens staying signed in
when they keep their address. **Both sides must run the same version, at
least 1.18.0-rc.2**: earlier imports refused an install that had grown
through years of updates. The guide, with a dry run on your real data before
any downtime and a way back at every step:
[All-in-one → Moving between the compose file and the all-in-one image](https://github.com/svenger87/kinboard/wiki/All-in-one#moving-between-the-compose-file-and-the-all-in-one-image).

---

## 1.15 — the presence sensor needs a token

**Only if a presence sensor (LD2410) posts to Kinboard.** `/api/presence` now
refuses updates without a token: 503 while the server has none, 401 when the
two differ. The Diun self-update does not create it.

1. Add `PRESENCE_SENSOR_TOKEN=<random>` to `webapp/docker/.env`
   (`openssl rand -hex 32`), then recreate the webapp with your usual compose
   files (`up -d webapp`; a restart does not read `.env` again). A new install
   gets one from `setup.sh`.
2. On the kiosk, set `KINBOARD_PRESENCE_TOKEN` to the same value and restart the
   sensor script (wiki: Presence-Sensor). The scripts in `hardware/` and `kiosk/`
   send it; an older copy of the script does not.

---

## 1.15 — one container serves everything

**With the Diun auto-update, there is nothing to do.** Read on if you upgrade by
hand, use Watchtower, keep your own compose overlays, or put a reverse proxy in
front of Kinboard.

### What changes

The stack shrinks from eleven services to six: `db`, `db-init` (a one-shot),
`rest` (PostgREST), `webapp`, `cron` and `go2rtc`. Five are retired:

| Retired | What happens to its job |
|---|---|
| `kong` (API gateway) | The webapp forwards `/rest/v1` to PostgREST itself |
| `realtime` | Live updates come from the webapp, as Server-Sent Events backed by Postgres `LISTEN`/`NOTIFY` |
| `storage` (storage-api) | The webapp stores and serves uploaded files from disk |
| `auth` (GoTrue), `imgproxy` | Nothing — Kinboard never used them |

Everything the browser needs is now on one address and one port,
`WEBAPP_PORT` (3001): the app, the database API at `/rest/v1`, uploaded files at
`/storage/v1/object/public/<bucket>/<path>` (family photos through short-lived
signed links at `/storage/v1/object/sign/…`), and the live-update feed. The
webapp refuses the `service_role` key on `/rest/v1` from outside on every
install; until now that guard (the "rest-gate") only existed behind Traefik.

**Uploaded files** move to `${DATA_DIR}/storage/files/<bucket>/<path>` — inside
the same `storage` directory as before. On its first start the new webapp
hard-links each existing file from the old layout
(`storage/stub/stub/<bucket>/<path>/<version>`) into the new one. Nothing is
copied and the old tree is left exactly where it was; the marker file
`storage/files/.moved-from-storage-api` records that the move ran and what it
found. A backup of the `storage` directory therefore covers both layouts, and
because the content type now comes from the file name, it no longer needs GNU
tar or `--xattrs`.

**Realtime's replication slots** are dropped by the webapp on start once nothing
is attached to them. Left alone, a slot nobody reads holds on to every byte of
WAL until the disk is full. The old chore of restarting `realtime` after a
migration that publishes a table is gone with it.

**Migrations** are now numbered (`webapp/docker/migrations/NNN_topic.sql`) and
recorded with a checksum in `kinboard.schema_migrations`, so each runs once
instead of on every start. The first start on 1.15 applies every file once (as
every start did before) and records them. `./start.sh migrate` runs the same
runner; there is no "run it twice" any more.

**Settings that are now ignored** — a line left in `webapp/docker/.env` does no
harm: `KINBOARD_ENTRY`, `API_EXTERNAL_URL`, `KONG_HTTP_PORT`, `KONG_HTTPS_PORT`,
`KONG_WORKERS`, `KONG_TRUSTED_IPS`, `SECRET_KEY_BASE`, `ADDITIONAL_REDIRECT_URLS`.
`setup.sh --api-url` is accepted and ignored. `webapp/docker/kong.yml` stays in
the repository, unused, so that `git pull --ff-only` keeps working on installs
whose copy holds real keys; leave it alone.

**Compose files.** `docker-compose.yml` now runs the published image,
`ghcr.io/svenger87/kinboard:${KINBOARD_TAG:-latest}`, on its own.
`docker-compose.image.yml` is optional (it only adds `pull_policy: always`) and
can stay in your `COMPOSE_FILES`. To build from source, use
`-f docker-compose.build.yml` (tagged `kinboard-webapp:local`). The Traefik
overlay has a single router to the webapp. Removed:
`docker-compose.entry-kong.yml`, `docker-compose.entry-webapp.yml`,
`docker-compose.traefik.yml.example`,
`docker-compose.traefik-one-route.yml.example` and `test-entry-switch.sh`.

### With the Diun auto-update

Nothing to do. The first run still executes the previous version of the update
script, which `git pull`s and then calls `kinboard-entry.sh prepare` just before
its `docker compose up`. On 1.15 that step removes the retired containers, so
the `up` can give their port to the webapp. The pre-upgrade backup (database
dump and `storage` archive) is taken first, as on every update. From then on the
new update script runs `up` with `--remove-orphans` itself.

### By hand

```bash
git pull --ff-only
./setup.sh --non-interactive
cd webapp/docker
./start.sh up
```

`./start.sh up` removes the retired containers and runs `up` with
`--remove-orphans`. With plain compose, add the flag yourself:

```bash
docker compose $COMPOSE_FILES up -d --remove-orphans
```

Without it the old containers keep running beside the new stack — and Kong, on
installs where it answered on port 3001, keeps the port the webapp now needs.

### With Watchtower (image only, no `git pull`)

The new image keeps working on the old compose file: it reads existing pictures
through the old storage container, and forwards the browser's API requests to
`rest`. Uploads, however, answer **503** until the compose file is updated,
because the old file does not mount the directory the webapp now writes to.
`git pull`, then `docker compose $COMPOSE_FILES up -d --remove-orphans`.
(Watchtower is deprecated; the [Diun overlay](https://github.com/svenger87/kinboard/wiki/Self-hosting#auto-updates)
does the `git pull` for you.)

### If you keep your own compose overlays

An overlay that adds labels or settings to `kong`, `storage`, `realtime`,
`auth` or `imgproxy` — Traefik labels in an old copy of
`docker-compose.traefik.yml`, extras in `docker-compose.override.yml` — now
describes a service with no image, and compose refuses to start:

```
service "kong" has neither an image nor a build context specified
```

The install then stays on the version it was on, untouched; the auto-update
logs the failure and backs off. Delete those blocks, then `./start.sh up`.

### If a reverse proxy sits in front

A proxy (Traefik, Nginx Proxy Manager, Caddy, a Cloudflare Tunnel) that sent
`/rest`, `/auth`, `/storage` or `/realtime` to Kong should now send
**everything** to the webapp (`kinboard-webapp:3000` inside the stack, or
`WEBAPP_PORT` on the host). The shipped Traefik overlay already does. Make sure
the proxy does not buffer responses on long-lived connections, or live updates
arrive late.

### Rolling back

Set the previous image tag (`KINBOARD_TAG=<previous version>` in
`webapp/docker/.env`). The old tree of uploaded files is untouched, so the old
storage service finds every file it had — but the services it needs are only
defined in the previous compose file. Bring that back too:

```bash
git checkout v<previous version>
cd webapp/docker
./start.sh up
```

Migrations are additive, so the older image runs on the newer schema. CI
refuses a migration that isn't (`check-additive-migrations.mjs`), and the
upgrade rig starts the previous release on the newest schema
(`scripts/rigs/test-upgrade.sh --rollback`, run in CI). Files
uploaded while on 1.15 exist only in the new layout and will not show on the
older version.

---

## 1.6.0 — row-level security (**every device must re-join**)

**Before you upgrade, write down your family join code.** Settings → Family, or
see [Recovering a lost join code](#recovering-a-lost-join-code) if you have
already upgraded.

### What changes

Kinboard's browser client talks to PostgREST directly. Until 1.6.0, row-level
security was disabled and every query was filtered in application code
instead — which works, right up until the instance is reachable from outside
your network. The anon key ships in the browser bundle, so with RLS off anyone
who could reach the API could read and write every table, including the one
holding join codes.

From 1.6.0 the database enforces isolation itself:

- a device joins with the family code and gets a server-issued, HttpOnly
  session cookie;
- that cookie is exchanged at `/api/session/token` for a short-lived token
  carrying a `family_id` claim;
- every row-level security policy resolves the caller's family from that claim.

The old `family-calendar-storage` cookie was never a credential — it was the
client's own state, written by JavaScript, unsigned, and never checked by the
server. It is not upgraded to a session, deliberately: honouring it would mean
honouring anything a browser chose to write.

### What you will see

After the upgrade every device shows the join screen. Nothing is lost — the
data is all there, and each device just needs the family code entered once.

Do the kiosk first if you have one, since it is the one that needs someone
standing in front of it.

### Recovering a lost join code

The join code lives in Settings, which you cannot reach while logged out. If
you upgraded without noting it down:

```bash
docker exec kinboard-db psql -U postgres -d postgres \
  -c "SELECT name, join_code FROM public.families;"
```

Adjust the container name if you changed `PROJECT_NAME`. This works because
`psql` connects as a superuser, which bypasses row-level security.

### If you publish Kinboard to the internet

This release is what makes that defensible. Before it, publishing the stack
meant publishing your data — the `/rest`, `/auth`, `/storage` and `/realtime`
paths all reach Supabase with the public anon key.

Verify it yourself after upgrading, from a machine outside your network:

```bash
curl -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY" \
  "https://your-kinboard.example/rest/v1/families?select=id,name,join_code"
```

An upgraded instance returns `[]`. Anything else means the migration did not
apply — check the webapp container logs on boot.

### Requirements

`JWT_SECRET` must reach the **webapp** container, not only PostgREST (and,
before 1.15, Kong and GoTrue). It is what signs the family-scoped tokens, and it must be the same
secret PostgREST verifies with. `setup.sh` and the bundled compose file handle
this; if you maintain your own compose file, add it:

```yaml
  webapp:
    environment:
      JWT_SECRET: ${JWT_SECRET}
```

Without it, joining still works but no data loads — the app cannot mint a token
the database will accept.

### Rolling back

If something goes wrong, RLS can be turned off again to restore the previous
behaviour:

```bash
docker exec kinboard-db psql -U postgres -d postgres -c "
DO \$\$
DECLARE t TEXT;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
  LOOP EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY', t); END LOOP;
END \$\$;"
```

This restores service immediately, and restores the exposure with it. Treat it
as a way to buy time, not a resting state — and do not publish the instance
while it is in that state.

Until 1.15 the next boot re-applied the migration, so a rollback lasted until
you restarted. Since 1.15 migrations are recorded and run once, so the rollback
stays until you undo it: delete the migration's record and restart the webapp,
which applies it again.

```bash
docker exec kinboard-db psql -U postgres -d postgres \
  -c "DELETE FROM kinboard.schema_migrations WHERE name = '049_row_level_security.sql';"
docker restart kinboard-webapp
```
