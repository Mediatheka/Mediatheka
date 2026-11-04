"""Real Authlib exchange/validation against an isolated simulated provider."""

import base64
import hashlib
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest
import requests
from django.test import Client
from joserfc import jwt
from joserfc.jwk import RSAKey
from user.models import Account, FederatedIdentity, OIDCTransaction
from user.oidc import resolve_account

pytestmark = pytest.mark.django_db
ISSUER = "https://identity.example/application/o/tube/"
CALLBACK = "/api/user/oidc/callback/"


@pytest.fixture
def provider(settings, monkeypatch):
    settings.TA_OIDC_ISSUER = ISSUER
    settings.TA_OIDC_CLIENT_ID = "tube-client"
    settings.TA_OIDC_CLIENT_SECRET = "test-secret"
    settings.TA_OIDC_REDIRECT_URI = "https://testserver" + CALLBACK
    key = RSAKey.generate_key(2048, parameters={"kid": "test"})
    config = {"changes": {}, "key": key, "nonce": "", "exchanges": 0}

    def request(_session, method, url, **kwargs):
        assert kwargs.get("timeout") == 10
        assert kwargs.get("allow_redirects") is False
        response = requests.Response()
        response.status_code = 200
        if url.endswith("openid-configuration"):
            data = {
                "issuer": config.get("issuer", ISSUER),
                "authorization_endpoint": ISSUER + "authorize/",
                "token_endpoint": ISSUER + "token/",
                "jwks_uri": ISSUER + "jwks/",
                "id_token_signing_alg_values_supported": ["RS256"],
            }
            end_session = config.get("end_session", ISSUER + "end-session/")
            if end_session:
                data["end_session_endpoint"] = end_session
        elif url.endswith("jwks/"):
            data = {
                "keys": [config.get("jwks_key", key).as_dict(private=False)]
            }
        elif url.endswith("token/"):
            config["exchanges"] += 1
            assert kwargs.get("timeout") == 10
            verifier = kwargs["data"]["code_verifier"]
            challenge = (
                base64.urlsafe_b64encode(
                    hashlib.sha256(verifier.encode()).digest()
                )
                .rstrip(b"=")
                .decode()
            )
            assert challenge == config["challenge"]
            claims = {
                "iss": ISSUER,
                "sub": "test-subject",
                "aud": "tube-client",
                "iat": int(time.time()),
                "exp": int(time.time()) + 300,
                "nonce": config["nonce"],
            }
            claims.update(config["changes"])
            for field in config.get("omit", []):
                claims.pop(field, None)
            data = {
                "access_token": "temporary-access",
                "token_type": "Bearer",
                "id_token": jwt.encode(
                    {"alg": "RS256", "kid": "test"},
                    claims,
                    config["key"],
                ),
            }
        else:
            raise AssertionError(url)
        response._content = json.dumps(data).encode()
        return response

    monkeypatch.setattr(requests.Session, "request", request)
    return config


def begin(browser, provider, next_path="/channels/", **extra):
    response = browser.get(
        "/api/user/oidc/login/", {"next": next_path, **extra}
    )
    assert response.status_code == 302
    query = parse_qs(urlsplit(response.url).query)
    assert query["code_challenge_method"] == ["S256"]
    assert query["redirect_uri"] == ["https://testserver" + CALLBACK]
    provider["nonce"] = query["nonce"][0]
    provider["challenge"] = query["code_challenge"][0]
    return query["state"][0]


def finish(browser, state):
    return browser.get(CALLBACK, {"state": state, "code": "test-code"})


def test_session_identity_and_replay(provider):
    existing = Account.objects.create_user("test-user", "password")
    browser = Client()
    state = begin(browser, provider)
    old_session = browser.session.session_key
    response = finish(browser, state)
    assert response.url == "/channels/"
    account = Account.objects.get(pk=browser.session["_auth_user_id"])
    assert account != existing
    assert not account.has_usable_password()
    assert not account.is_staff and not account.is_superuser
    assert browser.session.session_key != old_session
    assert FederatedIdentity.objects.get().account == account
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 1
    assert resolve_account(ISSUER, "test-subject") == account
    assert Account.objects.count() == 2


