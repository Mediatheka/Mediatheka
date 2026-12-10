# Unraid installation

The Unraid template is `unraid/youtube-archivar.xml`. It is not published in Community Applications yet. Every value
containing `UNDECIDED` (image repository, registry page, project and support links, template URL, icon) is a
placeholder: replace the repository with the image you run before you install. The container name
`YouTube-Archivar` is a working value; the public name awaits the maintainer's confirmation.

## PostgreSQL 18

YouTube Archivar needs a PostgreSQL 18 server that it reaches over the network, for example a PostgreSQL 18 container
on the same Unraid server. The application never uses the database administrator's credentials. Once, as the database
administrator, create the restricted application role, its database and the `pg_trgm` extension (the same steps as
`docker_assets/postgres-init/10-app-role.sh` in local development):

```sql
CREATE ROLE app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD 'choose-a-password';
CREATE DATABASE youtube_archivar OWNER app;
\connect youtube_archivar
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

The role must own the database: the startup step creates the tables and pg-boss's `pgboss` schema as this role, and
the [offline restore](postgresql-backup.md) needs ownership too. The startup step only checks that `pg_trgm` is installed
in the database and refuses the database without it; it never creates the extension, so the administrator installs it
beforehand. Native backups leave `pg_trgm` out, so a restore
target needs it preinstalled the same way.

## Container

Without a CA listing, copy the template to `/boot/config/plugins/dockerMan/templates-user/my-YouTube-Archivar.xml`,
then choose it under Docker → Add Container → Template.

- **Web UI port** `8000`, **Media** `/youtube` and **Cache** `/cache` are the image's port and volumes. Media holds
  `<channel_id>/<video_id>.mp4`; an existing folder in that layout is indexed by the filesystem rescan. Cache holds
  thumbnails, the native backups in `/cache/backup`; back it up separately, database dumps
  hold no files.
- **Extra Parameters** `--user 99:100` runs the container as Unraid's `nobody:users` instead of root. Both host
  folders must exist and be writable by `99:100` before the first start, for example
  `chown -R 99:100 /mnt/user/appdata/youtube-archivar/cache`; a folder Docker creates on its own belongs to root. The
  startup step checks this: a Media or Cache folder it cannot write stops the start with the `chown` command to run, and
  channel folders inside Media it cannot write are named in one warning in the log.
- **APP_HOST**: the origin you open in the browser, for example `http://192.168.1.10:8000` or
  `https://youtube.example.com`; separate several with spaces. The server adds these hosts and origins to its built-in
  ones (hosts `localhost` and `youtube-archivar`, origins `http://localhost` and `http://youtube-archivar`); requests to
  any other host name fail the host and CSRF checks.
- **APP_USERNAME** and **APP_PASSWORD**: the administrator account and the password it gets when the startup step
  creates it (see below).
- **POSTGRES_HOST**, **POSTGRES_PORT**, **POSTGRES_DB**, **POSTGRES_USER**, **POSTGRES_PASSWORD**: the server, database
  and application role from above.
- **TZ**: your IANA time zone. Unraid passes its own time zone, but this entry replaces it.

The other entries are under *Show more settings*; their defaults fit this image. The template lists every variable the
server reads.

### Empty entries

Unraid passes every entry, an empty one as an empty value instead of leaving it unset. For this server:

- An empty secret entry counts as not set. To read `APP_PASSWORD`, `POSTGRES_PASSWORD` or `APP_OIDC_CLIENT_SECRET`
  from a mounted file, leave the plain entry empty and set the `_FILE` entry to the file's container path; a non-empty
  plain entry wins over its `_FILE` variant. `APP_PASSWORD` or `POSTGRES_PASSWORD` empty both ways, or a `_FILE`
  entry naming no readable file, stops the start with a message naming the variable.
- An empty `POSTGRES_HOST` counts as not set and means `postgres`.
- `DISABLE_STATIC_AUTH` makes media public for any non-empty value, `false` included. Leave it empty.
- `TZ`, the ports and the folder entries must not be empty.

## First start and sign-in

At each start the container runs the startup step before the web server and worker. It waits up to 120 seconds for
PostgreSQL, applies the migrations as the application role, creates the cache folders and then handles the `APP_USERNAME` account:

- Without `APP_OIDC_ISSUER`: while no initial administrator (database flag `is_superuser`) exists, it creates
  `APP_USERNAME` as the initial administrator with `APP_PASSWORD`; it refuses to start when that name already belongs
  to an account that is not an initial administrator. Once an initial administrator exists it changes nothing, so a later `APP_USERNAME` or `APP_PASSWORD` creates and changes no account.
- With `APP_OIDC_ISSUER`: the account named `APP_USERNAME` must be the password fallback. When it does not exist, the
  step creates it as an initial administrator with `APP_PASSWORD`, even when other administrators exist. When it exists it must be an
  administrator with a password and no provider identity; otherwise (not an administrator, no password, or an account
  that signs in through OIDC) the container refuses to start. Changing `APP_USERNAME` therefore creates another
  administrator; earlier password accounts stay, but only `APP_USERNAME` may sign in with a password.
- With `APP_OIDC_ISSUER` and no `APP_USERNAME` entry, no account is created.

The container log shows each step; a refused database or an invalid variable stops the container with a message naming
the cause.

Open the web UI and sign in with `APP_USERNAME` and `APP_PASSWORD`.
`APP_PASSWORD` stays required at every start, but changing it later does not change the administrator's password; to
reset a forgotten password run `bun src/index.ts change-password <APP_USERNAME> <new password>` in `/app/server` inside
the container (Unraid: the container's Console).

## Coming from TubeArchivist

YouTube Archivar indexes the videos TubeArchivist downloaded, but not its database:

1. Create a new YouTube Archivar container with its own PostgreSQL 18 database, as above.
2. Mount TubeArchivist's video folder at **Media** `/youtube`.
3. Give the folder and its channel folders to `99:100`: TubeArchivist ran as root, so they usually belong to root. Run
   `chown -R 99:100 /mnt/user/youtube` on the host, with your video folder's path.
4. Start the container, sign in and run Rescan filesystem (Settings → System → Library). It indexes every
   `<channel_id>/<video_id>.mp4` file.

Watch history, playlists and settings from TubeArchivist do not carry over.

## OIDC (optional)

OIDC sign-in is off while `APP_OIDC_ISSUER` is empty. To turn it on, register a confidential authorization-code client
at your provider and set `APP_OIDC_ISSUER`, `APP_OIDC_CLIENT_ID`, `APP_OIDC_CLIENT_SECRET` (or its `_FILE` variant) and
`APP_OIDC_REDIRECT_URI` (`https://youtube.example.com/api/user/oidc/callback/` for your host), and optionally
`APP_OIDC_ADMIN_GROUP`. OIDC requires HTTPS: serve the application through a reverse proxy and add the proxy's address
to `FORWARDED_ALLOW_IPS` so its `X-Forwarded-Proto` counts. `DISABLE_STATIC_AUTH` cannot be combined with OIDC.

With OIDC, the `APP_USERNAME` administrator is the only password account, the fallback while the provider is down. To
run without any password account, remove the `APP_USERNAME` entry from the container; an empty entry still names an
account. Provider requirements, the administrator group and emergency access are in [OIDC sign-in](oidc.md).

## Updates and backups

Each start applies new migrations. Take a native backup (Settings → System → Database backups) before updating the image, and keep the
previous image to roll back; a rollback does not undo migrations, see [PostgreSQL backups](postgresql-backup.md).
