# Unraid installation

YouTube Archivar installs from Unraid's Community Applications (CA): search for it under Apps, choose Install, check
the three entries, Apply, and open the Web UI. The setup does the rest.

> **Until the CA listing exists:** the template is `unraid/youtube-archivar.xml` in this repository. Copy it to
> `/boot/config/plugins/dockerMan/templates-user/my-YouTube-Archivar.xml`, then choose it under Docker → Add
> Container → Template. Every value containing `UNDECIDED` (image repository, registry page, project and support
> links, template URL, icon) is a placeholder: replace the repository with the image you run before you install. The
> container name `YouTube-Archivar` is a working value; the public name awaits the maintainer's confirmation.

## What you need

- A **PostgreSQL 18 server** the container reaches over the network, for example a PostgreSQL 18 container on the same
  Unraid server.
- Its **administrator login**, for example the `postgres` user and its password. The setup uses it once to create
  YouTube Archivar's own restricted role and database; it is never stored, logged or kept in the Unraid template.

## Install

In Apps, search for YouTube Archivar and choose Install. The form shows four entries:

- **Web UI port** `8000`.
- **Media** (`/videos` in the container), for example `/mnt/user/youtube-archivar/media/`: the videos, one folder per
  channel (`<channel_id>/<video_id>.mp4`).
- **Cache** (`/cache`), for example `/mnt/user/appdata/youtube-archivar/cache/`: the setup's settings
  (`config/setup.json`), thumbnails, artwork, the native backups in `backup/`. Back it up
  separately; database dumps hold no files.
- **Audiobooks** (`/audiobooks`), optional, for example `/mnt/user/youtube-archivar/audiobooks/`: audiobooks made from
  YouTube videos and playlists, one folder per book in the Audiobookshelf layout
  (`<Author>/[<Series>/][Vol <n> - ][<Year> - ]<Title>[ {<Narrator>}]/`). Point an Audiobookshelf book library at the
  same folder. It must be writable by `99:100` like the others (`chown -R 99:100 <folder>`); without a writable folder
  the video archive runs as usual, `/api/health/features/` reports audiobooks unavailable and adding them is refused.

Choose Apply, then open the Web UI. The container always starts; until the setup is done it answers every page with the
setup and every API request with `503`, and the worker does not run.

### Setup

1. **Folders.** The container runs as Unraid's `nobody:users` (`99:100`, the **Extra Parameters** `--user 99:100`), and a
   folder Docker creates on its own belongs to root. The screen shows whether the server can write Media and Cache and,
   for each one it cannot write, the exact command to run in the Unraid terminal, for example
   `chown -R 99:100 /mnt/user/appdata/youtube-archivar/cache/`. Run it, then choose Check again; Continue opens once
   both folders are writable. Channel folders inside Media the server cannot write are named in a warning: downloads
   into them fail until you run the command for Media.
2. **Database.** Enter the PostgreSQL server's host and port and its administrator name and password. The setup checks
   that the server runs PostgreSQL 18, then creates the role `youtube_archivar` (`LOGIN NOSUPERUSER NOCREATEDB
   NOCREATEROLE NOREPLICATION NOBYPASSRLS`) with a generated password, the database `youtube_archivar` it owns and the
   `pg_trgm` extension, then creates the tables as that role. Only the role's connection is stored, in
   `/cache/config/setup.json` (mode `0600`), with a random identifier of this installation that marks the role and
   database it created. The setup never changes a role or a database another installation or anyone else created: it
   takes over only a database that is empty (nothing created after PostgreSQL's own objects: no schema, table,
   function, type, extension, large object, publication or any other object), never a template or PostgreSQL's own
   `postgres`, `template0` and `template1`, and reports anything else instead. Running the step again resets the password of the role it created.
3. **Account.** Choose the first administrator's name and password (at least 8 characters). You land signed in.
4. **Done.** If Media already holds videos in the `<channel_id>/<video_id>.mp4` layout, the setup offers the
   filesystem rescan, which adds them to the library; otherwise it opens Home.

