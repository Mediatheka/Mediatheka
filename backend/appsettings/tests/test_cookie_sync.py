"""Automatic cookie sync follows browser rotations of an imported session."""

from unittest.mock import patch

import pytest
from appsettings.src.config import AppConfig
from common.src.runtime import RuntimeStore
from download.src.yt_dlp_base import CookieHandler, YtWrap
from rest_framework.test import APIClient
from user.models import Account

pytestmark = pytest.mark.django_db

URL = "/api/appsettings/cookie/"
PLAYLIST = ({"_type": "playlist"}, None)
REJECTED = (None, "LL: YouTube said: The playlist does not exist.")


def cookie(session="session-a", rotation="rotation-1"):
    lines = ["# Netscape HTTP Cookie File"]
    prefix = "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t"
    if session:
        lines.append(f"{prefix}__Secure-3PSID\t{session}")
    lines.append(f"{prefix}__Secure-3PSIDTS\t{rotation}")
    return "\n".join(lines) + "\n"


@pytest.fixture
def admin():
    user = Account.objects.create_user("administrator", "password")
    user.is_staff = True
    user.save()
    client = APIClient()
    client.force_login(user)
    AppConfig()
    return client


def put(client, value, sync=True):
    return client.put(URL, {"cookie": value, "sync": sync}, format="json")


def imported(client):
    """Import by hand, as the first transfer always is."""
    with patch.object(YtWrap, "extract", return_value=PLAYLIST):
        assert put(client, cookie(), sync=False).status_code == 200
    return RuntimeStore().get_message_dict(CookieHandler.IMPORTED_AT)


def test_rotation_is_stored_without_a_youtube_request(admin):
    first_import = imported(admin)
    with patch.object(YtWrap, "extract") as request:
        response = put(admin, cookie(rotation="rotation-2"))
    assert response.status_code == 200
    assert response.data["status"] is True
    request.assert_not_called()
    store = RuntimeStore()
    assert "rotation-2" in store.get_message_str("cookie")
    # Same login session: members-only rechecks keep their cooldown.
    assert store.get_message_dict(CookieHandler.IMPORTED_AT) == first_import


def test_failed_check_keeps_the_cookie_and_cookie_use(admin):
    imported(admin)
    RuntimeStore().del_message("cookie:valid")
    with patch.object(YtWrap, "extract", return_value=REJECTED) as request:
        response = put(admin, cookie(rotation="rotation-2"))
    assert response.status_code == 200
    assert response.data["status"] is False
    request.assert_called_once()
    assert "rotation-2" in RuntimeStore().get_message_str("cookie")
    assert AppConfig().config["downloads"]["cookie_import"] is True


def test_cached_failure_does_not_hide_a_repaired_session(admin):
    imported(admin)
    CookieHandler.store_validation(False)
    with patch.object(YtWrap, "extract", return_value=PLAYLIST) as request:
        response = put(admin, cookie(rotation="rotation-2"))
    request.assert_called_once()
    assert response.data["status"] is True


def test_expired_warning_forces_a_new_check_and_clears(admin):
    imported(admin)
    CookieHandler.warn("stale")
    with patch.object(YtWrap, "extract", return_value=PLAYLIST) as request:
        put(admin, cookie(rotation="rotation-2"))
    request.assert_called_once()
    assert not RuntimeStore().get_message_dict(CookieHandler.WARNING)


def test_new_login_session_counts_as_an_import(admin):
    first_import = imported(admin)
    with patch.object(YtWrap, "extract", return_value=PLAYLIST) as request:
        put(admin, cookie(session="session-b"))
    request.assert_called_once()
    assert (
        RuntimeStore().get_message_dict(CookieHandler.IMPORTED_AT)["timestamp"]
        > first_import["timestamp"]
    )


def test_signed_out_browser_never_replaces_the_cookie(admin):
    imported(admin)
    before = RuntimeStore().get_message_str("cookie")
    with patch.object(YtWrap, "extract") as request:
        response = put(admin, cookie(session=None))
    assert response.status_code == 400
    request.assert_not_called()
    assert RuntimeStore().get_message_str("cookie") == before


def test_another_session_that_fails_keeps_the_working_one(admin):
    first_import = imported(admin)
    before = RuntimeStore().get_message_str("cookie")
    with patch.object(YtWrap, "extract", return_value=REJECTED):
        response = put(admin, cookie(session="session-b"))
    assert response.status_code == 400
    store = RuntimeStore()
    assert store.get_message_str("cookie") == before
    assert store.get_message_dict(CookieHandler.IMPORTED_AT) == first_import
    assert AppConfig().config["downloads"]["cookie_import"] is True


def test_failing_stripped_session_is_not_an_import_on_every_sync(admin):
    first_import = imported(admin)
    # A rejected session leaves a jar without login cookies behind.
    RuntimeStore().set_message("cookie", cookie(session=None), save=True)
    with patch.object(YtWrap, "extract", return_value=REJECTED):
        assert put(admin, cookie()).status_code == 200
    store = RuntimeStore()
    assert "session-a" in store.get_message_str("cookie")
    assert store.get_message_dict(CookieHandler.IMPORTED_AT) == first_import


def test_running_request_does_not_overwrite_a_newer_cookie(admin):
    imported(admin)
    config = AppConfig().config
    running = YtWrap({"skip_download": True}, config)
    with patch.object(YtWrap, "extract"):
        put(admin, cookie(rotation="rotation-2"))
    running.obs["cookiefile"].write("\n")
    running._validate_cookie()  # pylint: disable=protected-access
    assert "rotation-2" in RuntimeStore().get_message_str("cookie")


def test_request_still_stores_its_own_cookie_changes(admin):
    imported(admin)
    running = YtWrap({"skip_download": True}, AppConfig().config)
    running.obs["cookiefile"].seek(0)
    running.obs["cookiefile"].truncate()
    running.obs["cookiefile"].write(cookie(rotation="from-youtube"))
    running._validate_cookie()  # pylint: disable=protected-access
    assert "from-youtube" in RuntimeStore().get_message_str("cookie")


def test_sync_does_not_undo_a_revoke(admin):
    imported(admin)
    assert admin.delete(URL).status_code == 204
    with patch.object(YtWrap, "extract") as request:
        response = put(admin, cookie())
    assert response.status_code == 409
    request.assert_not_called()
    assert RuntimeStore().get_message_str("cookie") is None
    assert AppConfig().config["downloads"]["cookie_import"] is False


def test_manual_import_still_revokes_an_invalid_cookie(admin):
    with patch.object(YtWrap, "extract", return_value=REJECTED):
        response = put(admin, cookie(), sync=False)
    assert response.status_code == 400
    assert RuntimeStore().get_message_str("cookie") is None
