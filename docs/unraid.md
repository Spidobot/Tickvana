# Tickvana and Nuvenna on Unraid

All containers run on the normal **bridge** network, each with its own port:

| Container | Port | Opens at |
| --- | --- | --- |
| tvn-db (PostgreSQL, optional) | 5432 | — |
| tickvana | 8081 | `http://SERVER-IP:8081/tickvana/` |
| nuvenna | 8082 | `http://SERVER-IP:8082/nuvenna/` |
| tvn-proxy (optional) | 8080 | `http://SERVER-IP:8080/` — both apps under one address |

The apps reach the database through `host.docker.internal`, which the
templates point at the Unraid server itself (`--add-host` in *Extra
Parameters*). Container names are not needed.

## 1. Get the templates

Either add the repository under *Docker → Template repositories*
(`https://github.com/Spidobot/Tickvana`) and save, or copy `unraid/*.xml` to
`/boot/config/plugins/dockerMan/templates-user/`.

## 2. Add the containers

*Docker → Add Container*, pick the template, fill in, *Apply*. In this order:

1. **tvn-db** — make up a database password. Optional: a query role password
   for the read-only role the SQL queries use; for that role copy
   `docker/initdb/10-query-role.sh` to `/mnt/user/appdata/tvn/initdb/`
   **before** the first start. Skip tvn-db if you already run PostgreSQL or
   MariaDB; then create a database and the role as in
   [install.md](install.md#your-own-database) and set *Database host* (and
   *Database type*) under *Show more settings*.
2. **tickvana** — the database password (and the query role password, if you
   set one). Nothing else is required.
3. **nuvenna** — the same.

Click *WebUI* on tickvana. The first visit asks for the administrator
account.

Everything else is under *Show more settings* and may stay as it is:

- *Secret key* — empty: generated on the first start and kept in
  `/mnt/user/appdata/tvn/data/secret-key`, shared by both apps. Keep that
  file with your backups.
- *Public address* — needed only for links in mails and for single sign-on,
  e.g. `https://work.example.org`. Signing in works from any address.
- *PUID / PGID* — 99 / 100 (nobody / users), as with other Unraid containers.

## 3. One address for both apps

Separately, each app works on its own. Under one address they share the
sign-in, and Nuvenna shows tickets and queries from Tickvana. Pick one way.

### Nginx Proxy Manager

A proxy host for your domain:

- *Details:* forward `http`, the server IP, port **8081**, *Websockets
  Support* on.
- *Custom locations:* location `/nuvenna`, forward `http`, the server IP,
  port **8082**. Open its gear and add:

  ```nginx
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $http_connection;
  ```

  Nuvenna edits in real time over a WebSocket.
- *SSL:* a certificate as usual.

Then set *Public address* in both apps to `https://your-domain`.

Simpler, if you also run **tvn-proxy**: point the proxy host at port
**8080** with *Websockets Support* on, no custom location.

### SWAG, Traefik, Caddy and others

Send `/nuvenna` to `SERVER-IP:8082` and everything else to `SERVER-IP:8081`,
with WebSockets allowed, or send everything to tvn-proxy on 8080. The apps
read `X-Forwarded-Proto` and `X-Forwarded-Host`; the session cookie becomes
Secure by itself when the browser talks HTTPS.

### Without a proxy manager: tvn-proxy

Copy `unraid/Caddyfile` to `/mnt/user/appdata/tvn/Caddyfile` and add the
**tvn-proxy** container. Open `http://SERVER-IP:8080/`.

## Updating and backing up

- Update: *Check for updates* in the Docker tab; migrations run when the
  apps start. Back up first.
- Back up `/mnt/user/appdata/tvn` (the appdata backup plugin does it)
  while **tvn-db** is stopped, or take a dump:
  `docker exec tvn-db pg_dump -U tvn -Fc tvn > /mnt/user/backup/tvn.dump`.

## When it does not start

Look at the container's log (the icon → *Logs*). Usual causes:

- `password authentication failed` — the database password differs from the
  one tvn-db was **first** started with. PostgreSQL keeps the first one;
  delete `/mnt/user/appdata/tvn/db` to start over (loses the data).
- `ECONNREFUSED host.docker.internal:5432` — tvn-db is not running, or
  *Extra Parameters* lost `--add-host=host.docker.internal:host-gateway`.
