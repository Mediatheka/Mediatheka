"""
Functionality:
- Check environment at startup
- Process config file overwrites from env var
- Stop startup on error
- python management.py envcheck
"""

import os
from time import sleep

from common.src.env_settings import EnvironmentSettings
from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from user.models import Account

TOPIC = """
#######################
#  Environment Setup  #
#######################

"""

EXPECTED_ENV_VARS = [
    "APP_USERNAME",
    "APP_PASSWORD",
    "POSTGRES_PASSWORD",
    "APP_HOST",
]
FILE_FALLBACK = [
    "POSTGRES_PASSWORD",
    "APP_PASSWORD",
]
UNEXPECTED_ENV_VARS = {
    "ENABLE_CAST": "That is now a toggle in setting and DISABLE_STATIC_AUTH",
    "APP_BACKEND_PORT": "That is removed, only APP_PORT is needed",
    "HOST_UID": "Removed, start container under dedicated user instead",
    "HOST_GID": "Removed, start container under dedicated user instead",
}
INST = "https://github.com/Mediatheka/mediatheka#install"


class Command(BaseCommand):
    """command framework"""

    # pylint: disable=no-member
    help = "Check environment before startup"

    def handle(self, *args, **options):
        """run all commands"""
        self.stdout.write("YouTube Archivar")
        self.stdout.write(TOPIC)
        self._additional_auth_vars_expectations()
        self._expected_vars()
        self._unexpected_vars()
        self._postgres_configuration()
        self._create_superuser()

    def _additional_auth_vars_expectations(self):
        """conditionally add additional expectations for auth modes"""
        ldap_required_env = [
            "APP_LDAP_SERVER_URI",
            "APP_LDAP_BIND_DN",
            "APP_LDAP_BIND_PASSWORD",
            "APP_LDAP_USER_BASE",
            "APP_LDAP_USER_FILTER",
        ]
        _login_auth_mode = (
            os.environ.get("APP_LOGIN_AUTH_MODE") or "single"
        ).casefold()
        if _login_auth_mode == "local":
            UNEXPECTED_ENV_VARS["APP_LDAP"] = (
                "APP_LDAP is not valid with current auth mode"
            )
            UNEXPECTED_ENV_VARS["APP_ENABLE_AUTH_PROXY"] = (
                "APP_ENABLE_AUTH_PROXY is not valid with current auth mode"
            )
        elif _login_auth_mode == "ldap":
            EXPECTED_ENV_VARS.extend(ldap_required_env)
            UNEXPECTED_ENV_VARS["APP_ENABLE_AUTH_PROXY"] = (
                "APP_ENABLE_AUTH_PROXY is not valid with current auth mode"
            )
        elif _login_auth_mode == "forwardauth":
            UNEXPECTED_ENV_VARS["APP_LDAP"] = (
                "APP_LDAP is not valid with current auth mode"
            )
        elif _login_auth_mode == "ldap_local":
            EXPECTED_ENV_VARS.extend(ldap_required_env)
            UNEXPECTED_ENV_VARS["APP_ENABLE_AUTH_PROXY"] = (
                "APP_ENABLE_AUTH_PROXY is not valid with current auth mode"
            )
        else:
            if bool(os.environ.get("APP_LDAP")):
                EXPECTED_ENV_VARS.extend(ldap_required_env)
                UNEXPECTED_ENV_VARS["APP_ENABLE_AUTH_PROXY"] = (
                    "APP_ENABLE_AUTH_PROXY is not valid with current auth mode"
                )
            if bool(os.environ.get("APP_ENABLE_AUTH_PROXY")):
                UNEXPECTED_ENV_VARS["APP_LDAP"] = (
                    "APP_LDAP is not valid with current auth mode"
                )

    def _expected_vars(self):
        """check if expected env vars are set"""
        self.stdout.write("[1] checking expected env vars")
        env = os.environ
        for var in EXPECTED_ENV_VARS:
            # OIDC: no env account; APP_PASSWORD only keys sessions.
            if var == "APP_USERNAME" and settings.APP_OIDC_ISSUER:
                continue

            if var in env:
                continue

            if var in FILE_FALLBACK and f"{var}_FILE" in env:
                continue

            message = f"    🗙 expected env var {var} not set\n    {INST}"
            self.stdout.write(self.style.ERROR(message))
            sleep(60)
            raise CommandError(message)

        message = "    ✓ all expected env vars are set"
        self.stdout.write(self.style.SUCCESS(message))

    def _unexpected_vars(self):
        """check for unexpected env vars"""
        self.stdout.write("[2] checking for unexpected env vars")
        for var, message in UNEXPECTED_ENV_VARS.items():
            if not os.environ.get(var):
                continue

            message = (
                f"    🗙 unexpected env var {var} found\n"
                f"    {message} \n"
                "    see release notes for a list of all changes."
            )

            self.stdout.write(self.style.ERROR(message))
            sleep(60)
            raise CommandError(message)

        message = "    ✓ no unexpected env vars found"
        self.stdout.write(self.style.SUCCESS(message))

    def _postgres_configuration(self):
        """Show configured PostgreSQL endpoint without exposing credentials."""
        self.stdout.write("[3] check PostgreSQL configuration")
        self.stdout.write(
            self.style.SUCCESS(
                f"    ✓ PostgreSQL host {EnvironmentSettings.POSTGRES_HOST}:"
                f"{EnvironmentSettings.POSTGRES_PORT}"
            )
        )

    def _create_superuser(self):
        """create superuser if not exist"""
        self.stdout.write("[4] create superuser")
        if settings.APP_OIDC_ISSUER:
            message = "    skipped, admins come from the OIDC admin group"
            self.stdout.write(self.style.SUCCESS(message))
            return

        is_created = Account.objects.filter(is_superuser=True)
        if is_created:
            message = "    superuser already created"
            self.stdout.write(self.style.SUCCESS(message))
            return

        name = EnvironmentSettings.APP_USERNAME
        password = EnvironmentSettings.APP_PASSWORD
        Account.objects.create_superuser(name, password)
        message = f"    ✓ new superuser with name {name} created"
        self.stdout.write(self.style.SUCCESS(message))