The setup accepts requests only from its own page. It records the address you ran it at as an accepted web address;
add or remove addresses under Settings → System → Web addresses, for example when you add a reverse proxy. This works
on installs configured by environment variables too; their addresses join `APP_HOST`'s. Once the
first administrator exists, the setup endpoints answer `404` and every later start skips the setup.

## Values in the template

Every other entry is optional and under *Show more settings*. Whatever you enter there skips or pre-fills the matching
setup step; empty entries count as not set (Unraid passes every entry, an empty one as an empty value).

- **Database** (`POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` or
  `POSTGRES_PASSWORD_FILE`):
  - Without `POSTGRES_PASSWORD` the setup asks for the database. A host, port, database or role name given here
    pre-fills that screen and names what the setup creates.
  - With `POSTGRES_PASSWORD` the template names the database completely. At each start the setup step signs in as that
    role. When the database exists and has `pg_trgm`, the setup stays closed. It shows only the database screen, with
    the server, role and database from the template, on positive evidence that they were never created: the role signs
    in but its database does not exist, or PostgreSQL refuses the role while the Cache folder is still empty or holds nothing
    but its `config` folder (a first start; any other entry, hidden ones too, counts as an earlier start). It asks once for the administrator login, then creates the role with **the password from the template**
    (printable ASCII, spaces allowed), its database and `pg_trgm`, and stores none of it: the template stays the source.
  - On an install that ran before, a refused role (for example a changed password) or a database without `pg_trgm`
    never reopens the setup: the start fails with the cause in the log, as without the setup, so the first visitor can
    never take over a running installation.
  - A database the template names that does not exist (for example after changing `POSTGRES_DB`) reopens only its
    database screen, even on a finished install. Afterwards the setup ends if that database holds an administrator,
    and asks for the first administrator otherwise.
  - A role you created by hand is used as it is when it signs in with that password and holds no rights beyond signing
    in (no `SUPERUSER`, `CREATEDB`, `CREATEROLE`, `REPLICATION`, `BYPASSRLS` and no membership in a privileged
    role); otherwise the setup refuses it without changing it.
