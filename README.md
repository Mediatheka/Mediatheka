# YouTube Archivar

<img src="frontend/public/favicon/logo.svg" width="64" height="64" alt="">

YouTube Archivar is a self-hosted YouTube library. It archives single videos, subscribes to channels and playlists,
and lets you search and watch the saved media in your browser; every account keeps its own watch history and followed
channels.

## Requirements

- A container runtime such as Docker that runs `linux/amd64` images.
- PostgreSQL 18, reachable over the network, with a restricted role (`NOSUPERUSER NOCREATEDB NOCREATEROLE`) that owns
  the application's database. The database administrator installs the `pg_trgm` extension in that database once;
  the server checks for it at every start and never creates it.
- Two persistent folders: media at `/youtube` and cache at `/cache` inside the container.

## Install

No public container image is published yet, so you build the image from this repository.

1. As the PostgreSQL administrator, create the role, its database and the extension:

   ```sql
   CREATE ROLE app
     LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
     PASSWORD 'choose-a-password';
   CREATE DATABASE youtube_archivar OWNER app;
   \connect youtube_archivar
   CREATE EXTENSION IF NOT EXISTS pg_trgm;
   ```

2. Build the image:

   ```sh
   docker build --platform linux/amd64 -f Dockerfile.server -t youtube-archivar .
   ```

3. Start the container. Both host folders must exist and be writable by the user you pass with `--user`:

   ```sh
   docker run -d --name youtube-archivar --platform linux/amd64 --user 1000:1000 -p 8000:8000 \
     -v /srv/youtube-archivar/media:/youtube \
     -v /srv/youtube-archivar/cache:/cache \
     -e APP_HOST=http://archivar.example.com:8000 \
     -e APP_USERNAME=admin -e APP_PASSWORD=choose-a-password \
     -e POSTGRES_HOST=db.example.com -e POSTGRES_PASSWORD=choose-a-password \
     -e TZ=Europe/Berlin \
     youtube-archivar
   ```

4. Open the address from `APP_HOST` (here `http://archivar.example.com:8000`) and sign in with `APP_USERNAME` and
   `APP_PASSWORD`.

To serve it through HTTPS instead, put a reverse proxy in front of port 8000, set `APP_HOST` to the HTTPS address
(for example `https://youtube.example.com`) and add the proxy's address to `FORWARDED_ALLOW_IPS`. Single sign-on
requires HTTPS.

At every start the container waits up to 120 seconds for PostgreSQL, applies the database migrations and then starts
the web server and the background worker. The container log names the cause when a start fails.

To try it locally, run `docker compose up --build` in this repository and open `http://localhost:8000`. The
development Compose file brings its own PostgreSQL 18 with a restricted role and example credentials; use it for local
testing only.

On Unraid, use the template in `unraid/youtube-archivar.xml`; [Unraid installation](docs/unraid.md) explains it.

## Configure

