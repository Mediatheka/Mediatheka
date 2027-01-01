# OIDC sign-in

Single sign-on through an OIDC provider is optional. Without `APP_OIDC_ISSUER` every account signs in with its
password. With it, accounts sign in through your provider, and the `APP_USERNAME`
administrator is the only password account: the fallback while the provider is down.

- The startup step `bun src/index.ts migrate` handles the `APP_USERNAME` account. Without OIDC it creates it as the
  initial administrator (database flag `is_superuser`) only while no such administrator exists. With OIDC it creates
  it whenever no account of that name exists, even when other administrators exist. `APP_USERNAME` is optional with
  OIDC; without it no password account exists.
- `POST /api/user/login/` accepts only `APP_USERNAME` and its password. Every other attempt (other names, a wrong
  password, a malformed body) answers 403 `{"error": "Password login disabled"}`, so the answer never tells which
  name is the fallback. Without `APP_USERNAME` every attempt answers 403.
- `auth-options` reports `local_login_enabled: true` while `APP_USERNAME` is set, so the sign-in page shows the
  single sign-on button and the password form; it still tries a silent sign-in through the provider first.
- `APP_PASSWORD` stays required at every start. It is the password the startup step gives the `APP_USERNAME`
  administrator when it creates that account; changing it later changes neither that password nor any session.
- API token authentication is unchanged.

Administrators who sign in through the provider come only from `APP_OIDC_ADMIN_GROUP`. Accounts that sign in
through the provider have no password and get the administrator flag `is_staff` only, never `is_superuser`.

## Set up the provider

1. Register one confidential authorization-code client at your provider with the exact callback
   `https://<your host>/api/user/oidc/callback/`, the scopes `openid profile email` and S256 PKCE. Limit access to
   the client to the accounts that should use Mediatheka, for example through a dedicated group.
2. Make the ID token carry a `groups` claim with the account's group names if you want administrators from the
   provider. Authentik's `profile` scope mapping already emits it, so no extra scope is requested.
3. Serve Mediatheka through HTTPS: OIDC marks the session and CSRF cookies Secure. Behind a reverse proxy, add
   the proxy's address to `FORWARDED_ALLOW_IPS` so its `X-Forwarded-Proto` header counts.
4. Set the variables below and restart the container.

| Variable | Value |
| --- | --- |
| `APP_OIDC_ISSUER` | Exact issuer from the provider's discovery document; no guessed slug or origin |
| `APP_OIDC_CLIENT_ID` | The client ID, for example `example-client` |
| `APP_OIDC_CLIENT_SECRET_FILE` | A mounted file holding the client secret |
| `APP_OIDC_CLIENT_SECRET` | Optional alternative to the file; takes precedence over `_FILE` |
| `APP_OIDC_REDIRECT_URI` | The registered callback, for example `https://example.com/api/user/oidc/callback/` |
| `APP_OIDC_ADMIN_GROUP` | Optional provider group whose members become administrators; empty means no administrators from the provider |

Without an issuer OIDC is off and the OIDC routes answer 404. A partial configuration cannot authenticate: every
sign-in redirects to `/login/?oidc_error=1`. The issuer, the discovered endpoints and the callback require HTTPS, and
the callback path must match exactly. The discovered authorization, token and JWKS endpoints must share the issuer's
origin, and the issuer in the metadata must match the configured one exactly. The signing algorithm is RS256.
Provider requests time out after 10 seconds and reject redirects. Client secrets never appear in the application
settings or in the public `auth-options` answer.

The server logs no request lines, so authorization codes and state stay out of its logs; a failed sign-in logs only
`OIDC authentication failed`. Configure your proxy's access log to omit the callback's query string, which carries
the authorization code, and check it before you go live.

No `offline_access` scope is requested and no refresh token is stored; provider tokens stay transient. The identity
key is `(issuer, subject)`; names and e-mail addresses never link accounts.

## Emergency access

When the provider is down or no account in the administrator group can sign in:

1. Sign in on the sign-in page with `APP_USERNAME` and `APP_PASSWORD`.
2. Forgotten password: in the server directory of the container run
   `bun src/index.ts change-password <APP_USERNAME> <new password>`. It sets the password and ends that account's
   sessions and extension keys. It refuses an unknown name and lists the existing ones.