@pytest.mark.parametrize(
    "changes",
    [
        {"iss": "https://evil.example/"},
        {"aud": "other-client"},
        {"aud": "other-client", "azp": "tube-client"},
        {"nonce": "other-nonce"},
        {"exp": 1},
        {"sub": ""},
    ],
)
def test_invalid_claims_fail_closed(provider, changes):
    browser = Client()
    state = begin(browser, provider)
    provider["changes"] = changes
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert "_auth_user_id" not in browser.session
    assert not FederatedIdentity.objects.exists()
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 1


@pytest.mark.parametrize("field", ["exp", "nonce", "aud", "iat", "sub"])
def test_missing_required_claim(provider, field):
    browser = Client()
    state = begin(browser, provider)
    provider["omit"] = [field]
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert not Account.objects.exists()


def test_rotated_signing_key(provider):
    browser = Client()
    state = begin(browser, provider)
    rotated = RSAKey.generate_key(2048, parameters={"kid": "test"})
    provider["key"] = rotated
    provider["jwks_key"] = rotated
    assert finish(browser, state).url == "/channels/"


def test_wrong_signature(provider):
    browser = Client()
    state = begin(browser, provider)
    provider["key"] = RSAKey.generate_key(2048, parameters={"kid": "test"})
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert not Account.objects.exists()


def test_state_cross_browser_and_missing(provider):
    browser = Client()
    state = begin(browser, provider)
    assert finish(Client(), state).url == "/login/?oidc_error=1"
    assert finish(browser, "wrong").url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 0
    assert finish(browser, state).url == "/channels/"


def test_expired_transaction(provider):
    from datetime import timedelta

    from django.utils import timezone

    browser = Client()
    state = begin(browser, provider)
    OIDCTransaction.objects.update(
        created_at=timezone.now() - timedelta(minutes=6)
    )
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 0


@pytest.mark.parametrize(
    "target",
    [
        "//evil.example/",
        "/%2fevil.example/",
        "/%5cevil.example/",
        "https://evil.example/",
        "/\\evil.example/",
        "/\nredirect",
    ],
)
def test_return_path(provider, target):
    browser = Client()
    state = begin(browser, provider, target)
    assert finish(browser, state).url == "/"


@pytest.mark.parametrize(
    "value",
    [
        "http://identity.example/",
        "https://user:secret@identity.example/",
        "https://identity.example/?query=1",
    ],
)
def test_invalid_configuration(provider, settings, value):
    settings.TA_OIDC_ISSUER = value
    response = Client().get("/api/user/oidc/login/")
    assert response.url == "/login/?oidc_error=1"
    assert "secret" not in response.url
    assert not OIDCTransaction.objects.exists()


def test_provider_timeout(provider, monkeypatch):
    def unavailable(*args, **kwargs):
        raise requests.Timeout("private provider details")

    monkeypatch.setattr(requests.Session, "request", unavailable)
    response = Client().get("/api/user/oidc/login/")
    assert response.url == "/login/?oidc_error=1"
    assert not OIDCTransaction.objects.exists()


def test_discovery_mismatch(provider):
    provider["issuer"] = "https://wrong.example/"
    assert Client().get("/api/user/oidc/login/").url == "/login/?oidc_error=1"
    assert not OIDCTransaction.objects.exists()


def test_name_collision_does_not_link(monkeypatch):
    from user import oidc

    existing = Account.objects.create_user("oidc-collision", "password")
    values = iter(["collision", "unique"])
    monkeypatch.setattr(oidc.secrets, "token_hex", lambda _: next(values))
    account = resolve_account(ISSUER, "distinct-subject")
    assert account.pk != existing.pk
    assert account.name == "oidc-unique"
    assert not account.has_usable_password()