The server reads its configuration from environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_HOST` | (required) | The origins you open in the browser, separated by spaces. Requests to host names other than these, `localhost` and `youtube-archivar` fail the host and CSRF checks. |
| `APP_USERNAME`, `APP_PASSWORD` | (required) | The initial administrator account. `APP_USERNAME` is optional with OIDC. |
| `POSTGRES_HOST` | `postgres` | Host name or address of the PostgreSQL server. |
| `POSTGRES_PORT` | `5432` | Port of the PostgreSQL server. |
| `POSTGRES_DB` | `youtube_archivar` | Database owned by the application role. |
| `POSTGRES_USER` | `app` | The restricted application role. |
| `POSTGRES_PASSWORD` | (required) | Password of the application role. |
| `TZ` | `UTC` | IANA time zone of schedules and upload dates. |
| `FORWARDED_ALLOW_IPS` | `127.0.0.1` | Reverse proxies whose `X-Forwarded-Proto` header the server trusts. |

`APP_PASSWORD`, `POSTGRES_PASSWORD` and `APP_OIDC_CLIENT_SECRET` can also be read from a file named by the same
variable with `_FILE` appended; a non-empty plain value takes precedence, an empty one counts as not set. The template
`unraid/youtube-archivar.xml` describes every variable the server reads. Single sign-on through an OIDC provider is optional; [OIDC sign-in](docs/oidc.md)
describes it.

Everything else is configured in the web UI by an administrator: download formats, subscriptions, channel checks and
YouTube cookies under Settings → Downloads; database backups and the API token under Settings → System.
[Subscriptions and channels](docs/subscriptions.md) explains presets, rolling windows, follows and podcast detection.

Under Settings → System → Interface, **Appearance** lets each browser follow the system setting or choose Light or
Dark. Administrators can set **Theme** to **Custom**, then paste a tweakcn theme page URL into **Theme URL** and
press Enter or leave the field to save. The server imports the theme once, and every account uses its light or dark
palette according to that browser's Appearance. Existing sessions receive changes when they reload. The sign-in
page uses the last theme loaded in that browser. Only fonts already available on the device take effect.
Choose **Default** to restore the built-in theme for everyone.

## Update

Build or pull the newer image and recreate the container with the same configuration. Each start applies new
database migrations before the web server starts. Before you update, create a database backup under Settings → System
→ Database backups and keep the previous image.

## Uninstall and rollback

To roll back, start the previous image again. Migrations are not undone: if the newer version changed the database,
restore the backup taken before the update as described in [PostgreSQL backups](docs/postgresql-backup.md).

To uninstall, remove the container and its image. Your data stays in the PostgreSQL database and in the media and
cache folders; drop the database and the role and delete the folders when you no longer need them. Database backups
do not contain media files.

## Privacy and network connections

Accounts, password hashes, sessions, API tokens, watch history, settings and any YouTube cookies you send are stored
in your PostgreSQL database. Media, thumbnails and database backups are stored in your media and cache folders. The
server sends no usage data or telemetry.

The server connects to:

- YouTube, through yt-dlp, to read metadata, check channels and playlists for new uploads, and download videos.
  Once an administrator saves a YouTube cookie under Settings → Downloads → YouTube access (or sends one through the
  API), yt-dlp sends it with every request to YouTube, so YouTube sees them as requests of that YouTube account,
  until the cookie is revoked.
- The SponsorBlock API (`sponsor.ajay.app`) when SponsorBlock is on: it sends the video ID and a user agent with
  the build version. SponsorBlock is off by default.
- The Python Package Index when `APP_AUTO_UPDATE_YTDLP` is set, to install a newer yt-dlp at each start.
- Your OIDC provider and your PO token provider, only when you configure them.

The web UI loads its code, fonts and the images of archived videos, channels and playlists from your server. The
download queue is the exception: its thumbnails are the URLs YouTube reported for videos not yet downloaded, so opening
Downloads makes the browser load them from YouTube's image servers. A video's page also loads the Google Cast library
from `www.gstatic.com`, so Cast shows where it works. When someone casts
a video, the browser sends its title, the URLs of its media file, thumbnail and subtitles on your server, and the
playback position to the chosen Cast device. Those URLs carry no credentials, so the device can only load the media
when `DISABLE_STATIC_AUTH` makes every file under `/media/` public to anyone who can reach your server; the server
refuses that setting together with OIDC.

## Support

There is no public issue tracker yet.

## Development

The tool versions are pinned in `.mise.toml`; `mise install` installs them.

- Server (`server/`, Bun, Hono, Drizzle): `bun install`, then `bun run lint`, `bun run typecheck` and
  `bun run test`. After changing the schema in `server/src/shared/db/schema/`, run `bun run db:generate` and
  commit the migration with it.
- Web UI (`frontend/`, React, Vite): `npm ci`, then `npm run lint`, `node --test tests/*.mjs`,
  `npm run check:reachability` and `npm run build`. [The web UI notes](frontend/README.md) cover the dev server.
- Unraid template: `node scripts/test-unraid-template.mjs` checks that it lists exactly the variables the server
  reads.
- Recorded HTTP contract: `bash contract/replay.sh` restores the recorded database and replays the contract against
  the server run from source (pinned Bun, `ffmpeg`, `ffprobe`, the Python requirements and a web UI build). Set
  `REPLAY_SERVER_IMAGE` to a built image and `REPLAY_DOCKER_NETWORK` to the Docker network shared with PostgreSQL to
  replay against the image instead. Both need PostgreSQL and the variables in the script header; see
  `contract/README.md`.


## Licence and attribution

Licensed under GPL-3.0; see [LICENSE](LICENSE).

YouTube Archivar is derived from [TubeArchivist](https://github.com/tubearchivist/tubearchivist) by the TubeArchivist
authors and contributors.
