from django.conf import settings
from django.db import migrations
from django.db.models import Q

def follow_subscribed(apps, schema_editor):
    """Admins are now scoped to their follows like everyone else. Subscribing
    makes the subscribing admin follow; give existing admins that follow for
    channels subscribed before the rule existed. One time, never repeated."""
    Account = apps.get_model(*settings.AUTH_USER_MODEL.split("."))
    Channel = apps.get_model("channel", "Channel")
    ChannelFollow = apps.get_model("channel", "ChannelFollow")
    # same test as common.views_base.check_admin
    admins = Account.objects.filter(
        Q(is_staff=True) | Q(groups__name="admin")
    ).distinct()
    channel_ids = list(
        Channel.objects.filter(subscribed=True).values_list("pk", flat=True)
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
        ("channel", "0009_drop_null_overrides"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ("auth", "0012_alter_user_first_name_max_length"),
    ]

    operations = [
        # Follows are ordinary library state afterwards; nothing to reverse.
        migrations.RunPython(follow_subscribed, migrations.RunPython.noop),
    ]
