# Authentik OIDC and admin role

OIDC is opt-in. Without `APP_OIDC_ISSUER` local, LDAP and forward-auth selection
is unchanged. With it, password login is disabled everywhere and there is no
standing local account:

- `auth-options` reports `local_login_enabled: false`; the login page shows only
  the Authentik button.
- `POST /api/user/login/` returns 403 without authenticating.
- `/admin/login/` takes no password: anonymous visitors go to `/login/`, signed-in
  staff go to `/admin/`, POST returns 403. Other `/admin/` pages need a staff session.
- `envcheck` does not create the `APP_USERNAME` superuser and `APP_USERNAME` is
  optional. `APP_PASSWORD` stays required: it is the Django `SECRET_KEY` source
  (changing it invalidates sessions).
- API token authentication is unchanged.

Admins come only from `APP_OIDC_ADMIN_GROUP`. OIDC accounts have unusable passwords
and `is_staff` only, never `is_superuser`.

## Emergency access

`createsuperuser`/`changepassword` do not help while OIDC is on: password login is
refused. Working paths, run in the container:

1. Grant an existing OIDC account admin until its next login (the group claim
   resets it, so fix the Authentik group too):
   `python manage.py shell -c "from user.models import Account; Account.objects.filter(name='oidc-…').update(is_staff=True)"`
2. Or restart once with `APP_OIDC_ISSUER` unset, run
   `python manage.py createsuperuser`, sign in, then restore the issuer and
   remove that account. `envcheck` and the login form behave as without OIDC
   during that window.

## Environment contract

| Variable | Value |
| --- | --- |
| `APP_OIDC_ISSUER` | Exact issuer from reviewed provider discovery; no guessed slug or origin |
| `APP_OIDC_CLIENT_ID` | `example-client` |
| `APP_OIDC_CLIENT_SECRET_FILE` | Dedicated mounted client-secret file |
| `APP_OIDC_CLIENT_SECRET` | Optional direct-secret alternative; takes precedence over `_FILE` |
| `APP_OIDC_REDIRECT_URI` | `https://example.com/api/user/oidc/callback/` |
| `APP_OIDC_ADMIN_GROUP` | Optional Authentik group name; members become admins. Empty = no OIDC admins |

Issuer absent disables OIDC. Partial configuration cannot authenticate.
Issuer,
discovered endpoints and callback require HTTPS; callback path must match exactly.
Discovered authorization/token/JWKS endpoints must share configured issuer origin.
Issuer metadata must match configured issuer exactly. Signing algorithm is RS256.
Provider requests use a 10-second timeout and reject redirects. Do not expose
client secrets through app settings or public auth-options responses.
OIDC mode marks session and CSRF cookies Secure; serve app through HTTPS.
Backend Uvicorn access logs stay disabled, including with `DJANGO_DEBUG`, to keep
authorization codes and state out of callback query logs. Other startup logging
levels remain unchanged. Configure proxy access logs to omit callback query strings
(authorization codes); verify live proxy logging before deployment.
Do not enable Authlib/requests debug logging, which can contain protocol secrets.

Register one confidential authorization-code client, strict callback above, scopes
`openid profile email`, S256 PKCE, and dedicated `example-access` group.
Initially admit only approved test account. No `offline_access` or refresh-token
storage. Provider tokens remain transient. Authentik's `profile` scope mapping
already emits the `groups` claim (group names), so no extra scope is requested. Identity key is `(issuer, subject)`; names and email never link accounts.

Routes:

- `GET /api/user/auth-options/`: nonsecret enabled modes/login URL.
- `GET /api/user/oidc/login/?next=/relative/path`: starts login.
- `GET /api/user/oidc/callback/`: registered callback, five-minute single-use state
  bound to browser session, nonce and S256 PKCE.
- Existing `POST /api/user/logout/`: CSRF-protected local session logout only.

Logout does not invalidate Authentik or unrelated applications. Existing Authentik
session can sign in again without a password prompt. No IdP logout callback needed.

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

Media is served by Django (no nginx). `DISABLE_STATIC_AUTH`
makes media public, so startup fails when it is combined with `APP_OIDC_ISSUER`.

On every OIDC login `is_staff` is set to whether `APP_OIDC_ADMIN_GROUP` is in the
ID-token `groups` claim. A missing, empty or malformed claim (not a list of strings)
or an unset setting demotes. `is_superuser` is never set; local, LDAP and proxy
accounts are untouched. The account API exposes `can_manage_app` and
`can_administer`, both true exactly for admins; frontend flags are presentation,
never authorization.

Authentik group removal prevents new provider authorizations and demotes on the next
login, not existing Django
sessions or separately issued API tokens. App sessions last two days; no refresh or
periodic IdP revalidation runs. An administrator must explicitly invalidate
existing Django sessions and revoke API tokens when immediate app revocation is
needed. No automatic email/name relinking or identity-management UI exists.

## Dependency evidence and checks

Authlib 1.9.1 is pinned in `backend/requirements.txt`; its official PyPI metadata
requires Python >=3.10. Official Django client integration uses Django session and
Authlib's OIDC claim validation/JWKS implementation:

- https://pypi.org/project/Authlib/1.9.1/
- https://github.com/authlib/authlib/tree/v1.9.1/authlib/integrations/django_client
- https://github.com/authlib/authlib/blob/v1.9.1/authlib/integrations/base_client/sync_openid.py

`backend/user/tests/test_oidc.py` exercises real Authlib exchanges and signed ID
validation with simulated provider HTTP. Run with project PostgreSQL test harness,
then full backend suite, pre-commit hooks, frontend build and Node contract tests.
Actual new-provider discovery/login and production delivery remain separate,
reviewed operational gates. Never apply all Authentik blueprints for this change.
