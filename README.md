# Mediatheka

**Your personal media archive.**

<img src="frontend/public/favicon/logo.svg" width="64" height="64" alt="">

Mediatheka is a self-hosted YouTube library. It archives single videos, subscribes to channels and playlists,
and lets you search and watch the saved media in your browser; every account keeps its own watch history and followed
channels.

## Requirements

- A container runtime such as Docker that runs `linux/amd64` images.
- A PostgreSQL 18 server reachable over the network, and its administrator login for the setup at the first start.
  The setup creates a restricted role (`NOSUPERUSER NOCREATEDB NOCREATEROLE`), the database it owns and the `pg_trgm`
  extension; the administrator password is used once and never stored.
- Two persistent folders: media at `/videos` and cache at `/cache` inside the container, plus an optional third,
  `/audiobooks`, for audiobooks made from YouTube videos and playlists in the Audiobookshelf layout. Without a
  writable `/audiobooks` the archive runs as usual and audiobooks show as unavailable.

## Install

1. Pull the [latest release](https://github.com/Mediatheka/Mediatheka/releases/latest):

   ```sh
   docker pull ghcr.io/mediatheka/mediatheka:latest
   ```

   To build from a checkout instead, run
   `docker build --platform linux/amd64 -f Dockerfile.server -t mediatheka .` and use `mediatheka` as the image name in step 2.

2. Start the container with its folders:

   ```sh
   docker run -d --name mediatheka --platform linux/amd64 --user 1000:1000 -p 8000:8000 \
     -v /srv/mediatheka/media/:/videos \
     -v /srv/mediatheka/cache/:/cache \
     -v /srv/mediatheka/audiobooks/:/audiobooks \
     ghcr.io/mediatheka/mediatheka:latest
   ```

3. Open `http://<server>:8000/`. The setup walks through three screens:
   - **Folders**: whether the server can write `/videos` and `/cache`, with the exact `chown` command for a folder it
     cannot write.
   - **Database**: the PostgreSQL 18 host, port and administrator login. The setup creates the role `mediatheka`
     with a generated password, its database and `pg_trgm`, migrates it and stores the connection in
     `/cache/config/setup.json` (mode `0600`).
   - **Account**: the first administrator. You land signed in; if `/videos` already holds `<channel_id>/<video_id>.mp4`
     files, for example from TubeArchivist, the last screen offers the filesystem rescan.

Until the setup is done the container answers every page with the setup and every API request with `503`, and the
worker does not run. The setup accepts requests from its own page only and records the address it ran at; add more
addresses under Settings → System → Web addresses.

Environment variables still work and take precedence: each value the setup asks for can come from the environment,
which skips or pre-fills that screen. With the database (`POSTGRES_*` including `POSTGRES_PASSWORD`), the account
(`APP_USERNAME` and `APP_PASSWORD`) and `APP_HOST` set and the database ready, the setup never runs, as for every
install before it. When `POSTGRES_PASSWORD` names a role whose database does not exist yet, or a role PostgreSQL refuses on a first start (a `/cache` that is empty or holds only `config/`), the setup asks only for the administrator login and creates the role with that password; on an install that ran before, a refused role or a missing `pg_trgm` stops the start as without the setup. To prepare the database by hand instead:

```sql
CREATE ROLE app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD 'choose-a-password';
CREATE DATABASE mediatheka OWNER app;
\connect mediatheka
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

```sh
docker run -d --name mediatheka --platform linux/amd64 --user 1000:1000 -p 8000:8000 \
  -v /srv/mediatheka/media/:/videos \
  -v /srv/mediatheka/cache/:/cache \
  -v /srv/mediatheka/audiobooks/:/audiobooks \
  -e APP_HOST=http://mediatheka.example.com:8000 \
  -e APP_USERNAME=admin -e APP_PASSWORD=choose-a-password \
  -e POSTGRES_HOST=db.example.com -e POSTGRES_PASSWORD=choose-a-password \
  -e TZ=Europe/Berlin \
  mediatheka
```

To serve it through HTTPS instead, put a reverse proxy in front of port 8000, set `APP_HOST` to the HTTPS address
(for example `https://youtube.example.com`) and add the proxy's address to `FORWARDED_ALLOW_IPS`. Single sign-on
requires HTTPS.

At every start after the setup the container waits up to 120 seconds for PostgreSQL, applies the database migrations
and then starts the web server and the background worker. The container log names the cause when a start fails.

To try it locally, run `docker compose up --build` in this repository and open `http://localhost:8000`. The
development Compose file brings its own PostgreSQL 18 with a restricted role and example credentials; use it for local
testing only.

On Unraid, use the template in `unraid/mediatheka.xml`; [Unraid installation](docs/unraid.md) explains it.

## Configure

The setup covers the database, the first administrator and the accepted web addresses. These environment variables are
optional; each one the setup asks for skips or pre-fills its screen, and an empty value counts as not set:

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_HOST` | (set by the setup) | Origins you open in the browser, separated by spaces, accepted besides those the setup records. Requests to host names other than these, `localhost` and `mediatheka` fail the host and CSRF checks. Required when the environment gives both the database and the account and no address is recorded in `/cache/config/setup.json`. |
| `APP_USERNAME`, `APP_PASSWORD` | (asked by the setup) | The initial administrator account; both skip the account screen. `APP_USERNAME` is optional with OIDC. |
| `POSTGRES_HOST` | `postgres` | Host name or address of the PostgreSQL server. |
| `POSTGRES_PORT` | `5432` | Port of the PostgreSQL server. |
| `POSTGRES_DB` | `mediatheka` | Database owned by the application role. |
| `POSTGRES_USER` | `app` | The restricted application role. |
| `POSTGRES_PASSWORD` | (generated by the setup) | Password of the application role. With it the environment names the database and the setup skips its database screen, or creates that role with this password when it is missing. |
| `TZ` | `UTC` | IANA time zone of schedules and upload dates. Missing, empty or unknown: UTC, with one warning in the log. |
| `FORWARDED_ALLOW_IPS` | `127.0.0.1` | Reverse proxies whose `X-Forwarded-Proto` header the server trusts. |

`APP_PASSWORD`, `POSTGRES_PASSWORD` and `APP_OIDC_CLIENT_SECRET` can also be read from a file named by the same
variable with `_FILE` appended; a non-empty plain value takes precedence, an empty one counts as not set. The template
`unraid/mediatheka.xml` describes every variable the server reads. Single sign-on through an OIDC provider is optional; [OIDC sign-in](docs/oidc.md)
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

### Upgrading from YouTube Archivar

Back up PostgreSQL and the cache first. Stop the old container before starting Mediatheka.
Keep the same media, cache and audiobook mounts, file ownership, browser origin and database.
Keep the original folder names. If a reverse proxy used the old container name, update its upstream to `mediatheka:8000` or retain the old network alias.

- Web setup reads the existing connection from `/cache/config/setup.json`.
- For environment-based installs, set `POSTGRES_DB` to the existing database name.
  If you previously left it blank, explicitly set `POSTGRES_DB=youtube_archivar`.
  Preserve the existing `POSTGRES_USER` and password.
- Retain the hidden `.youtube-archivar` folder in the audiobook library. It identifies the library
  and holds unfinished work. Keep the existing Compose project name when reusing named volumes.

### Updating Mediatheka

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


## Development and releases

Development happens on [GitHub](https://github.com/Mediatheka/Mediatheka).
Open pull requests against `main`. GitHub Actions checks the web UI, tests the server against PostgreSQL 18
and replays the recorded HTTP contract against the Linux AMD64 image. Pull requests cannot publish images.

After these checks pass on `main`, the publisher uploads the tested image to
`ghcr.io/mediatheka/mediatheka` with a unique build tag and the moving `edge` tag.
Use `edge` only for testing. The [Release workflow](.github/workflows/release.yml) takes the tested
`sha256:` digest and a UTC release tag (`vYYYY.MM.DD` or `vYYYY.MM.DD.N`). It verifies that the image
matches both the successful build and the current tip of `main`, then promotes the same digest to the
release tag and `latest` without rebuilding. Publishing an image does not update running installations.

## Licence and attribution

Licensed under GPL-3.0; see [LICENSE](LICENSE).

Mediatheka is derived from [TubeArchivist](https://github.com/tubearchivist/tubearchivist) by the TubeArchivist
authors and contributors.
