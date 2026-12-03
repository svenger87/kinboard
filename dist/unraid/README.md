# Tiedenwerk for Unraid

The Unraid Community Applications template for Tiedenwerk's all-in-one image, `ghcr.io/svenger87/tiedenwerk-aio`.

Generated from https://github.com/svenger87/tiedenwerk (`dist/tiedenwerk.yaml`) by `scripts/stores/build-store-listings.mjs`. Don't edit anything here by hand:
change the metadata there, regenerate, and copy `dist/unraid/` here.

## Install without Community Applications

Copy `templates/tiedenwerk.xml` (from `https://raw.githubusercontent.com/svenger87/tiedenwerk-unraid/main/templates/tiedenwerk.xml`),
and `templates/tiedenwerk-updater.xml` for automatic updates, into `/boot/config/plugins/dockerMan/templates-user/` on the flash
drive; then Docker → Add Container, and pick it under *User templates*. Unraid 7's Docker manager lists every `.xml`
in that folder there. Its *Template repositories* setting no longer downloads anything, so adding
`https://github.com/svenger87/tiedenwerk-unraid` there does nothing.

The template installs `ghcr.io/svenger87/tiedenwerk-aio:latest`, stable releases; pick `next` instead for release candidates.
The updater follows whichever tag the container runs: on `latest` it installs stable releases only, and a version
tag (a pinned version) never moves.

Set the container's data folder (default `/mnt/user/appdata/tiedenwerk-aio`) to a folder on a disk or the cache, and PUID/PGID to the
owner of that folder (99:100, Unraid's nobody:users, by default). Moving an existing Tiedenwerk install here:
`tiedenwerk export` on the old one, `tiedenwerk import` on this one (the wiki's All-in-one page).

## Automatic updates

`templates/tiedenwerk-updater.xml` is a second, optional container, `tiedenwerk-updater`, that keeps Tiedenwerk up to date: it checks the
registry every 30 minutes, takes Tiedenwerk's own checked database dump, replaces the container with the same settings and
the new image, and puts the previous one back when the new one does not come up healthy. It is the only container
that gets the Docker socket. Install it after Tiedenwerk, leave its "Tiedenwerk container" at the Name you gave Tiedenwerk,
and leave Tiedenwerk out of the Auto Update Applications plugin (no backup, no way back). Details: the wiki's All-in-one page.

HTTPS: switch on "Use Tailscale" in the container's settings (Unraid 7; Serve on port 3000 is preset, off by default),
or see https://github.com/svenger87/tiedenwerk/wiki/HTTPS for the other ways and what each one means.

Support: https://github.com/svenger87/tiedenwerk/discussions. Documentation: https://github.com/svenger87/tiedenwerk/wiki. Licence: AGPL-3.0-only (`LICENSE`, the same text as Tiedenwerk's).
