# Authentik OIDC and admin role

This describes the new server (`server/`, epic #92). Until the cutover the shipped
Django backend differs in one point, named in each place below: it refuses every
password while OIDC is configured and creates no `APP_USERNAME` administrator.

OIDC is opt-in. Without `APP_OIDC_ISSUER` every account signs in with its password.
With it, accounts sign in through the provider, and the `APP_USERNAME` administrator
is the only password account: the fallback while the provider is down (epic #92,
decision 7).

- The startup step `bun src/index.ts migrate` creates the `APP_USERNAME` superuser
  when no superuser exists, with or without OIDC. `APP_USERNAME` is optional with
  OIDC; without it no password account exists (Django's behaviour).
- `POST /api/user/login/` accepts only `APP_USERNAME` and its password. Every other
  attempt (other names, a wrong password, a malformed body) answers 403
  `{"error": "Password login disabled"}`, so the answer never tells which name is
  the fallback. Without `APP_USERNAME` every attempt answers 403. Django: always 403.
- `auth-options` reports `local_login_enabled: true` while `APP_USERNAME` is set, so
  the login page shows the Authentik button and the password form; it still tries
  a silent provider sign-in first. Django: `false`.
- `APP_PASSWORD` stays required: it keys sessions (changing it ends every session).
- API token authentication is unchanged.

Provider admins come only from `APP_OIDC_ADMIN_GROUP`. OIDC accounts have no
password and get `is_staff` only, never `is_superuser`.

## Emergency access

The provider is down or no account in the admin group can sign in:

1. Sign in on the login page with `APP_USERNAME` and `APP_PASSWORD`.
2. Forgotten password: in the server directory of the container run
   `bun src/index.ts change-password <APP_USERNAME> <new password>`. It sets the
   password and ends that account's sessions. It refuses an unknown name and
   lists the existing ones.
3. No `APP_USERNAME` account yet (an instance converted from Django with OIDC):
   set `APP_USERNAME` and restart; the startup step creates it as a superuser even
   when another superuser exists. Only the exact `APP_USERNAME` account is the
   fallback, and only while it is an administrator with a password and no
   provider identity; startup refuses an `APP_USERNAME` that names any other
   account, and a demoted administrator can no longer sign in with its password.
4. Grant an existing OIDC account admin until its next login (the group claim
   resets it, so fix the Authentik group too), as the application role:
   `UPDATE app_user SET is_staff = true WHERE username = 'oidc-…';`

## Environment contract

| Variable | Value |
| --- | --- |
| `APP_OIDC_ISSUER` | Exact issuer from reviewed provider discovery; no guessed slug or origin |
| `APP_OIDC_CLIENT_ID` | `example-client` |
| `APP_OIDC_CLIENT_SECRET_FILE` | Dedicated mounted client-secret file |
| `APP_OIDC_CLIENT_SECRET` | Optional direct-secret alternative; takes precedence over `_FILE` |
| `APP_OIDC_REDIRECT_URI` | `https://example.com/api/user/oidc/callback/` |
| `APP_OIDC_ADMIN_GROUP` | Optional Authentik group name; members become admins. Empty = no OIDC admins |

Issuer absent disables OIDC: the OIDC routes answer 404. Partial configuration
cannot authenticate: every sign-in redirects to `/login/?oidc_error=1`. Issuer,
discovered endpoints and callback require HTTPS; callback path must match exactly.
Discovered authorization/token/JWKS endpoints must share configured issuer origin.
Issuer metadata must match configured issuer exactly. Signing algorithm is RS256.
Provider requests use a 10-second timeout and reject redirects. Do not expose
client secrets through app settings or public auth-options responses.
OIDC mode marks session and CSRF cookies Secure; serve app through HTTPS.
The server logs no request lines, so authorization codes and state stay out of
logs; a failed sign-in logs only `OIDC authentication failed`. Configure proxy
access logs to omit callback query strings (authorization codes); verify live
proxy logging before deployment.

Register one confidential authorization-code client, strict callback above, scopes
`openid profile email`, S256 PKCE, and dedicated `example-access` group.
Initially admit only approved test account. No `offline_access` or refresh-token
storage. Provider tokens remain transient. Authentik's `profile` scope mapping
already emits the `groups` claim (group names), so no extra scope is requested. Identity key is `(issuer, subject)`; names and email never link accounts.

Routes:

- `GET /api/user/auth-options/`: nonsecret enabled modes/login URL.
- `GET /api/user/oidc/login/?next=/relative/path`: starts login.
  `prompt=none` (only this value) asks the provider silently; a provider answer
  without a session returns to `/login/?oidc_silent=1`, every other failure to
  `/login/?oidc_error=1`.
- `GET /api/user/oidc/callback/`: registered callback, unchanged, so the Authentik
  client needs no edit. One sign-in per browser (starting again drops the earlier
  one), state bound to the browser by signed cookies, a five-minute deadline,
  exactly one callback per state reaches the code exchange, nonce and S256 PKCE.
- Existing `POST /api/user/logout/`: CSRF-protected local session logout. For an
  account that signs in through the provider it answers 200 with `logout_url`, the
  provider's end-session URL (same origin as the issuer, HTTPS, no
  `id_token_hint` because tokens are not stored); otherwise 204.

Logout does not invalidate Authentik or unrelated applications. Existing Authentik
session can sign in again without a password prompt. No IdP logout callback needed.

Accounts: the identity key `(issuer, subject)` is stored as provider ID `oidc-` plus
the first 16 hex digits of SHA-256 of the issuer, with the subject as account ID;
the conversion from Django writes migrated identities the same way, so existing
accounts keep their follows and watched state. A changed issuer matches no old
identity. A subject keeps Django's rule (non-empty, at most 255 characters
counted as Python counts them), except that Better Auth cannot key "null",
"undefined" or a blank subject: the conversion from Django stops on such
identities and names their accounts, so the cutover runbook decides about them
before converting (like an identity of another issuer, P3). A first login creates an account named `oidc-` plus 48 random hex
digits, together with its identity in one transaction; a simultaneous first login
of the same subject that loses the insert signs in as the winner, as in Django.