def test_missing_code_consumes_transaction(provider):
    browser = Client()
    state = begin(browser, provider)
    assert (
        browser.get(CALLBACK, {"state": state}).url == "/login/?oidc_error=1"
    )
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 0


def test_provider_error_consumes_transaction(provider):
    browser = Client()
    state = begin(browser, provider)
    response = browser.get(
        CALLBACK,
        {
            "state": state,
            "error": "access_denied",
            "error_description": "SECRET",
        },
    )
    assert response.url == "/login/?oidc_error=1"
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 0


def test_new_login_supersedes_old(provider):
    browser = Client()
    old = begin(browser, provider)
    new = begin(browser, provider)
    assert finish(browser, old).url == "/login/?oidc_error=1"
    assert finish(browser, new).url == "/channels/"


def test_unconfigured_local_recovery_and_logout(settings):
    settings.TA_OIDC_ISSUER = ""
    browser = Client(enforce_csrf_checks=True)
    assert (
        browser.get("/api/user/auth-options/").json()["oidc_enabled"] is False
    )
    assert browser.get("/api/user/oidc/login/").status_code == 404
    account = Account.objects.create_superuser("recovery", "password")
    assert (
        browser.post(
            "/api/user/login/",
            {"username": "recovery", "password": "password"},
        ).status_code
        == 204
    )
    assert int(browser.session["_auth_user_id"]) == account.pk
    assert browser.post("/api/user/logout/").status_code == 403
    from django.middleware.csrf import get_token
    from django.test import RequestFactory

    token = get_token(RequestFactory().get("/"))
    browser.cookies["csrftoken"] = token
    assert (
        browser.post("/api/user/logout/", HTTP_X_CSRFTOKEN=token).status_code
        == 204
    )
    assert "_auth_user_id" not in browser.session


def logged_in_federated(provider):
    browser = Client()
    assert finish(browser, begin(browser, provider)).url == "/channels/"
    return browser


def test_logout_returns_provider_end_session_url(provider):
    browser = logged_in_federated(provider)
    response = browser.post("/api/user/logout/")
    assert response.status_code == 200
    url = urlsplit(response.json()["logout_url"])
    assert (url.scheme, url.netloc, url.path) == (
        "https",
        "identity.example",
        "/application/o/tube/end-session/",
    )
    assert parse_qs(url.query) == {
        "client_id": ["tube-client"],
        "post_logout_redirect_uri": ["https://testserver/login/?logged_out=1"],
    }
    assert "_auth_user_id" not in browser.session


def test_local_account_logout_stays_204_with_oidc_enabled(provider):
    browser = Client()
    browser.force_login(Account.objects.create_user("local", "password"))
    assert browser.post("/api/user/logout/").status_code == 204
    assert "_auth_user_id" not in browser.session


def test_logout_discovery_failure_still_logs_out_locally(
    provider, monkeypatch
):
    browser = logged_in_federated(provider)

    def unavailable(*args, **kwargs):
        raise requests.Timeout("private provider details")

    monkeypatch.setattr(requests.Session, "request", unavailable)
    response = browser.post("/api/user/logout/")
    assert response.status_code == 204
    assert "_auth_user_id" not in browser.session


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://evil.example/end-session/",
        "http://identity.example/end-session/",
        "https://identity.example:8443/end-session/",
        None,
    ],
)
def test_logout_rejects_untrusted_end_session_endpoint(provider, endpoint):
    browser = logged_in_federated(provider)
    provider["end_session"] = endpoint
    assert browser.post("/api/user/logout/").status_code == 204
    assert "_auth_user_id" not in browser.session


def test_prompt_none_is_passed_to_provider(provider):
    browser = Client()
    response = browser.get("/api/user/oidc/login/", {"prompt": "none"})
    assert parse_qs(urlsplit(response.url).query)["prompt"] == ["none"]


