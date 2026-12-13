# Firefox background writes

The extension uses the default Firefox profile session with the saved host permission. It sends credentials, rejects redirects and uses no-store for all requests. Opening a sign-in page remains an explicit user action.

1. Read `GET /api/user/account/?extension=firefox`. Validate the displayed account ID and permissions. A valid account response with no `firefox_writes` field identifies older servers that need the first-party tab. Version 1 enables the following exchange. Stop on any other version or error.
2. Send an empty `POST /api/user/firefox-proof/` with `X-YTA-Account` set to the expected decimal user ID and `X-YTA-Operation` set to the method, a space and the exact application path, for example `POST /api/user/logout/`. Omit any reverse proxy prefix. Firefox supplies its installation-specific extension Origin.
3. Recheck the local destination and any transfer consent. Send the original operation once with the returned JSON field `proof` in `X-YTA-Proof`. Keep it in memory only. Never log the headers, cache the result, put proof in a URL or retry via a tab after failure.

The server requires a live session at both steps. It accepts a Firefox extension origin with the non-simple request headers only for the proof exchange. A browser origin identifies an installation context, not a signed add-on. The trust boundary is Firefox's user-granted host access. No cross-origin web access is granted. Normal website requests retain the existing CSRF checks.

The server stores only a digest bound to session, account, origin, method and path. Consumption atomically deletes the matching unexpired row before the action runs. Proof expires after 30 seconds. Later issuance clears expired rows. Normal route authorization still applies.

| Method | Path | Access |
| --- | --- | --- |
| POST, DELETE | `/api/channel/<channel ID>/follow/` | Signed in |
| POST | `/api/channel/request/`, `/api/user/logout/` | Signed in |
| POST | `/api/channel/`, `/api/download/` | Administrator |
| PUT | `/api/appsettings/cookie/` | Administrator with separate extension consent |
