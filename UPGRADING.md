# Upgrading Tiedenwerk

Most upgrades need nothing from you: pull the new image, restart, and the
entrypoint applies any new database migrations on boot.

The releases below are the exceptions.

---

## Family backups are now a .zip with the photos in it

**Download backup** (Settings → Data & safety) now saves one `.zip` that holds
the photos and the other uploaded pictures as well, so it can be as large as
your photo library. Older `.json` backups still restore. If Tiedenwerk sits
behind a reverse proxy, restoring a large backup through it may need its
upload limit raised (nginx's `client_max_body_size`, Traefik's
`readTimeout`); Cloudflare takes at most 100 MB per upload. See
[Restoring a family backup](docs/wiki/Self-hosting.md#behind-a-reverse-proxy).

---

## Kinboard is now Tiedenwerk — what you need to do

**For most families: nothing.** Your data, devices, photos, calendars and
settings stay exactly as they are, and nobody has to join again. Find your
kind of install below; most rows say "nothing to do".

| How you run it | What to do |
|---|---|
| **Our compose files, updated with `git pull` and `./start.sh up`** (the installer's way, Windows autostart included) | Nothing. The pull brings compose files that name the new image, and the next `./start.sh up` fetches it. |
| **The Diun auto-update overlay** | Nothing. The next update switches over on its own, the same way. |
| **Watchtower, or a fixed tag** (`latest`, `next`, `1.17`, a version) | Nothing yet. Every release is published under both names, with the same tags, so you keep getting updates under the old name until version 2.0. Switching is one line, as below. |
| **Your own compose file** | Change one line, the `image:` line, then `docker compose pull && docker compose up -d`. See below. |
| **The all-in-one container** (`kinboard-aio`: Unraid template, `docker run`) | Nothing yet: it, too, is published under both names until 2.0. Switching is the image name and one variable. See below. |
| **Home Assistant integration (HACS)** | Update it in HACS and restart Home Assistant, then add the Tiedenwerk integration and choose *Take over the Kinboard setup*: your entities keep their history and settings. Entity ids, actions and events now start with `tiedenwerk` instead of `kinboard`; **Settings → Repairs** lists every automation, script and dashboard that still uses an old name. The `kinboard.*` actions are gone, so change those calls to `tiedenwerk.*`. |
| **The app on phones and tablets** | Keeps working. On Android the new name and icon appear on their own. On iPhone and iPad they appear once you remove the icon from the home screen and add it again from Safari. |
| **Calendar subscriptions** (Google, Apple, Outlook) | Nothing. The links stay the same, and no event shows up twice. |
| **AI assistants** (ChatGPT, Claude) | Connected to your own server: nothing. Connected to the public demo: remove it there and add it again. |
| **Push notifications** | Nothing. |
| **Backups** | Nothing. Backups made before the rename can still be restored, for good. |
| **Colours** | Every family gets Tiedenwerk's own palette with the update, including families on *Sand*, the old default: the old Design page saved Sand whenever anything on it was changed, so there is no telling who chose it. If you prefer Sand, it's one click in Settings → Design → Neutral tone, and it stays after that. Sage, Warm grey and Graphite are kept. |
| **Settings in `.env` and on kiosks** (`KINBOARD_TAG`, …) | Nothing. The old names keep working until 2.0; see below if you want to rename them. |
| **Folder and container names** (`kinboard-db`, `kinboard-webapp`, …) | Nothing. Your install keeps its folder, its `kinboard-*` containers, its compose project, network and data. Only new installs are called `tiedenwerk`. See below. |
| **The one-file install** (`compose.yml`, from a Compose UI or `install.sh --one-file`) | Nothing beyond the usual: replace the file and start it. Its containers and volumes are called `tiedenwerk-*` now, and the first start moves your data into the new volumes by itself. Keeping the old file works too, until 2.0. See below. |

### Your own compose file

Change the image from the old name to the new one, and keep your tag:

```diff
-    image: ghcr.io/svenger87/kinboard:latest
+    image: ghcr.io/svenger87/tiedenwerk:latest
```

**The old image name keeps receiving updates until version 2.0.** It is the
same image, so nothing else changes and nothing needs migrating.

Settings shows a short note about the new name to whoever opens it. The app
cannot see which name its image was pulled under (both names are the same
image), so switching the `image:` line does not end the note by itself. Our
own compose file tells the app with one more line under the webapp's
`environment:`; add it to yours as well and the note goes away for good, or
hide the note with *Got it* (once per device):

```yaml
      TIEDENWERK_IMAGE: tiedenwerk
```

### The all-in-one container

Change its image from `kinboard-aio` to `tiedenwerk-aio`, and keep your tag.
On Unraid: Docker tab, click the container, *Edit*, the *Repository* field,
then *Apply*. With `docker run`, recreate it with the new name and the same
data folder.

```diff
-ghcr.io/svenger87/kinboard-aio:latest
+ghcr.io/svenger87/tiedenwerk-aio:latest
```

The same image is behind both names until version 2.0, so your data folder,
devices and the updater carry on as they are. As with a compose file, Settings
shows a note until the container also gets this variable (Unraid: *Add another
Path, Port, Variable*, type *Variable*, key `TIEDENWERK_IMAGE`, value
`tiedenwerk`; `docker run`: `-e TIEDENWERK_IMAGE=tiedenwerk`), or until you hide
it with *Got it*. Tiedenwerk's own Unraid template sets it already.

### Settings with the old name

Settings that started with `KINBOARD_` start with `TIEDENWERK_` now:

| Old name | New name | Where it lives |
|---|---|---|
| `KINBOARD_TAG` | `TIEDENWERK_TAG` | `webapp/docker/.env` |
| `KINBOARD_PROJECT_DIR` | `TIEDENWERK_PROJECT_DIR` | `webapp/docker/.env` (Diun overlay) |
| `KINBOARD_DEMO_FAMILY_CODE` | `TIEDENWERK_DEMO_FAMILY_CODE` | `webapp/docker/.env` (public demos only) |
| `KINBOARD_BACKUP_DIR` | `TIEDENWERK_BACKUP_DIR` | the self-update's environment |
| `KINBOARD_IMAGE_SEARCH` | `TIEDENWERK_IMAGE_SEARCH` | the webapp's environment |
| `KINBOARD_PRESENCE_TOKEN`, `KINBOARD_URL` | `TIEDENWERK_PRESENCE_TOKEN`, `TIEDENWERK_URL` | the kiosk running the presence sensor |
| `KINBOARD_DIR`, `KINBOARD_REPOSITORY`, `KINBOARD_URL` | `TIEDENWERK_DIR`, `TIEDENWERK_REPOSITORY`, `TIEDENWERK_URL` | the one-line installer |

**The old names keep working until 2.0.** Where both are set, the new one
wins. When only the old one is set, the server log and `./start.sh` say so
once, and that is all. Nothing rewrites your `.env` for you; if you want it
renamed, run:

```bash
cd webapp/docker
./start.sh migrate-env     # keeps a copy as .env.pre-migrate-env-<time>, lists what it renamed
./start.sh up
```

Run it after updating to this release, not before: an older release's
compose files only know the old names.

**Docker Compose 2.3 or newer** is needed from this release on (from March
2022; `docker compose version` shows yours). The compose files read the new
name and fall back to the old one, and older versions cannot (2.2 already
could not read 1.50's Diun overlay). `./start.sh`
says so if yours is too old.

### Folder and container names

**Nothing changes for an existing install.** A new install is created in a
`tiedenwerk` folder and its containers are `tiedenwerk-db`, `tiedenwerk-webapp`
and so on. Yours keeps its folder, its `kinboard-*` containers, its compose
project and network, and its data, through this release and every later one,
at least until 2.0. The documentation shows the new names; read `kinboard-`
wherever it says `tiedenwerk-`.

The names come from `PROJECT_NAME` and `COMPOSE_PROJECT_NAME` in
`webapp/docker/.env`. Leave both as they are: compose recognises its containers
and network by them, and changing them makes it start a second stack next to
yours instead of updating it. No update and no `setup.sh` run changes them.
An `.env` without a `PROJECT_NAME` line runs under the compose files' fallback,
`kinboard`; the next update (or `setup.sh` run) writes that down at the end of
the file, `PROJECT_NAME=kinboard`, so your install no longer depends on the
fallback. That is the name it already has: nothing is renamed or recreated.

### The git install's own files and the auto-update

**Nothing to do.** The update scripts and what they leave on disk carry the
new name; the old names keep working until 2.0.

| Before | Now | The old name |
|---|---|---|
| `webapp/docker/kinboard-self-update.sh`, `kinboard-entry.sh`, `kinboard-updater.sh` | `tiedenwerk-self-update.sh`, `tiedenwerk-entry.sh`, `tiedenwerk-updater.sh` | Each old file stays and hands over to the new one, so a cron line, a User Script or a note that runs the old name still works. |
| `kinboard-updater` and `kinboard-self-update.sh` in the updater image | `tiedenwerk-updater`, `tiedenwerk-self-update.sh` | Both kept in the image: an updater container from before the rename starts as `kinboard-updater` and keeps working. |
| The Diun hook `/hooks/kinboard-update` | `/hooks/tiedenwerk-update` | The webhook answers both. Your `diun/diun.yml` keeps calling the old one; a new install's is written with the new one. |
| The update log `/var/lib/kinboard-update/kinboard-update.log` | `/var/lib/tiedenwerk-update/tiedenwerk-update.log` | The webhook writes the new one once it is recreated, which the update does when the webhook's image changes (so does `./start.sh up`). The history from before stays in the old file; delete the folder when you no longer need it. |
| Built here: `kinboard-webapp:local`, `kinboard-webhook:local` | `tiedenwerk-webapp:local`, `tiedenwerk-webhook:local` | Only with `docker-compose.build.yml` or `docker-compose.webhook-build.yml`: the next `up` builds the new tag (from the build cache). `docker rmi kinboard-webapp:local kinboard-webhook:local` frees the old ones afterwards. |

### The one-file install: new names, and the data moves with them

`compose.yml` names its containers, volumes and network `tiedenwerk-*` now
(`tiedenwerk-db`, `tiedenwerk-webapp`, the volumes `tiedenwerk-db`,
`tiedenwerk-storage`, `tiedenwerk-config`). When you replace the file and
start it (Pull, then Up, or `docker compose pull && docker compose up -d`),
the first start moves your data out of the `kinboard-*` volumes into the new
ones, by itself and once:

- `init` copies the config (the secrets), the database container copies the
  database before PostgreSQL starts, and the webapp copies the uploaded files
  before its server starts. Compose has stopped the old containers by then,
  so nothing is copied while it is being written.
- Each copy is marked finished (a file `.tiedenwerk-move` in the new volume)
  before anything else happens. A start cut short halfway (a power cut, a
  stop) simply copies again next time.
- Then the old volume's content is moved into a folder `moved-to-tiedenwerk/`
  inside that same old volume, beside a note, `MOVED-TO-TIEDENWERK.txt`.
  Nothing is deleted. Once you are happy with the new install, you may remove
  the old volumes (`docker volume rm kinboard-db kinboard-storage
  kinboard-config`) or leave them; the file names them until 2.0 and
  recreates them, empty but for the note.
- The copy needs free disk space for a second copy of your data; the move
  checks first and says how much is missing.
- A database of several gigabytes takes a while to copy, and the database
  container counts as starting until it is done (up to 20 minutes). If the
  old database was cut off rather than shut down (the stop took too long),
  the move first watches for two minutes that nothing still runs on it, then
  copies it; PostgreSQL recovers it on its first start, as after a power cut.
- With folders under the old names (`KINBOARD_DB_DIR` and the others)
  nothing moves: the file reads them for both the old and the new place.
  Setting a new name (`TIEDENWERK_DB_DIR`) to an empty folder moves the data
  there from the old folder or volume.
- Compose leaves the old network behind (`<stack>_kinboard`), unused and
  empty: `docker network rm <stack>_kinboard` removes it.
- An image older than this file is refused before anything starts ("older
  than 1.50"): it would otherwise start on the empty new volumes.

The move refuses, and changes nothing, when both the old and the new volume
hold data it can't tell apart (two installs' data; it shows both sides' size
and last change), when there isn't room for the copy, or when it can see
that a database still runs on the old volume or folder (another stack on this
machine, which it checks before even the config moves).
`docker compose logs init db webapp` says which and what to do.

**Going back to the old file.** Put an older `compose.yml` back after the move
and it does not start on last week's data, nor on an empty database: it finds
a folder that is not empty (the moved-aside data, or the note) and holds no
database, and stops. With folders, nothing was moved, and the old file runs
as before. To go back for real with Docker volumes, copy today's data into
the old volumes first, from the install's folder:

```bash
docker compose down
for v in db storage config; do
  docker run --rm -v tiedenwerk-$v:/new:ro -v kinboard-$v:/old alpine:3 sh -c \
    'cd /new && find . -mindepth 1 -maxdepth 1 ! -name .tiedenwerk-move -exec cp -a {} /old/ \;'
done
```

then put the old `compose.yml` back and start it. With the database in a
folder and the uploads in a Docker volume (or the other way round), copy
back the one that moved: the other was never moved. The `moved-to-tiedenwerk/`
folders hold the state from before the first move; delete them when the old
file runs. To move forward again later, remove the new volumes first
(`docker volume rm tiedenwerk-db tiedenwerk-storage tiedenwerk-config`): with
both full, the new file refuses rather than pick one.

A new install from this file, pasted into a Compose UI, also creates three
empty `kinboard-*` volumes, the ones an older install would be moved from.
They stay empty and are safe to delete; the next start creates them again,
until 2.0. To have none, give a **new** install these three variables (never
an install that still has data in `kinboard-*` volumes: it would start
without them). `install.sh --one-file` writes them for you:

```
KINBOARD_DB_DIR=tiedenwerk-db
KINBOARD_STORAGE_DIR=tiedenwerk-storage
KINBOARD_CONFIG_DIR=tiedenwerk-config
```

### Renamed, with the old name working until 2.0

Names that code, scripts and databases match on carry the new name now. Each
old one keeps working until 2.0, so an install from before needs no change:

| Old | New | The old one, until 2.0 |
|---|---|---|
| `KINBOARD_<X>` settings | `TIEDENWERK_<X>` | read whenever the new one is unset; a note in the log names it |
| the `kinboard` database schema (`schema_migrations`, `server_identity`, `push_key_check`) | `tiedenwerk` | the old names are views and a function that call the new ones, for the previous release after a rollback and for your own queries |
| live updates: `kinboard_change_feed`, `kinboard_changes` | `tiedenwerk_change_feed`, `tiedenwerk_changes` | every change is announced on both channels |
| Integration API event types `kinboard_<what>` | `tiedenwerk_<what>` | the event feed sends the old names unless the consumer asks for the new ones with `names=tiedenwerk`; Home Assistant integration 1.x, openHAB rules and scripts keep working |
| `kinboard-self-update.sh`, `kinboard-entry.sh`, `kinboard-updater.sh`, the Diun hook `kinboard-update` | `tiedenwerk-…` | the old scripts call the new ones; the webhook answers both hook ids |
| commands and paths in the images (`kinboard export`, `kinboard-init`, `/kinboard`, `kinboard-backup-….tar.gz`, `app.kinboard.*` labels) | `tiedenwerk …` | links, both labels, old mounts and old backups still found |
| browser storage and cookie names | `tiedenwerk…` | read once and moved, so every screen stays signed in and keeps its settings |

### Kept on purpose

A few names stay `kinboard`, because something outside Tiedenwerk keys on
them or because renaming them would rename a running install:

| Name | Where | Why it stays |
|---|---|---|
| `@kinboard` in each event's id | the calendar feed | Calendar apps that subscribe to the feed key every event on it; a new suffix would show each event twice. Its PRODID says Tiedenwerk. |
| `kinboard/presence`, `kinboard/display/…`, `kinboard/system/…` | MQTT topics of the Raspberry Pi kiosk | Sensors and displays already set up publish and listen there. |
| `${PROJECT_NAME:-kinboard}`, the network key `kinboard` | the git install's compose files | An install without `PROJECT_NAME` runs under these names; `setup.sh` now writes the name into its `.env`, so the default can change at 2.0. The network can't be renamed beside a running one. |
| the service-role key's `iss` | derived from the JWT secret | It is part of the key: changing it would change the key every container derives. |

## 1.50.0 — a one-file install, and nothing changes for yours

This applies when you update from 1.17 to 1.50.0, together with the rename
above. 1.50.0 was developed as 1.18 (its release candidates were
1.18.0-rc.1 to rc.3); there never was a stable 1.18.

**Nothing to do**, unless you once copied `docker-compose.diun.yml.example`, or pin `TIEDENWERK_TAG` to an older version with the Diun auto-update (both below). An install made with `git clone`, `setup.sh` or the
one-line installer updates exactly as before: `git pull` and `./start.sh up`,
or the Diun auto-update. Its `webapp/docker/docker-compose.yml`, `.env`,
overlays and data folder are not touched, no new folder appears in `DATA_DIR`,
and its scheduled jobs stay with the `kinboard-cron` container.

### What is new

1.50 adds a second way to run Tiedenwerk: **`compose.yml`**, one file with the
whole stack, attached to every release as
`releases/latest/download/compose.yml`. It is for households that run their
containers from a Compose UI (OpenMediaVault, Portainer, Unraid's Compose
Manager, Dockge) or want no git checkout:

- every secret creates itself at the first start (the `tiedenwerk-init` step),
  in a config volume, so there is no `.env` and no `setup.sh`;
- the data lives in three Docker volumes, `kinboard-db`, `kinboard-storage`
  and `kinboard-config`, or in folders you name;
- the webapp runs the scheduled jobs itself, so no container gets the Docker
  socket;
- updating is Pull, then Up.

The one-line installer sets it up from a terminal: from 1.50 on, a new
install gets this file unless you ask for the git install with `--git`. The wiki's
[Compose UIs](https://github.com/svenger87/tiedenwerk/wiki/Compose-UIs) page
has the steps for each tool.

### If you copied `docker-compose.diun.yml.example`

Earlier wiki pages said to copy `docker-compose.diun.yml.example` over
`docker-compose.diun.yml`. 1.50 deletes the example and changes the tracked
file, and git refuses to update a tracked file you changed, even to the same
content. The 1.17 auto-update then logs `git still behind` and goes on with
the new image on your old compose files. Once, in your Tiedenwerk folder:

```bash
git checkout -- webapp/docker/docker-compose.diun.yml
docker exec kinboard-webhook sh -c 'sh "$PROJECT_DIR/webapp/docker/kinboard-self-update.sh"'
```

The second line runs the update now instead of at the next release. From 1.50
on the auto-update puts such a copy back by itself.

### If your Tiedenwerk folder belongs to your own user, not root

**Only with the Diun auto-update, and only if you cloned Tiedenwerk as a normal
user** (`git clone` without `sudo`, the usual way). The auto-update runs as
root inside the `webhook` container, and git refuses to work in a folder that
belongs to another user. Up to 1.17 the auto-update therefore stopped at its
first step, every time, without saying so anywhere but its log: your install
may not have updated itself at all. To check:

```bash
grep -c "dubious ownership" /var/lib/kinboard-update/kinboard-update.log
```

Anything above 0 means you're affected. 1.50's auto-update handles such a
folder by itself, but the 1.17 one that runs now can't get there on its own,
so once, in your Tiedenwerk folder, as your own user:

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
(`kinboard-webhook:local`). From 1.50 it is a published image,
`ghcr.io/svenger87/tiedenwerk-webhook`, that follows your `TIEDENWERK_TAG` like
the webapp. **Nothing to do:** the first automatic update to 1.50 downloads
it and, once that update has finished, switches the webhook over by itself
(so does your next `./start.sh up`). Afterwards `docker rmi
kinboard-webhook:local` frees the old local image.

Two special cases:

- `TIEDENWERK_TAG` pinned to a version **before 1.50** (`TIEDENWERK_TAG=1.17.0`):
  that version has no webhook image. `./start.sh up` then runs another one
  (the published `latest`, the `kinboard-webhook:local` built here before, or
  a published build of main) and says which; the auto-update keeps the
  webhook it has. `TIEDENWERK_WEBHOOK_TAG=latest` in `.env` names one for good.
- You **want** to build the webhook yourself: add
  `-f docker-compose.webhook-build.yml` after `docker-compose.diun.yml` in
  `COMPOSE_FILES`.

### Moving an existing install to it

Optional, by hand, and only when you want it. Nothing moves on its own. You
copy your secrets from `.env` into the new file's `KINBOARD_` variables,
point it at your existing `db` and `storage` folders, stop the old stack and
start the new one; the database, the devices' sign-ins and push keep working.
The steps:
[Compose UIs → Moving a git install to this file](https://github.com/svenger87/tiedenwerk/wiki/Compose-UIs#moving-a-git-install-to-this-file).

With the Diun auto-update, the steps say how to hand the updates over to the
file's own updater after the move.

From 1.52 on, `./start.sh adopt` in `webapp/docker` does these steps for you
in a terminal: it checks everything first, takes a backup, compares every
table afterwards, and puts the old stack back by itself if anything fails
(`--dry-run` to see the plan, `--rollback` to go back later). It refuses an
install with overlays in `COMPOSE_FILES`; the manual steps cover those. The
same release also lets `setup.sh` make the push keys without Node.js, through
the Tiedenwerk image.

### Optional: move to the all-in-one image

1.50 also brings a third shape: the **all-in-one image**,
`ghcr.io/svenger87/tiedenwerk-aio`. It is for households that want one
container instead of six or seven, updates by its own updater or by the NAS
(Unraid's Docker page, Portainer), and scheduled backups switched on in
Settings. It has no `latest` tag yet: it follows the release candidates
(`:next`), or stays on a version you pin, such as `:1.50.0`. (From the stable
1.52.0 on it has `latest` too, for stable releases only.) Anyone happy with their git install or `compose.yml` stays where
they are: both stay supported, and nothing moves on its own.

The move is an export from your install and an import into a new all-in-one
container, about a minute of downtime, with the screens staying signed in
when they keep their address. **Both sides must run the same version,
1.50.0 or newer.** The guide, with a dry run on your real data before
any downtime and a way back at every step:
[All-in-one → Moving between the compose file and the all-in-one image](https://github.com/svenger87/tiedenwerk/wiki/All-in-one#moving-between-the-compose-file-and-the-all-in-one-image).

---

## 1.15 — the presence sensor needs a token

**Only if a presence sensor (LD2410) posts to Tiedenwerk.** `/api/presence` now
refuses updates without a token: 503 while the server has none, 401 when the
two differ. The Diun self-update does not create it.

1. Add `PRESENCE_SENSOR_TOKEN=<random>` to `webapp/docker/.env`
   (`openssl rand -hex 32`), then recreate the webapp with your usual compose
   files (`up -d webapp`; a restart does not read `.env` again). A new install
   gets one from `setup.sh`.
2. On the kiosk, set `TIEDENWERK_PRESENCE_TOKEN` (older scripts: `KINBOARD_PRESENCE_TOKEN`) to the same value and restart the
   sensor script (wiki: Presence-Sensor). The scripts in `hardware/` and `kiosk/`
   send it; an older copy of the script does not.

---

## 1.15 — one container serves everything

**With the Diun auto-update, there is nothing to do.** Read on if you upgrade by
hand, use Watchtower, keep your own compose overlays, or put a reverse proxy in
front of Tiedenwerk.

### What changes

The stack shrinks from eleven services to six: `db`, `db-init` (a one-shot),
`rest` (PostgREST), `webapp`, `cron` and `go2rtc`. Five are retired:

| Retired | What happens to its job |
|---|---|
| `kong` (API gateway) | The webapp forwards `/rest/v1` to PostgREST itself |
| `realtime` | Live updates come from the webapp, as Server-Sent Events backed by Postgres `LISTEN`/`NOTIFY` |
| `storage` (storage-api) | The webapp stores and serves uploaded files from disk |
| `auth` (GoTrue), `imgproxy` | Nothing — Tiedenwerk never used them |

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

The old compose file keeps working **until 2.0**, which removes this path
together with the old `ghcr.io/svenger87/kinboard` image name it pulls. While
an install still runs on it, the webapp says so once at start, in its log:
`[legacy] This server runs behind Kong, from a compose file older than 1.15 …`.
If you see that line, update the compose file before 2.0.
(Watchtower is deprecated; the [Diun overlay](https://github.com/svenger87/tiedenwerk/wiki/Self-hosting#auto-updates)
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

Tiedenwerk's browser client talks to PostgREST directly. Until 1.6.0, row-level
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

### If you publish Tiedenwerk to the internet

This release is what makes that defensible. Before it, publishing the stack
meant publishing your data — the `/rest`, `/auth`, `/storage` and `/realtime`
paths all reach Supabase with the public anon key.

Verify it yourself after upgrading, from a machine outside your network:

```bash
curl -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY" \
  "https://your-tiedenwerk.example/rest/v1/families?select=id,name,join_code"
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