3. No `APP_USERNAME` account yet (for example a server converted from a Django database with OIDC): set
   `APP_USERNAME` and restart; the startup step creates it as an initial administrator even when other administrators
   exist. Only the exact `APP_USERNAME` account is the fallback, and only while it is an administrator with a
   password and no provider identity; startup refuses an `APP_USERNAME` that names any other account, and a demoted
   administrator can no longer sign in with its password.
4. Make an existing OIDC account an administrator until its next sign-in (the group claim resets it, so fix its
   group at the provider too), as the application role:
   `UPDATE app_user SET is_staff = true WHERE username = 'oidc-…';`

## Routes

- `GET /api/user/auth-options/`: the enabled sign-in modes and the sign-in URL, nothing secret.
- `GET /api/user/oidc/login/?next=/relative/path`: starts a sign-in. `prompt=none` (only this value) asks the
  provider silently; a provider answer without a session returns to `/login/?oidc_silent=1`, every other failure to
  `/login/?oidc_error=1`.
- `GET /api/user/oidc/callback/`: the registered callback. One sign-in per browser (starting again drops the earlier
  one), state bound to the browser by signed cookies, a five-minute deadline, exactly one callback per state reaches
  the code exchange, nonce and S256 PKCE.
- `POST /api/user/logout/`: CSRF-protected sign-out of the local session. For an account that signs in through the
  provider it answers 200 with `logout_url`, the provider's end-session URL (same origin as the issuer, HTTPS, no
  `id_token_hint` because tokens are not stored); otherwise 204.

Signing out always ends the local session. For an account that signs in through the provider, the server also returns
the provider's end-session URL when the provider's discovery document lists one, and the web UI then navigates there so
the provider can end its session too. Without that URL, or for password accounts, the web UI returns to the sign-in page
and only the local session ends; an existing provider session can then sign in again without a password prompt. Other
applications at the provider are not signed out by Mediatheka. No provider sign-out callback is needed.

## Accounts

The identity key `(issuer, subject)` is stored as provider ID `oidc-` plus the first 16 hex digits of the SHA-256
of the issuer, with the subject as account ID; the conversion from a Django database writes migrated identities
the same way, so existing accounts keep their follows and watched state. A changed issuer matches no old identity. A
subject must be non-empty and at most 255 characters long (counted in code points); "null", "undefined" or a blank
subject cannot be keyed, so the conversion stops on such identities and names their accounts, and they must be
resolved before converting. A first sign-in creates an account named `oidc-` plus 48 random hex digits together with
its identity in one transaction; a simultaneous first sign-in of the same subject that loses the insert signs in as
the winner.

## Authorization and revocation

Two roles exist. Administrators manage the index: channels, playlists, downloads, tasks, schedules, application
settings, backups and credentials. Regular users browse, watch and keep their own preferences, playback progress and
watched state. Watched state belongs to each account, and every account can set it for any indexed item.

### Follows and library scoping

`Channel.subscribed` stays the administrators' switch for indexing and downloading. A regular user follows indexed
channels (`POST` and `DELETE /api/channel/<id>/follow/`, idempotent, never triggers downloads). Follows only shape
the library, like YouTube subscriptions; they are not access control:

- Library views show only followed channels: home and feeds, `/api/video/`, `/api/playlist/` and statistics.
  `/api/channel/` lists every indexed channel, and only the followed ones with `?followed=true`. A playlist with an owner channel is listed when that channel is followed; an ownerless custom playlist
  when it holds a video of a followed channel. A channel's own video and playlist lists (`?channel=`, `?playlist=`)
  show everything. Administrators see the same scoped views; subscribing a channel makes the subscribing
  administrator follow it. The download queue and its statistics show everything to administrators.
- Any signed-in account can open any indexed video, channel or playlist by ID or link, including nested routes
  (progress, similar, nav, aggs), the `/media/` stream, subtitles and art, and can search all indexed content
  (subtitles included). Video and channel pages show the caller's follow state (`channel_followed`). Every account
  can mark any indexed item as watched for itself; watched state never deletes videos.
