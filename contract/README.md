# HTTP contract

The recorded answers of the Django backend, the reference for the backend rewrite. Each later backend must give the same answers; accepted differences belong in one allowlist (#103).

## Files

- `routes.json` lists every route Django resolves: path, methods, auth mode, accepted credentials, recorded status codes and consumers. `backend/common/tests/test_contract_routes.py` fails when Django gains or loses a route that is not listed here.
- `cases/*.json` holds the requests and their recorded responses: status, compared headers, the JSON body, or the SHA-256 and length of other bodies. Files run in name order and cases in file order; later cases rely on the state earlier ones leave.
- `seed/seed.sql` seeds a freshly migrated database; `seed/install-media.sh` writes the matching media and artwork files. The seed leaves nothing due for Django's worker, which dispatches due channel checks and schedules every minute: anything due would change the answers depending on when a replay crosses a minute boundary.
- `run.mjs` replays the cases against any base URL and fails on any difference.
- `parity.mjs`, `parity.sh` and `parity/` compare Django with the new server (see Parity).
- `lib.mjs` holds the replay both runners share.

## Auth modes

- `public`: no credentials.
- `account`: any signed-in account.
- `admin`: staff accounts or members of the `admin` group.

`credentials` names what the route accepts: `session` (cookie, CSRF on unsafe methods), `token` (`Authorization: Token <key>`), `basic`. Media routes become public when `DISABLE_STATIC_AUTH` is set.

## Consumers

`web` cites `frontend/` in this repository. `firefox` and `jellyfin` cite the add-on sources at the commits named in `routes.json`. Each citation is `file:line` of the call. A method without consumers is unused by all three clients; infrastructure routes say so in their `note`.

## Replay

1. Start the backend on an empty database with `APP_USERNAME=ci` and `APP_PASSWORD=ci-test-only` (or set `CONTRACT_ADMIN_USER` and `CONTRACT_ADMIN_PASSWORD`), `TZ=UTC`, and wait until it has migrated.
2. Apply the seed as the application role and install the media:

	```bash
	psql -h <host> -U <app-role> -d <database> -v ON_ERROR_STOP=1 -f contract/seed/seed.sql
	contract/seed/install-media.sh <media-dir> <cache-dir>
	```

3. Replay: `node contract/run.mjs --base-url http://localhost:8000`

A replay changes the database, so reseed before the next one.

The seed accounts are test-only: the administrator from `APP_USERNAME`, `viewer` with password `viewer-contract-only`, and the API tokens in `seed.sql`.

## Recording

Only the Django backend records. After a deliberate API change:

1. Reseed and run `node contract/run.mjs --base-url <url> --record`. This rewrites every `expect` and the statuses in `routes.json`.
2. Reseed and run with `--learn`. Fields that differ between two runs, such as timestamps of the run itself, are added to the case's `ignore` list.
3. Reseed and replay; review the diff before committing.

`ignore` takes JSON Pointers into the compared view (`/status`, `/headers/<name>`, `/json/...`); `*` matches one key or index. Cases with `compareBody: false` compare status and headers only, for bodies that depend on the build such as the SPA index, Django admin pages and the OpenAPI document. `--only <prefix>` runs matching cases without checking statuses.

## Parity

Parity means the same request on the same seeded database gets the same status, compared headers and body from Django and from the new server (`server/`), apart from the accepted differences.

- `parity/ported.json` lists the contract routes (`METHOD /path` from `routes.json`) the new server has ported. Add a route in the change that ports it.
- `parity/allowlist.json` lists the accepted differences, each with its reason and the recorded decision behind it: `dropped` routes are not compared, `ignore` pointers are skipped like a case's `ignore`, and the arrays at `unordered` pointers into `/json` are compared in any order (both answers are sorted there first). An entry without reason or decision, or one that matches no route, is rejected.

`parity.mjs --django-url <url> --server-url <url>` replays every case against both backends in file order and prints one line per route: `equal`, `DIFFERENT`, `not yet ported` (with how many of its cases already match) or `dropped`, then the count of ported routes out of all contract routes. It fails when a ported route differs or when Django cannot answer a case. Each difference prints its pointer with both values; for a differing array length it also prints the items only one backend returned. Printed values are bounded and fields named like credentials are masked. `--verbose` prints the differences of routes not yet ported; `--only <prefix>` (repeatable) limits the cases.

`parity.sh` is the one command: it creates a fresh database per backend (`parity_django`, `parity_server`) as the bootstrap administrator, starts Django from `PARITY_DJANGO_IMAGE` and seeds its database and media, starts the new server from source with the Bun that `.mise.toml` pins, with the web UI build and collectstatic output copied from the Django image into its `APP_APP_DIR` (`static/`, `staticfiles/`), and runs `parity.mjs`. The script header lists its variables. It needs Docker for Django. The new server's database is a copy of Django's seeded database (`pg_dump` and `pg_restore` as the application role), converted by the new server's own startup step `bun src/index.ts migrate` (#104) before it starts.

`node --test contract/parity.test.mjs` (Bun on `PATH`, `bun install` done in `server/`) proves the harness: it starts the real new server, breaks a ported route through a proxy and expects the run to fail.
