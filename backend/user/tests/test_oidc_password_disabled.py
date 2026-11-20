"""With OIDC on, passwords authenticate nowhere; API tokens keep working."""

import pytest
from django.test import Client
from rest_framework.authtoken.models import Token
from user.models import Account

pytestmark = pytest.mark.django_db
CREDENTIALS = {"username": "someone", "password": "password"}


@pytest.fixture
def oidc_on(settings):
    settings.APP_OIDC_ISSUER = "https://identity.example/application/o/tube/"


@pytest.fixture
def account():
    return Account.objects.create_superuser("someone", "password")


def test_auth_options_disable_local_login(oidc_on):
    options = Client().get("/api/user/auth-options/").json()
    assert options["oidc_enabled"] is True
    assert options["local_login_enabled"] is False


def test_auth_options_enable_local_login_without_oidc(settings):
    settings.APP_OIDC_ISSUER = ""
    options = Client().get("/api/user/auth-options/").json()
    assert options["local_login_enabled"] is True


def test_password_login_rejected_with_valid_credentials(oidc_on, account):
    browser = Client()
    response = browser.post("/api/user/login/", CREDENTIALS)
    assert response.status_code == 403
    assert "_auth_user_id" not in browser.session


def test_admin_site_password_login_rejected(oidc_on, account):
    browser = Client()
    response = browser.post(
        "/admin/login/",
        {**CREDENTIALS, "next": "/admin/"},
    )
    assert response.status_code == 403
    assert "_auth_user_id" not in browser.session


def test_admin_site_login_page_sends_anonymous_to_oidc_login(oidc_on):
    response = Client().get("/admin/login/")
    assert response.status_code == 302
    assert response["Location"] == "/login/"


def test_authenticated_staff_session_still_reaches_admin(oidc_on, account):
    browser = Client()
    browser.force_login(account)
    assert browser.get("/admin/login/")["Location"] == "/admin/"
    assert browser.get("/admin/").status_code == 200


def test_api_token_auth_unaffected(oidc_on, account):
    token = Token.objects.create(user=account)
    response = Client().get(
        "/api/user/account/", HTTP_AUTHORIZATION=f"Token {token.key}"
    )
    assert response.status_code == 200


def test_admin_site_login_page_unchanged_without_oidc(settings):
    settings.APP_OIDC_ISSUER = ""
    response = Client().get("/admin/login/")
    assert response.status_code == 200
