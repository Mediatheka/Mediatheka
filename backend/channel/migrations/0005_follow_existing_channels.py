from django.conf import settings
from django.db import migrations

def follow_all(apps, schema_editor):
    """Keep every library intact: existing accounts follow every channel."""
    Account = apps.get_model(*settings.AUTH_USER_MODEL.split("."))
    Channel = apps.get_model("channel", "Channel")
    ChannelFollow = apps.get_model("channel", "ChannelFollow")
    channel_ids = list(Channel.objects.values_list("pk", flat=True))
    ChannelFollow.objects.bulk_create(
        [
            ChannelFollow(account_id=account_id, channel_id=channel_id)
            for account_id in Account.objects.values_list("pk", flat=True)
            for channel_id in channel_ids
        ],
        batch_size=1000,
        ignore_conflicts=True,
    )

class Migration(migrations.Migration):

    dependencies = [
        ("channel", "0004_channelfollow"),
    ]

    operations = [
        # No reverse data: dropping the table (0004) removes the follows.
        migrations.RunPython(follow_all, migrations.RunPython.noop),
    ]
