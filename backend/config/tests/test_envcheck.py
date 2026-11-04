"""Env superuser exists only for non-OIDC installs."""

import pytest
from config.management.commands import ta_envcheck
from config.management.commands.ta_envcheck import Command
from django.core.management.base import CommandError
from user.models import Account

ISSUER = "https://identity.example/application/o/tube/"


@pytest.fixture
def env(monkeypatch):
    for key in ("TA_USERNAME", "TA_PASSWORD", "TA_HOST", "POSTGRES_PASSWORD"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("TA_PASSWORD", "secret")
    monkeypatch.setenv("TA_HOST", "https://ta.example")
    monkeypatch.setenv("POSTGRES_PASSWORD", "db")
    monkeypatch.setattr(ta_envcheck, "sleep", lambda _: None)
    monkeypatch.setattr(
        ta_envcheck, "EXPECTED_ENV_VARS", list(ta_envcheck.EXPECTED_ENV_VARS)
    )
    return monkeypatch


@pytest.mark.django_db
def test_oidc_skips_env_superuser(settings, env):
    settings.TA_OIDC_ISSUER = ISSUER
    Command()._create_superuser()
    assert not Account.objects.filter(is_superuser=True).exists()


@pytest.mark.django_db
def test_without_oidc_env_superuser_is_created(settings, env, monkeypatch):
    settings.TA_OIDC_ISSUER = ""
    monkeypatch.setattr(
        ta_envcheck.EnvironmentSettings, "TA_USERNAME", "admin"
    )
    monkeypatch.setattr(
        ta_envcheck.EnvironmentSettings, "TA_PASSWORD", "secret"
    )
    Command()._create_superuser()
    assert Account.objects.get(name="admin").is_superuser


def test_oidc_does_not_require_username(settings, env):
    settings.TA_OIDC_ISSUER = ISSUER
    Command()._expected_vars()


def test_without_oidc_username_still_required(settings, env):
    settings.TA_OIDC_ISSUER = ""
    with pytest.raises(CommandError):
        Command()._expected_vars()


def test_oidc_still_requires_password(settings, env):
    settings.TA_OIDC_ISSUER = ISSUER
    env.delenv("TA_PASSWORD")
    with pytest.raises(CommandError):
        Command()._expected_vars()
