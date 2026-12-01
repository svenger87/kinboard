# tiedenwerk-aio: the whole app in one container (RFC-024 §4.2, phase 5).
#
# Built FROM the webapp image itself (APP_IMAGE: the runner stage of
# webapp/image/Dockerfile, by digest in CI), so the all-in-one image and the
# compose shape are the same build: the same webapp, migrations, secrets init
# step, base schema, role bootstrap, scheduler and /api/health (§2). This file
# adds only what one container needs on top:
#
#   - PostgreSQL ${PG_MAJOR} from Alpine's packages, plus uuid-ossp (contrib);
#   - pg-safeupdate, built here from the same pinned release and checksum as
#     webapp/image/postgres/Dockerfile (e2e/aio-image.spec.ts holds the two
#     equal), for PostgREST's `authenticator` (§4.2.1, §11.12);
#   - PostgREST, the binary of the pinned postgrest/postgrest image compose.yml
#     runs (see the postgrest-* stages: static on amd64, glibc on arm64);
#   - s6-overlay v3 as the supervisor, and the s6-rc services in rootfs/;
#   - the binaries of the previous PostgreSQL majors in PG_PREVIOUS_MAJORS,
#     for an in-place major upgrade at start (§4.3, §4.7). Empty while the
#     image is on its first major; scripts/rigs/test-aio.sh builds 18 over 17
#     to rehearse it.
#
# Not here: go2rtc (§4.2, §11.5). Everything lives under one /data (§4.2).
#
# Build (the webapp image first; never from a checkout with .env.local, see
# CLAUDE.md):
#   docker build -f webapp/image/aio/Dockerfile --build-arg APP_IMAGE=<webapp image> webapp/image/aio

ARG APP_IMAGE=ghcr.io/svenger87/tiedenwerk:main
# The same PostgREST compose.yml pins, by its multi-arch index digest (the one
# dist/tiedenwerk.yaml records for the store listings); e2e/aio-image.spec.ts
# holds the tag and the digest equal.
ARG POSTGREST_IMAGE=postgrest/postgrest:v14.16@sha256:bea1c76a856fa39d1e542d25911cf95d02fe2bf971992d033044ff209f1504b8

# The Syft that writes the record of what the arm64 PostgREST brings along
# (below), by its index digest: the version BuildKit's SBOM scanner ran when
# this was pinned (v1.51.0), so the two parse copyright files alike.
ARG SYFT_IMAGE=anchore/syft:v1.51.0@sha256:678bfa565b60f747aac0f8e964fe5588a24445b8d0a480e91f6efd70020dfbb0

# PostgREST, per architecture, from the one pinned image. The image is not the
# same build on both: on amd64 it is FROM scratch with a statically linked
# binary, which runs on this Alpine (musl) image as it is; on arm64 it is an
# Ubuntu image whose binary is linked against glibc, and upstream publishes no
# static aarch64 build of the 14.x line (from 16.x it does). Copied alone, that
# binary finds no /lib/ld-linux-aarch64.so.1 here and exits 127 before it
# prints anything. So on arm64 it comes with what it links against, taken from
# the same image: glibc's loader at the path the binary names, and the
# libraries `ldd` resolves, in glibc's multiarch folder, which musl never
# searches. The binary itself is unmodified, byte for byte the one compose.yml
# runs on arm64. Their copyright files go to /usr/share/licenses/postgrest-runtime.
#
# The image's SBOM (BuildKit runs Syft over the finished image) would not
# list them properly: copied files come without a package database, so Syft
# sees glibc not at all and the rest only by the source-package notes Ubuntu
# embeds in its ELF files, without a licence. So the Debian packages those
# files come from (and only those) are written down here: their dpkg status
# entries, copyright files and Ubuntu's os-release go into /sbom, which is
# not part of the image; Syft reads that and writes a Syft JSON SBOM into
# /usr/share/licenses/postgrest-runtime, and BuildKit's scan of the image
# picks that file up (Syft reads SBOMs it finds) with name, version, Ubuntu
# purl and licence for each (a copyright file that names no licence in
# Debian's machine-readable form, krb5's, stays NOASSERTION). The ELF-note
# entries stay too, under the source packages' names. Not a dpkg database
# in the image: Syft names its packages after the image's distribution,
# Alpine, and gives a deb package of an Alpine image no purl, which a
# vulnerability scanner then cannot match (and it would drop the ELF-note
# entries, the only ones with a purl, as files the database owns).
# Not BUILDKIT_SBOM_SCAN_STAGE either: that lists the whole Ubuntu image.
FROM ${POSTGREST_IMAGE} AS postgrest-image
FROM scratch AS postgrest-amd64
COPY --from=postgrest-image /bin/postgrest /out/usr/local/bin/postgrest

