# HTTP contract

The recorded answers of the Django backend, the reference for the backend rewrite. Each later backend must give the same answers; accepted differences belong in one allowlist (#103).

## Files

- `routes.json` lists every route Django resolves: path, methods, auth mode, accepted credentials, recorded status codes and consumers. `backend/common/tests/test_contract_routes.py` fails when Django gains or loses a route that is not listed here.
- `cases/*.json` holds the requests and their recorded responses: status, compared headers, the JSON body, or the SHA-256 and length of other bodies. Files run in name order and cases in file order; later cases rely on the state earlier ones leave.
- `seed/seed.sql` seeds a freshly migrated database; `seed/install-media.sh` writes the matching media and artwork files.
- `run.mjs` replays the cases against any base URL and fails on any difference.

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
