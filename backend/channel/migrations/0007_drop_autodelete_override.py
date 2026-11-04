from django.db import migrations

def drop_key(apps, schema_editor):
    """Watched-age auto-delete is gone; forget per-channel values."""
    Channel = apps.get_model("channel", "Channel")
    for channel in Channel.objects.filter(
        overrides__has_key="autodelete_days"
    ):
        channel.overrides.pop("autodelete_days")
        channel.save(update_fields=["overrides"])

class Migration(migrations.Migration):

    dependencies = [
        ("channel", "0006_channelrequest"),
    ]

    operations = [
        migrations.RunPython(drop_key, migrations.RunPython.noop),
    ]