- Anonymous requests are always rejected. `/api/notification/` and `/api/download/aggs/` stay limited to
  administrators because they reveal queue content.

`GET /api/channel/discover/` lists every indexed channel (ID, name, avatar and follow state only). Migration
`channel.0005` made every existing account follow all indexed channels; `channel.0010` made every administrator
follow the channels subscribed at that time.

### Channel requests

A regular user asks for a channel that is not indexed with `POST /api/channel/request/ {"url": …}`: a bare `UC…` ID,
an `@handle`, or a youtube.com `/channel/UC…`, `/@handle`, `/c/…` or `/user/…` URL; anything else answers 400.
For a channel that is already indexed no request is created and the caller follows it at once. Duplicates merge into
one pending request (`requesters`); a user can have at most 20 pending requests (429). `GET /api/channel/request/`
lists only the caller's requests. Administrators list `GET /api/channel/request/pending/` and use
`POST /api/channel/request/<id>/approve/` or `POST /api/channel/request/<id>/reject/` (optional `reason`); others get 403. Approving queues the
administrator's `subscribe_to` task, which resolves handles over the network; when the task has created the channel,
every requester follows it once, so later unfollows stick.

The server serves media itself. `DISABLE_STATIC_AUTH` makes media public, so startup fails when it is combined with
`APP_OIDC_ISSUER`.

On every sign-in through the provider, `is_staff` is set to whether `APP_OIDC_ADMIN_GROUP` is in the ID token's
`groups` claim. A missing, empty or malformed claim (not a list of strings) or an unset setting demotes.
`is_superuser` is never set, and password accounts are untouched. The account API exposes `can_manage_app` and
`can_administer`, both true exactly for administrators; flags in the web UI only change what it shows and never
authorize anything.

`APP_OIDC_ADMIN_GROUP` only grants the administrator role: an account removed from that group still signs in and
loses the role at its next sign-in. Who may use Mediatheka at all is decided by your provider's access policy for
the client (for example the dedicated group from the setup above); removing an account there prevents new sign-ins.
Neither ends existing sessions or revokes separately issued API tokens or extension keys. A sign-in through the provider lasts two days; a
password sign-in lasts two days, or a year with "Remember Me". No refresh or periodic revalidation at the provider
runs. An administrator must end existing sessions and revoke API tokens and extension keys explicitly when access must end at once. There
is no automatic relinking by e-mail address or name and no identity management in the web UI.

### Extension keys

A browser extension can hold its own key to an account (`Authorization: Extension <key>`), created from a signed-in
session and listed under Settings, General, Connected Browsers. It opens only the routes the extension needs, never
tokens, keys, sign-out or media. A key follows the session that created it:

- From a password session, the `APP_USERNAME` fallback included, it ends when that password changes. Turning OIDC on
  or off ends it as little as it ends the session.
- From a session of the provider it depends on no password. The administrator role is the one of the account's last
  sign-in, so a removed group counts from the next sign-in, as for sessions and API tokens.
- Unlike a session it outlives signing out and the session's own end: it works until it is revoked, is unused for 90
  days, or the account is deleted. An account removed at the provider therefore keeps a key that stays in use. To end
  it at once, run `change-password` for the account, or as the application role
  `DELETE FROM extension_key WHERE user_id = <id>;`.

An account holds at most 50 keys; one more removes the least recently used.

## Implementation and checks

Better Auth 1.7.29 owns state, PKCE, nonce, accounts and sessions; `server/src/features/auth/oidc.ts` registers the
provider and owns every provider request: discovery at the issuer without trailing slashes plus
`/.well-known/openid-configuration`, the exact issuer check, HTTPS endpoints on the issuer's origin, RS256 only,
client_secret_basic, a 10-second timeout and no redirects. jose 6.3.0 verifies the ID token (issuer, audience, expiry
without leeway, nonce). Better Auth's `genericOAuth` plugin is not used: its discovery has none of these checks.

`server/src/features/auth/oidc.test.ts` runs every rule against a local provider double (`fake-issuer.ts`).
