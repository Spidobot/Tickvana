# Tickvana and Nuvenna on Unraid

One template per app, both on the normal **bridge** network:

| Container | Port | Opens at |
| --- | --- | --- |
| tickvana | 8081 | `http://SERVER-IP:8081/tickvana/` |
| nuvenna | 8082 | `http://SERVER-IP:8082/nuvenna/` |

They need a PostgreSQL or MariaDB you already run, e.g. from Community
Applications. Create an empty database `tvn` and a user `tvn` that owns it;
both apps use the same database. They reach it through
`host.docker.internal`, which the templates point at the Unraid server itself
(`--add-host` in *Extra Parameters*).

## 1. Get the templates

Either add the repository under *Docker → Template repositories*
(`https://github.com/Spidobot/Tickvana`) and save, or copy `unraid/*.xml` to
`/boot/config/plugins/dockerMan/templates-user/` as `my-tickvana.xml` and
`my-nuvenna.xml`.

## 2. Add the containers

*Docker → Add Container*, pick the template, enter the database password,
*Apply*. Same for the other app. Click *WebUI* on tickvana: the first visit
asks for the administrator account.

Under *Show more settings*, all optional:

- *Database host, port, type, user, name* — `host.docker.internal`, 5432,
  `postgres`, `tvn`, `tvn`. For MariaDB: type `mariadb`, port 3306. Another
  server: its IP as host.
- *Query role password* — a read-only role for SQL queries, see
  [install.md](install.md#the-query-engines-read-only-role). Without it only
  administrators may write SQL.
- *Secret key* — empty: generated on the first start and kept in
  `/mnt/user/appdata/tvn/data/secret-key`, shared by both apps. Keep that
  file with your backups.
- *Public address* — needed only for links in mails and for single sign-on,
  e.g. `https://work.example.org`. Signing in works from any address.
- *PUID / PGID* — 99 / 100 (nobody / users), as with other Unraid containers.

## 3. One address for both apps

Each app works on its own. Under one address they share the sign-in, and
Nuvenna shows tickets and queries from Tickvana.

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

### SWAG, Traefik, Caddy and others

Send `/nuvenna` to `SERVER-IP:8082` and everything else to `SERVER-IP:8081`,
with WebSockets allowed. The apps read `X-Forwarded-Proto` and
`X-Forwarded-Host`; the session cookie becomes Secure by itself when the
browser talks HTTPS.

## Updating and backing up

- Update: *Check for updates* in the Docker tab; migrations run when the
  apps start. Back up first.
- Back up the database as you do for your other apps, and
  `/mnt/user/appdata/tvn/data` (attachments and the secret key).

## When it does not start

Look at the container's log (the icon → *Logs*). Usual causes:

- `password authentication failed` / `Access denied` — wrong database
  password or user, or the database `tvn` does not exist.
- `ECONNREFUSED host.docker.internal:5432` — the database is not running,
  listens on another port, or *Extra Parameters* lost
  `--add-host=host.docker.internal:host-gateway`.
