# YouTube Archivar

<img src="frontend/public/favicon/logo.svg" width="64" height="64" alt="">

YouTube Archivar is a self-hosted YouTube library. Archive individual videos,
subscribe to channels or playlists, and search and play saved media in your
browser. Accounts have their own watch history and channel follows.
Administrators manage download queues, scheduled jobs, and PostgreSQL backups.

## Installation

The application runs with PostgreSQL 18 and requires the `pg_trgm` extension.
The database administrator installs the extension once. Run the application with
a restricted database role and mount persistent storage for media at
`/youtube` and the cache at `/cache`.

For local development, run `docker compose up --build` and open
`http://localhost:8000`. Set `APP_HOST` to the origin you use in your browser,
and configure `APP_USERNAME` and `APP_PASSWORD` for the initial administrator.
The development Compose file provides the database, a restricted role, and
example credentials for local use.

Every `main` build is published to the private Gitea registry's `edge` track;
dated releases (`vYYYY.MM.DD`, or `vYYYY.MM.DD.N` for a further release that day) promote a tested build to `latest`. See
[backend guides](backend/docs/) for PostgreSQL backup and restore, importing
existing media, and OIDC sign-in.

YouTube Archivar is derived from [TubeArchivist](https://github.com/tubearchivist/tubearchivist).