- **Account** (`APP_USERNAME` with `APP_PASSWORD` or `APP_PASSWORD_FILE`): skips the account screen. Each start then
  creates that account as the initial administrator while none exists, as described under
  [Manual install](#manual-install-with-environment-variables). `APP_USERNAME` alone pre-fills the account screen.
- **Web addresses** (`APP_HOST`): addresses accepted besides those the setup records, separated by spaces, for example
  `http://192.168.1.10:8000 https://youtube.example.com`.

The template has no `TZ` entry: Unraid passes its time zone to every container. Without one, or with an unknown zone,
the server runs on UTC and says so once in the log.

With both the database and the account in the template and a usable database, the setup never runs: the container
starts exactly as an install configured by environment variables. It then needs a web address, from `APP_HOST` or one
recorded earlier in `/cache/config/setup.json`; without any the start stops naming `APP_HOST`. The PostgreSQL
administrator login has no template entry on purpose, so Unraid never saves it.

The remaining entries (OIDC, yt-dlp updates, proxies, ports and folders inside the container) have defaults that fit
this image. Folder entries such as `APP_MEDIA_DIR` read the same with or without a trailing slash (`/videos/` is
`/videos`). The template lists every variable the server reads.

## Coming from TubeArchivist

YouTube Archivar indexes the videos TubeArchivist downloaded, but not its database:

1. Install YouTube Archivar as above, with **Media** pointing at TubeArchivist's video folder, for example
   `/mnt/user/youtube/`. It needs its own PostgreSQL 18 database; TubeArchivist's Elasticsearch is not used.
2. TubeArchivist ran as root, so the folder and its channel folders usually belong to root. The setup's folder screen
   shows the `chown -R 99:100 …` command for the folder; run it in the Unraid terminal and check again.
3. Finish the setup. Its last screen finds the existing `<channel_id>/<video_id>.mp4` files and offers the filesystem
   rescan; start it there, or later under Settings → System → Library.

Watch history, playlists and settings from TubeArchivist do not carry over.

## Manual install with environment variables

Production installs and scripted setups can skip the web setup by naming everything in the environment (in Unraid:
the entries under *Show more settings*). Once, as the database administrator, create the restricted application role,
its database and the `pg_trgm` extension (the same steps as `docker_assets/postgres-init/10-app-role.sh` in local
development):

```sql
CREATE ROLE app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD 'choose-a-password';
CREATE DATABASE youtube_archivar OWNER app;
\connect youtube_archivar
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

Then set `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `APP_USERNAME`,
`APP_PASSWORD` and `APP_HOST`. The role must own the database: the startup step creates the tables and pg-boss's
`pgboss` schema as this role, and the [offline restore](postgresql-backup.md) needs ownership too. The startup step only
checks that `pg_trgm` is installed and refuses the database without it. Native backups leave `pg_trgm` out, so a
restore target needs it preinstalled the same way.

To read `APP_PASSWORD`, `POSTGRES_PASSWORD` or `APP_OIDC_CLIENT_SECRET` from a mounted file, leave the plain entry empty
and set the `_FILE` entry to the file's container path; a non-empty plain entry wins, and a `_FILE` entry naming no
readable file stops the start. `DISABLE_STATIC_AUTH` makes media public for any non-empty value, `false` included; leave
it empty.

At each start the container runs the startup step before the web server and worker. It waits up to 120 seconds for
PostgreSQL, applies the migrations as the application role, creates the cache folders and then handles the
`APP_USERNAME` account:

- Without `APP_OIDC_ISSUER`: while no initial administrator (database flag `is_superuser`) exists, it creates
  `APP_USERNAME` as the initial administrator with `APP_PASSWORD`; it refuses to start when that name already belongs
  to an account that is not an initial administrator. Once an initial administrator exists it changes nothing, so a
  later `APP_USERNAME` or `APP_PASSWORD` creates and changes no account.
- With `APP_OIDC_ISSUER`: the account named `APP_USERNAME` must be the password fallback. When it does not exist, the
  step creates it as an initial administrator with `APP_PASSWORD`, even when other administrators exist. When it exists
  it must be an administrator with a password and no provider identity; otherwise the container refuses to start.
- With `APP_OIDC_ISSUER` and an empty `APP_USERNAME`, no account is created.

Changing `APP_PASSWORD` later does not change the administrator's password. To reset a forgotten password run
`bun src/index.ts change-password <username> <new password>` in `/app/server` inside the container (Unraid: the
container's Console); this works for accounts the web setup created too.

The container log shows each step; a refused database or an invalid variable stops the container with a message naming
the cause. Folders the server cannot write do not stop it: the log names them with the `chown` command to run.

## OIDC (optional)

OIDC sign-in is off while `APP_OIDC_ISSUER` is empty. To turn it on, register a confidential authorization-code client
at your provider and set `APP_OIDC_ISSUER`, `APP_OIDC_CLIENT_ID`, `APP_OIDC_CLIENT_SECRET` (or its `_FILE` variant) and
`APP_OIDC_REDIRECT_URI` (`https://youtube.example.com/api/user/oidc/callback/` for your host), and optionally
`APP_OIDC_ADMIN_GROUP`. OIDC requires HTTPS: serve the application through a reverse proxy and add the proxy's address
to `FORWARDED_ALLOW_IPS` so its `X-Forwarded-Proto` counts. `DISABLE_STATIC_AUTH` cannot be combined with OIDC.

With OIDC, the `APP_USERNAME` administrator is the only password account, the fallback while the provider is down; leave
`APP_USERNAME` empty to run without one. Provider requirements, the administrator group and emergency access are in
[OIDC sign-in](oidc.md).

## Updates and backups

Each start applies new migrations. Take a native backup (Settings → System → Database backups) before updating the
image, and keep the previous image to roll back; a rollback does not undo migrations, see
[PostgreSQL backups](postgresql-backup.md). Keep `/cache/config/setup.json` with the Cache folder: it holds the
database connection the setup created.
