# openHAB

Tiedenwerk can use **openHAB** as the family's smart home, in place of
[[Home Assistant|Home-Assistant]]. A family uses one or the other; switching is
a setting, and the devices of the one not in use stay in the catalogue, shown as
unavailable, until you switch back or remove them.

This page grows with the openHAB support (RFC-013). What works today is listed
under [What works](#what-works).

## Connect openHAB

### 1. Create an API token in openHAB

In openHAB's Main UI, click your user name at the bottom left, then **Create new
API token**. Give it a name such as `tiedenwerk`, leave the scope empty, enter
your openHAB password and copy the token. It starts with `oh.` and is shown only
once.

The token acts as that openHAB user. A user with the **user** role is enough
to read items and send commands; listing rules (for scenes) needs an
administrator's token.

If you cannot create a token, Tiedenwerk also takes the openHAB user name and
password, but only where openHAB allows Basic authentication (**Settings → API
Security → Allow Basic Authentication**). A token is the better choice.

### 2. Connect from Tiedenwerk

1. Open **Settings → openHAB** (or choose *openHAB* at *Which smart home do you
   use?* in the setup wizard).
2. **openHAB address**: the address your browser uses on your network, for
   example `http://openhab.local:8080` or `http://192.168.1.20:8080`. The
   Tiedenwerk server has to reach it; a container on the same machine reaches
   the host as `http://host.docker.internal:8080` or the machine's LAN address.
3. **API token**: paste it.
4. **Test and save**. Tiedenwerk asks openHAB for its version
   (`GET /rest/`) and its item list (`GET /rest/items`), and saves only if
   both answer.

The token stays on the Tiedenwerk server, in the same server-only secrets
table as the Home Assistant token. Screens never receive it, it is
left out of the data export, and changing or removing the connection needs the
settings PIN.

### "openHAB also answers without a token"

openHAB's default is to treat every request from the network as a logged-in
user (*implicit user role*). Then anyone on your network can switch your
devices, with or without Tiedenwerk, and Settings → openHAB says so in a yellow
box. To close it, in openHAB go to **Settings → API Security** and turn off
**Implicit User Role** (or set `org.openhab.restauth:implicitUserRole=false` in
`services/runtime.cfg`). Tiedenwerk keeps working with its token.

## What works

| | |
|---|---|
| Connection, token storage, Test | yes |

## Troubleshooting

| Message | What it means |
|---|---|
| *openHAB could not be reached at that address* | Nothing answered: wrong address or port, openHAB is down, or the Tiedenwerk server cannot reach that network. Try the address with `curl` from the machine running Tiedenwerk. |
| *openHAB refused the token or password* | The token was deleted or mistyped, or Basic authentication is off in openHAB for a user name and password. |
| *Something answered at that address, but it does not look like openHAB* | A router page, a reverse proxy's login, or a different service is on that address. |
| *That is not an address Tiedenwerk can use* | Use `http://` or `https://`, without a user name or password in it. |
