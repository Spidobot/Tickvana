# Change log

All notable changes, newest first. Versions follow
[Semantic Versioning](docs/releasing.md#versions).

## [Unreleased]

## [0.1.5] – 2027-01-01

Easier to get around, and saving queries does what the dialog says.

### Added

- `apps/tickvana/tools/tickvana-wrapper.sh`: a small command line front end
  for AI agents. Markdown in and out, one line per ticket. Contributed by a
  user.

### Changed

- The logo leads to the start page, the project name above a ticket to the
  project.
- Ticket keys are links everywhere: board, backlog, queues, linked tickets,
  query results and dashboards.
- Queries: "Save" changes the open query, "Save as new query" always makes a
  new one. The dialog no longer replaces the open query.

### Fixed

- The filter no longer drops a condition while its value is empty.

## [0.1.4] – 2026-11-29

The database is set up in the browser.

### Changed

- Without `DB_URL` or `DB_PASSWORD` the first visit asks for the database:
  kind, server, port, name, user and password. The connection is tested,
  kept in `/data/database.json` and the app starts right away. Database
  and user may have any name.
- The Unraid templates hold only the port and the data folder.

## [0.1.3] – 2026-11-29

Only what is needed in the container; the rest in the app.

### Changed

- The Unraid template asks for the port, the data folder and the database
  password; the database connection is under *Show more settings*.
- New tab *Administration → System → General*: public address and largest
  attachment. The public address is taken from the first visit until an
  administrator changes it; `BASE_URL` and `MAX_UPLOAD_MB` still work.
- `SECRET_KEY` may be left out: it is generated once and kept in the
  database both apps share, so each app has its own data folder
  (`appdata/tickvana`, `appdata/nuvenna`).
- Proxies on private networks (Nginx Proxy Manager, Docker) are trusted
  without `TRUST_PROXY`.
- Single sign-on uses the address the browser came from as its redirect
  address.
- Default database user and name: `tickvana`.

### Fixed

- Nuvenna's real-time editing refused pages opened by IP and port.
- Setting up Tickvana renamed Nuvenna to "Tickvana".

## [0.1.2] – 2026-11-29

### Fixed

- A recurring background job could run twice when two workers polled at the
  same moment (Tickvana and Nuvenna share the job table).

## [0.1.1] – 2026-11-29

Easier to install, above all on Unraid.

### Changed

- The container starts as root, hands `/data` to `PUID:PGID` (default 99:100)
  and then runs as that user, so an existing appdata folder works.
- `SECRET_KEY` may be left out: it is generated once and kept in
  `/data/secret-key`, shared by both apps.
- `BASE_URL` may be left out; it is needed only for links in mails and for
  single sign-on. Signing in works from whatever address the browser uses.
- The database can be given as `DB_HOST`, `DB_PASSWORD` and so on instead of
  `DB_URL`.
- The session cookie is Secure whenever the browser talks HTTPS, also through
  a proxy, and not otherwise.
- Unraid templates for the bridge network with their own ports (8081, 8082);
  the database is reached through `host.docker.internal`. Instructions for
  Nginx Proxy Manager in docs/unraid.md.

### Fixed

- Opening `/` or `/tickvana` without the trailing slash showed a JSON error
  instead of the app.

## [0.1.0] – 2026-11-15

The first release, with everything planned for milestones M1 to M4:

### Tickvana

- Projects with issue types, custom fields (text, numbers, dates, choices,
  people, cascading lists, labels …), field layouts and workflows with an
  editor, conditions, validators and post functions.
- Tickets with history, comments, @-mentions, attachments, work logs,
  watchers, votes, links, sub-tasks, epics, components and versions.
- Boards (Kanban and Scrum) with backlog, sprints and reports.
- SQL instead of a query language: saved and shared queries, CSV and JSON
  export, subscriptions, bulk changes, dashboards with a home dashboard.
- Service desk: request types, customer portal with sign-up, organisations,
  queues, SLAs with business calendars, mail channels in and out, canned
  responses, approvals, satisfaction ratings, a knowledge base from Nuvenna.
- Automations, notifications in the app and by mail, webhooks.

### Nuvenna

- Spaces with a page tree, real-time editing of every page together,
  versions with comparison, comments on the page and on text, labels,
  watching, favourites, likes, blog posts, templates.
- Search, export as Markdown, HTML and a ZIP per space, Markdown import,
  print styles for PDF, public links with expiry, space administration and
  page restrictions.
- Ticket blocks and query blocks, both shown with the reader's rights;
  back-references between pages and tickets.

### Both

- PostgreSQL or MariaDB; Docker images behind Caddy on one origin.
- Sign-in with password or OpenID Connect (tested with Microsoft Entra ID),
  groups from the identity provider, API tokens.
- Branding (name, logo, colours), German and English.
- A shared command palette that finds tickets and pages; an app switcher.
