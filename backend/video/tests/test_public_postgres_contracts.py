"""Exercise caller-facing progress and sorting contracts."""

import pytest
from channel.models import Channel, ChannelFollow
from common.src.runtime import RuntimeStore
from rest_framework.test import APIClient
from user.models import Account
from video.models import Video
from video.src.constants import SortEnum

pytestmark = pytest.mark.django_db


@pytest.fixture
def client_video():
    account = Account.objects.create_superuser("reader", "password")
    client = APIClient()
    client.force_authenticate(account)
    channel = Channel.objects.create(id="channel", name="Channel")
    # admins browse only followed channels (#26)
    ChannelFollow.objects.create(account=account, channel=channel)
    video = Video.objects.create(
        id="video",
        channel=channel,
        duration=100,
        metadata={"streams": []},
    )
    return client, account, video


def test_progress_post_persists_position(client_video):
    client, account, video = client_video
    response = client.post(
        f"/api/video/{video.pk}/progress/", {"position": 25}, format="json"
    )
    assert response.status_code == 200
    assert response.data["position"] == 25
    assert (
        RuntimeStore().get_message_dict(f"{account.pk}:progress:{video.pk}")[
            "position"
        ]
        == 25
    )


@pytest.mark.parametrize("sort", SortEnum.names())
def test_public_video_sort_names_are_accepted(client_video, sort):
    client, _, _ = client_video
    response = client.get("/api/video/", {"sort": sort, "order": "asc"})
    assert response.status_code == 200
    assert len(response.data["data"]) == 1