@pytest.mark.parametrize(
    "value", ["login", "consent", "none login", "NONE", ""]
)
def test_other_prompt_values_are_dropped(provider, value):
    response = Client().get("/api/user/oidc/login/", {"prompt": value})
    assert "prompt" not in parse_qs(urlsplit(response.url).query)
    response = Client().get("/api/user/oidc/login/")
    assert "prompt" not in parse_qs(urlsplit(response.url).query)


@pytest.mark.parametrize(
    "error",
    [
        "login_required",
        "consent_required",
        "interaction_required",
        "account_selection_required",
    ],
)
def test_silent_login_required_returns_to_login_page(provider, error):
    browser = Client()
    state = begin(browser, provider, prompt="none")
    response = browser.get(CALLBACK, {"state": state, "error": error})
    assert response.url == "/login/?oidc_silent=1"
    assert "_auth_user_id" not in browser.session
    assert finish(browser, state).url == "/login/?oidc_error=1"
    assert provider["exchanges"] == 0


def test_silent_access_denied_shows_normal_error(provider):
    browser = Client()
    state = begin(browser, provider, prompt="none")
    response = browser.get(
        CALLBACK, {"state": state, "error": "access_denied"}
    )
    assert response.url == "/login/?oidc_error=1"


def test_interactive_login_required_error_is_not_silent(provider):
    browser = Client()
    state = begin(browser, provider)
    response = browser.get(
        CALLBACK, {"state": state, "error": "login_required"}
    )
    assert response.url == "/login/?oidc_error=1"


def test_silent_flag_does_not_leak_to_next_interactive_login(provider):
    browser = Client()
    begin(browser, provider, prompt="none")
    state = begin(browser, provider)
    response = browser.get(
        CALLBACK, {"state": state, "error": "login_required"}
    )
    assert response.url == "/login/?oidc_error=1"


def test_silent_login_success_signs_in(provider):
    browser = Client()
    state = begin(browser, provider, prompt="none")
    assert finish(browser, state).url == "/channels/"
    assert "_auth_user_id" in browser.session


def login_with(provider, settings, groups, group="tubearchivist-admin"):
    settings.TA_OIDC_ADMIN_GROUP = group
    provider["changes"] = {} if groups is None else {"groups": groups}
    browser = Client()
    response = finish(browser, begin(browser, provider))
    assert response.url == "/channels/"
    return Account.objects.get(pk=browser.session["_auth_user_id"])


def test_admin_group_promotes_and_demotes(provider, settings):
    account = login_with(provider, settings, ["a", "tubearchivist-admin"])
    assert account.is_staff and not account.is_superuser
    account = login_with(provider, settings, ["a"])
    assert not account.is_staff
    assert Account.objects.filter(is_staff=True).count() == 0
    account = login_with(provider, settings, ["tubearchivist-admin"])
    assert account.is_staff and not account.is_superuser


@pytest.mark.parametrize(
    "groups",
    [
        None,
        "tubearchivist-admin",
        {"tubearchivist-admin": True},
        ["tubearchivist-admin", 1],
        [["tubearchivist-admin"]],
        [],
    ],
)
def test_malformed_groups_claim_is_not_admin(provider, settings, groups):
    login_with(provider, settings, ["tubearchivist-admin"])
    account = login_with(provider, settings, groups)
    assert not account.is_staff


def test_no_admin_group_configured_means_no_admins(provider, settings):
    account = login_with(provider, settings, ["tubearchivist-admin"], group="")
    assert not account.is_staff


def test_local_accounts_untouched_by_oidc_login(provider, settings):
    local = Account.objects.create_user("local-admin", "password")
    local.is_staff = True
    local.save()
    login_with(provider, settings, [])
    local.refresh_from_db()
    assert local.is_staff