## Authorization and revocation

Two roles exist. Admins manage the index: channels, playlists, downloads, tasks,
schedules, app settings, backups and credentials. Regular users browse, watch and
keep own preferences, playback progress and watched state. Watched state is
per account (`VideoWatch`), writable by every account for any indexed item.

### Follows and library scoping

`Channel.subscribed` stays the admin's index/download switch. A regular user
follows indexed channels (`POST`/`DELETE /api/channel/<id>/follow/`, idempotent,
never triggers downloads). Follows only shape the library, like YouTube
subscriptions; they are not access control:

- Library views are scoped to followed channels: home and feeds, `/api/video/`,
  `/api/channel/`, `/api/playlist/` and stats. A playlist with an owner channel
  is listed when that channel is followed; an ownerless custom playlist when it
  holds a followed channel's video. A channel's own video and playlist lists
  (`?channel=`, `?playlist=`) are unscoped. Admins are scoped the same way;
  subscribing a channel makes the subscribing admin follow it. The download
  queue and its stats stay unscoped for admins.
- Any authenticated account can open any indexed video, channel or playlist by
  ID or link, including nested routes (progress, similar, nav, aggs),
  `/media/` stream, subtitle and art, and can search all indexed content
  (subtitles included). Video and channel pages show the caller's follow state
  (`channel_followed`). Every account can mark any indexed item watched for
  itself; watched state is per account and never deletes videos.
- Anonymous requests are always rejected. `/api/notification/` and
  `/api/download/aggs/` stay admin-only because they leak queue content.

`GET /api/channel/discover/` lists every indexed channel (ID, name, avatar,
follow state only). Migration `channel.0005` makes every existing account follow
all indexed channels; `channel.0010` makes every admin follow the channels
subscribed at that time.

### Channel requests

A regular user asks for a channel that is not indexed with `POST
/api/channel/request/ {"url": …}`: a bare `UC…` ID, `@handle`, or a
youtube.com `/channel/UC…`, `/@handle`, `/c/…`, `/user/…` URL; anything else is
400. Already indexed: no request, the caller follows it at once. Duplicates merge
into one pending row (`requesters`); at most 20 pending requests per user (429).
`GET /api/channel/request/` lists only the caller's requests. Admins list
`GET /api/channel/request/pending/` and `POST …/<id>/approve|reject/` (optional
`reason`); others get 403. Approve queues the admin's `subscribe_to` task, which
resolves handles over the network; when the task has created the channel, every
requester gets a follow (once, so later unfollows stick).

Media is served by the application (no nginx). `DISABLE_STATIC_AUTH`
makes media public, so startup fails when it is combined with `APP_OIDC_ISSUER`.

On every OIDC login `is_staff` is set to whether `APP_OIDC_ADMIN_GROUP` is in the
ID-token `groups` claim. A missing, empty or malformed claim (not a list of strings)
or an unset setting demotes. `is_superuser` is never set; password accounts are
untouched. The account API exposes `can_manage_app` and
`can_administer`, both true exactly for admins; frontend flags are presentation,
never authorization.

Authentik group removal prevents new provider authorizations and demotes on the next
login, not existing sessions or separately issued API tokens. App sessions last two days; no refresh or
periodic IdP revalidation runs. An administrator must explicitly invalidate
existing sessions and revoke API tokens when immediate app revocation is
needed. No automatic email/name relinking or identity-management UI exists.

## Implementation and checks

Better Auth 1.7.29 owns state, PKCE, nonce, accounts and sessions;
`server/src/features/auth/oidc.ts` registers the provider and owns every provider
request: discovery at `issuer.rstrip("/")` plus `/.well-known/openid-configuration`,
the exact issuer check, HTTPS endpoints on the issuer's origin, RS256 only,
client_secret_basic, a 10-second timeout and no redirects. jose 6.3.0 verifies the
ID token (issuer, audience, expiry without leeway, nonce). Better Auth's
`genericOAuth` plugin is not used: its discovery has none of these checks.

`server/src/features/auth/oidc.test.ts` runs every rule against a local provider
double (`fake-issuer.ts`). Sign-in with the real Authentik account on the test
instance is part of the cutover QA. Never apply all Authentik blueprints for this
change.
