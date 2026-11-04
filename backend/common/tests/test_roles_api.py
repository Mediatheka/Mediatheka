"""Regular users only watch; administrators manage the index."""

import pytest
from appsettings.src.config import AppConfig
from rest_framework.test import APIClient
from task.src.task_manager import TaskManager
from user.models import Account

pytestmark = pytest.mark.django_db


def login(name, staff=False):
    user = Account.objects.create_user(name, "password")
    user.is_staff = staff
    user.save()
    client = APIClient()
    client.force_login(user)
    return client


@pytest.fixture
def regular():
    return login("regular")


@pytest.fixture
def admin():
    return login("administrator", staff=True)


# (method, path) of content-management endpoints
MANAGEMENT = [
    ("get", "/api/appsettings/backup/"),
    ("get", "/api/appsettings/token/"),
    ("get", "/api/appsettings/cookie/"),
    ("post", "/api/appsettings/config/"),
    ("post", "/api/appsettings/rescan-filesystem/"),
    ("post", "/api/appsettings/membership/sync/"),
    ("get", "/api/task/by-name/"),
    ("post", "/api/task/by-name/update_subscribed/"),
    ("get", "/api/task/by-name/run_backup/"),
    ("post", "/api/task/by-name/run_backup/"),
    ("get", "/api/task/by-id/some-id/"),
    ("post", "/api/task/by-id/some-id/"),
    ("get", "/api/task/schedule/"),
    ("post", "/api/task/schedule/update_subscribed/"),
    ("delete", "/api/task/schedule/update_subscribed/"),
    ("post", "/api/task/schedule/run_backup/"),
    ("get", "/api/task/notification/"),
    ("get", "/api/download/"),
    ("post", "/api/download/"),
    ("delete", "/api/download/"),
    ("get", "/api/download/dQw4w9WgXcQ/"),
    ("get", "/api/download/aggs/"),
    ("post", "/api/channel/"),
    ("post", "/api/channel/UC" + "a" * 22 + "/"),
    ("delete", "/api/channel/UC" + "a" * 22 + "/"),
    ("delete", "/api/video/dQw4w9WgXcQ/"),
    ("post", "/api/playlist/"),
    ("delete", "/api/playlist/PL" + "a" * 16 + "/"),
    ("get", "/api/refresh/"),
    ("post", "/api/refresh/"),
]


@pytest.mark.parametrize("method,path", MANAGEMENT)
def test_regular_user_forbidden_on_management(regular, method, path):
    response = getattr(regular, method)(path, {}, format="json")
    assert response.status_code == 403


@pytest.mark.parametrize(
    "path",
    [
        "/api/video/",
        "/api/channel/",
        "/api/playlist/",
        "/api/user/account/",
        "/api/user/config/",
        "/api/stats/video/",
        "/api/appsettings/config/",
    ],
)
def test_regular_user_can_read(regular, path):
    assert regular.get(path).status_code in (200, 404)
    assert regular.get(path).status_code != 403


def test_regular_user_keeps_own_settings_and_watched(regular):
    assert (
        regular.post("/api/user/config/", {}, format="json").status_code != 403
    )
    # watched state is per account, so every role may write it
    response = regular.post("/api/watched/", {}, format="json")
    assert response.status_code != 403


def test_admin_allowed(admin, monkeypatch):
    monkeypatch.setattr(TaskManager, "get_all_results", lambda _: [])
    assert admin.get("/api/task/by-name/").status_code == 200
    assert admin.get("/api/task/schedule/").status_code == 200
    assert admin.get("/api/download/").status_code != 403
    AppConfig()
    response = admin.post(
        "/api/appsettings/config/",
        {"downloads": {"sleep_interval": 42}},
        format="json",
    )
    assert response.status_code == 200
    assert AppConfig().config["downloads"]["sleep_interval"] == 42


def test_account_capabilities(regular, admin):
    response = regular.get("/api/user/account/")
    assert response.data["can_manage_app"] is False
    assert response.data["can_administer"] is False
    assert admin.get("/api/user/account/").data["can_manage_app"] is True


def test_anonymous_forbidden():
    client = APIClient()
    assert client.post("/api/download/", {}, format="json").status_code == 403
    assert client.get("/api/task/by-name/").status_code == 403
