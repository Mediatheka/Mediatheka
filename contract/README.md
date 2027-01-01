# HTTP contract

The recorded HTTP contract of the server: the answers the Django backend gave before the rewrite, which the server must keep giving. Accepted differences belong in one allowlist (#103).

## Files

- `routes.json` lists every route Django resolved: path, the Django pattern and view it came from, methods, auth mode, accepted credentials, recorded status codes and consumers. Routes added since have no `django` entry and say so in their `note`.
- `cases/*.json` holds the requests and their recorded responses: status, compared headers, the JSON body, or the SHA-256 and length of other bodies. Files run in name order and cases in file order; later cases rely on the state earlier ones leave.
- `allowlist.json` lists the accepted differences, each with its reason and the recorded decision behind it (see Allowlist).
- `seed/django.sql` is the seeded database: a plain `pg_dump` of the Django schema at v2026.12.07.1 after `migrate`, Django's startup (administrator `ci` from `APP_USERNAME`/`APP_PASSWORD`, default settings and schedules) and the contract seed. The server converts it with its own startup step, as it converted production. `seed/install-media.sh` writes the matching media and artwork files. The seed leaves nothing due for the worker, which dispatches due channel checks and schedules every minute: anything due would change the answers depending on when a replay crosses a minute boundary.
- `run.mjs` replays the cases against a base URL and fails on any difference the allowlist does not accept; `replay.sh` prepares the database and the server and runs it.
- `lib.mjs` holds the replay; `run.test.mjs` proves it.

## Auth modes

- `public`: no credentials.
- `account`: any signed-in account.
- `admin`: staff accounts or members of the `admin` group.

`credentials` names what the route accepts: `session` (cookie, CSRF on unsafe methods), `token` (`Authorization: Token <key>`), `basic`, `extension` (`Authorization: Extension <key>`, a browser extension's own key; `server/src/shared/middleware/extension-key.ts` holds the complete list of routes it opens and refuses it everywhere else). Media routes become public when `DISABLE_STATIC_AUTH` is set.

## Consumers

`web` cites `frontend/` in this repository. `firefox` and `jellyfin` cite the add-on sources at the commits named in `routes.json`. Each citation is `file:line` of the call. A method without consumers is unused by all three clients; infrastructure routes say so in their `note`.

## Replay

`contract/replay.sh` is the one command. As the bootstrap administrator it creates a fresh database `disposable_replay_server` (`REPLAY_DB_PREFIX` changes the prefix) holding `seed/django.sql`, lets the server convert it, installs the media and runs `run.mjs`. The script header lists its variables. From source it needs the Bun that `.mise.toml` pins, `ffmpeg` and `ffprobe`, a `python` with `docker_assets/server-requirements.txt` and the web UI build in `frontend/dist` (`npm run --prefix frontend build`):

```fish
env POSTGRES_HOST=localhost POSTGRES_PORT=5432 POSTGRES_USER=app POSTGRES_PASSWORD=… PG_ADMIN_USER=… PG_ADMIN_PASSWORD=… PG_ADMIN_DB=postgres bash contract/replay.sh
```

With `REPLAY_SERVER_IMAGE` and `REPLAY_DOCKER_NETWORK` it replays the image instead: the container joins the network as `mediatheka`, one of the server's allowed hosts, converts the database with its own startup and serves on port 8000 (tmpfs volumes, no bind mounts). CI runs it so against the candidate image. A replay changes the database, so every run starts from a fresh copy.

`run.mjs --only <prefix>` (repeatable) runs matching cases without checking statuses. The seed accounts are test-only: the administrator `ci` with password `ci-test-only`, `viewer` with password `viewer-contract-only`, and the API tokens in the seed. Printed differences are bounded and fields named like credentials are masked.

## Allowlist

`allowlist.json` entries match `METHOD /path` from `routes.json` (a trailing `*` matches a path prefix, method `*` every method) and name their reason and the recorded decision behind them. `dropped` routes are not replayed; their cases keep Django's answers as history. `ignore` pointers are skipped like a case's `ignore`, and the arrays at `unordered` pointers into `/json` are compared in any order (both answers are sorted there first). An entry without reason or decision, or one that matches no route, stops the replay before any request.

## Recording

After a deliberate API change, record the new answers against the server and review the diff:

1. Run `replay.sh --only <prefix>` for the changed cases with `--record` added; this rewrites their `expect`. Without `--only`, `--record` rewrites every replayed case and the statuses in `routes.json`.
2. Fields that differ between two runs, such as timestamps of the run itself, go into the case's `ignore` list: replay again with `--learn`.
3. Replay without flags; commit the reviewed cases with the change.

`ignore` takes JSON Pointers into the compared view (`/status`, `/headers/<name>`, `/json/...`); `*` matches one key or index. Cases with `compareBody: false` compare status and headers only, for bodies that depend on the build such as the SPA index.