FROM ${POSTGREST_IMAGE} AS postgrest-arm64-files
USER root
RUN set -eux; \
    bin=/usr/bin/postgrest; dir=/usr/lib/aarch64-linux-gnu; lic=/out/usr/share/licenses/postgrest-runtime; \
    mkdir -p /out/usr/local/bin "/out$dir" /out/lib "$lic" /sbom/var/lib/dpkg /sbom/etc; \
    cp "$bin" /out/usr/local/bin/postgrest; \
    cp -L /usr/lib/ld-linux-aarch64.so.1 /out/lib/ld-linux-aarch64.so.1; \
    pkgs="$(dpkg -S "$(readlink -f /usr/lib/ld-linux-aarch64.so.1)" | cut -d: -f1)"; \
    libs="$(ldd "$bin" | awk '$2 == "=>" && $3 ~ /^\// { print $3 }')"; \
    test -n "$libs"; \
    for l in $libs; do \
      case "$(readlink -f "$l")" in "$dir"/*) ;; *) echo "unexpected library path: $l" >&2; exit 1 ;; esac; \
      cp -L "$l" "/out$dir/$(basename "$l")"; \
      pkgs="$pkgs $(dpkg -S "$(readlink -f "$l")" | cut -d: -f1)"; \
    done; \
    for pkg in $(printf '%s\n' $pkgs | sort -u); do \
      cp "/usr/share/doc/$pkg/copyright" "$lic/$pkg"; \
      mkdir -p "/sbom/usr/share/doc/$pkg"; \
      cp "/usr/share/doc/$pkg/copyright" "/sbom/usr/share/doc/$pkg/copyright"; \
      { dpkg-query -s "$pkg"; echo; } >> /sbom/var/lib/dpkg/status; \
    done; \
    cp -L /etc/os-release /sbom/etc/os-release; \
    ls -l "/out$dir" "$lic"; grep '^Package:' /sbom/var/lib/dpkg/status

# Syft is a static Go binary in a scratch image, so it runs on the builder's
# own platform: what it reads is text.
FROM --platform=$BUILDPLATFORM ${SYFT_IMAGE} AS postgrest-arm64-sbom
COPY --from=postgrest-arm64-files /sbom /src
ENV SYFT_CHECK_FOR_APP_UPDATE=false
RUN ["/syft", "scan", "dir:/src", "--source-name", "postgrest-runtime", "-o", "syft-json=/postgrest-runtime.syft.json"]

FROM scratch AS postgrest-arm64
COPY --from=postgrest-arm64-files /out/ /out/
COPY --from=postgrest-arm64-sbom /postgrest-runtime.syft.json /out/usr/share/licenses/postgrest-runtime/postgrest-runtime.syft.json

# TARGETARCH is set by the builder; a platform other than these two has no stage.
FROM postgrest-${TARGETARCH} AS postgrest

# safeupdate for every PostgreSQL major the image carries, against Alpine's
# own -dev headers (the same Alpine as the webapp image: it is the base).
FROM ${APP_IMAGE} AS safeupdate
ARG PG_MAJOR=17
ARG PG_PREVIOUS_MAJORS=
# 1.7 at commit 37dbc9c4acf5e2504adf2b218e9c6b41751022f3; at least 1.6 is
# required, the release that no longer blocks pg_upgrade (its NEWS).
ARG SAFEUPDATE_VERSION=1.7
ARG SAFEUPDATE_SHA256=456aa0ceffc412292c41d88aad7c91ada33fb4af05f355ba78e5bcf2cdf56377
USER root
RUN set -eux; \
    apk add --no-cache --virtual .build-deps build-base curl; \
    mkdir -p /src; cd /src; \
    curl -fsSLo safeupdate.tar.gz "https://github.com/eradman/pg-safeupdate/archive/refs/tags/${SAFEUPDATE_VERSION}.tar.gz"; \
    echo "${SAFEUPDATE_SHA256}  safeupdate.tar.gz" | sha256sum -c -; \
    for v in ${PG_MAJOR} ${PG_PREVIOUS_MAJORS}; do \
      apk add --no-cache "postgresql${v}" "postgresql${v}-dev"; \
      rm -rf "/src/$v"; mkdir "/src/$v"; tar xzf safeupdate.tar.gz -C "/src/$v" --strip-components=1; \
      make -C "/src/$v" with_llvm=no PG_CONFIG="/usr/libexec/postgresql${v}/pg_config"; \
      install -D -m 0755 "/src/$v/safeupdate.so" "/out/$v/safeupdate.so"; \
    done; \
    install -D -m 0644 /src/$PG_MAJOR/LICENSE /out/LICENSE

FROM ${APP_IMAGE}
ARG PG_MAJOR=17
ARG PG_PREVIOUS_MAJORS=
ARG BUILD_REVISION=
USER root

# PostgreSQL (server, client, contrib for uuid-ossp) for this major and every
# previous one the image can upgrade from; s6-overlay; tzdata for TZ.
# postgresql-common's default-version switch is pointed at PG_MAJOR, so a
# plain `psql` or `pg_dump` is the newest client, which reads every older
# server.
RUN set -eux; \
    pkgs="s6-overlay tzdata"; \
    for v in ${PG_MAJOR} ${PG_PREVIOUS_MAJORS}; do pkgs="$pkgs postgresql${v} postgresql${v}-contrib"; done; \
    apk add --no-cache $pkgs; \
    pg_versions set-default "${PG_MAJOR}"; \
    postgres -V | grep -q " ${PG_MAJOR}\."

COPY --from=safeupdate /out/ /tmp/safeupdate/
RUN set -eux; \
    for v in ${PG_MAJOR} ${PG_PREVIOUS_MAJORS}; do \
      lib="$(/usr/libexec/postgresql${v}/pg_config --pkglibdir)"; \
      install -m 0755 "/tmp/safeupdate/$v/safeupdate.so" "$lib/safeupdate.so"; \
      test -f "$lib/safeupdate.so"; \
      test -f "$(/usr/libexec/postgresql${v}/pg_config --sharedir)/extension/uuid-ossp.control"; \
    done; \
    install -D -m 0644 /tmp/safeupdate/LICENSE /usr/share/licenses/pg-safeupdate/LICENSE; \
    rm -rf /tmp/safeupdate

# It runs, and it is the pinned version: on arm64 this is the step that fails
# with 127 when the binary cannot load.
ARG POSTGREST_IMAGE
COPY --from=postgrest /out/ /
RUN set -eux; \
    v="${POSTGREST_IMAGE%%@*}"; v="${v##*:v}"; \
    /usr/local/bin/postgrest --version; \
    test "$(/usr/local/bin/postgrest --version)" = "PostgREST $v"

# The folders' names from before the rename, /usr/local/lib/kinboard-aio and
# /etc/kinboard-aio, are links to the new ones until 2.0, for anything that
# names them from outside (a script run with `docker exec`, an older rig).
COPY rootfs/ /
RUN set -eux; \
    chmod 0755 /usr/local/lib/tiedenwerk-aio/*.sh; \
    find /etc/s6-overlay/s6-rc.d -type f \( -name run -o -name finish \) -exec chmod 0755 {} +; \
    mkdir -p /etc/tiedenwerk-aio /data; \
    { \
      echo "version=$(node -p 'require("/app/package.json").version')"; \
      echo "revision=${BUILD_REVISION}"; \
      echo "pg_major=${PG_MAJOR}"; \
      echo "pg_previous_majors=${PG_PREVIOUS_MAJORS}"; \
    } > /etc/tiedenwerk-aio/build; \
    ln -s tiedenwerk-aio /usr/local/lib/kinboard-aio; \
    ln -s tiedenwerk-aio /etc/kinboard-aio; \
    cat /etc/kinboard-aio/build

# Where everything is. These are the image's own wiring, not settings: the
# s6 services, `docker exec … tiedenwerk export` and the webapp read the same
# values. Nothing must be set to start (§3).
#
# Each TIEDENWERK_ one also under its KINBOARD_ name, with the same value,
# until 2.0: an updater from before the rename finds this container by
# KINBOARD_AIO=1 when the label is missing, and reads KINBOARD_SECRETS_DIR
# and KINBOARD_MIGRATE_BACKUP_DIR from its configuration before an update
# (its `docker exec` sees these, not the entrypoint's). Everything in the
# image reads the TIEDENWERK_ name first, so a KINBOARD_ one a household
# carried over from an older container (an updater keeps a container's own
# settings, never the image's) still counts only where no new one is set.
ENV TIEDENWERK_AIO=1 KINBOARD_AIO=1 \
    TIEDENWERK_DATA=/data KINBOARD_DATA=/data \
    PG_MAJOR=${PG_MAJOR} \
    POSTGRES_HOST=127.0.0.1 \
    POSTGRES_PORT=5432 \
    POSTGRES_USER=postgres \
    POSTGRES_DB=postgres \
    TIEDENWERK_SECRETS_DIR=/data/config/secrets KINBOARD_SECRETS_DIR=/data/config/secrets \
    TIEDENWERK_MIGRATE_BACKUP_DIR=/data/backups KINBOARD_MIGRATE_BACKUP_DIR=/data/backups \
    TIEDENWERK_BACKUP_LOCK=/data/backups/.tiedenwerk-backup.lock KINBOARD_BACKUP_LOCK=/data/backups/.tiedenwerk-backup.lock \
    TIEDENWERK_START_STATE_DIR=/data/config/updater KINBOARD_START_STATE_DIR=/data/config/updater \
    FILES_DIR=/data/storage/files \
    POSTGREST_URL=http://127.0.0.1:3010 \
    TIEDENWERK_SCHEDULER=internal KINBOARD_SCHEDULER=internal \
    TZ=Europe/Berlin \
    PUID=1000 \
    PGID=1000 \
    UMASK=022
# s6-overlay (https://github.com/just-containers/s6-overlay): stop the
# container when a start step fails (a refusal, an upgrade that did not
# complete), with the reason in the log; and wait for the services however
# long a first start or an upgrade takes.
#
# Shutdown (§4.2.2): `docker stop` sends SIGTERM, and s6-rc stops the services
# in reverse order, the webapp, then PostgREST, then PostgreSQL with SIGINT
# (its fast shutdown: a checkpoint, no recovery at the next start) within the
# 30 s of its timeout-down. Only after that does S6_KILL_GRACETIME apply, to
# whatever is left (the log forwarders): s6 waits it out in full on every
# stop, measured, so it stays short. The RFC's "raise it to match" would add
# 30 s to every stop without giving PostgreSQL any more time. Every listing
# sets the container's stop timeout to 60 s, above the 30 s plus the rest.
ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_KILL_GRACETIME=5000 \
    S6_KEEP_ENV=1 \
    S6_VERBOSITY=1

VOLUME ["/data"]
EXPOSE 3000

# What the updater looks for to find the all-in-one container on a Docker
# host (the self-update's "The all-in-one image"). Under both names until
# 2.0: an updater from before the rename filters on app.kinboard.aio. An
# image published before this label is found by its KINBOARD_AIO=1 above.
LABEL app.tiedenwerk.aio="1" \
      app.kinboard.aio="1"

# One probe for all three processes: /api/health checks the database with a
# timeout, and the webapp answers only once PostgREST and PostgreSQL are up
# (§4.2.2). A first start (initdb, every migration) or a PostgreSQL major
# upgrade on a Raspberry Pi takes minutes, hence the long start period.
HEALTHCHECK --interval=30s --timeout=10s --start-period=300s --retries=3 \
  CMD curl -sf -o /dev/null "http://127.0.0.1:3000/api/health" || exit 1

STOPSIGNAL SIGTERM
ENTRYPOINT ["/init"]
CMD []
