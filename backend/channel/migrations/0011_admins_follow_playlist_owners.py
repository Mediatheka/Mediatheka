from django.conf import settings
from django.db import migrations
from django.db.models import Q

def follow_owners(apps, schema_editor):
    """0010 followed subscribed channels only, so a subscribed playlist of an
    unsubscribed channel vanished from the admin's playlist list. Subscribing
    a playlist now makes the admin follow its owner; do it once for existing
    subscribed playlists whose owner channel is indexed."""
    Account = apps.get_model(*settings.AUTH_USER_MODEL.split("."))
    Channel = apps.get_model("channel", "Channel")
    ChannelFollow = apps.get_model("channel", "ChannelFollow")
    Playlist = apps.get_model("playlist", "Playlist")
    admins = Account.objects.filter(
        Q(is_staff=True) | Q(groups__name="admin")
    ).distinct()
    owners = set(
        Playlist.objects.filter(subscribed=True)
        .exclude(channel_id="")
        .values_list("channel_id", flat=True)
    )
    channel_ids = list(
        Channel.objects.filter(pk__in=owners).values_list("pk", flat=True)
    )
    ChannelFollow.objects.bulk_create(
        [
            ChannelFollow(account_id=account_id, channel_id=channel_id)
            for account_id in admins.values_list("pk", flat=True)
            for channel_id in channel_ids
        ],
        batch_size=1000,
        ignore_conflicts=True,
    )

class Migration(migrations.Migration):

    dependencies = [
        ("channel", "0010_admins_follow_subscribed"),
        ("playlist", "0003_alter_playlist_description"),
    ]

    operations = [
        migrations.RunPython(follow_owners, migrations.RunPython.noop),
    ]
