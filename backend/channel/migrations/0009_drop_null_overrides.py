from django.db import migrations


def drop_nulls(apps, schema_editor):
    """A null override means unset. Earlier saves could persist the null;
    remove it without guessing a value."""
    Channel = apps.get_model("channel", "Channel")
    for channel in Channel.objects.all():
        cleaned = {k: v for k, v in channel.overrides.items() if v is not None}
        if cleaned != channel.overrides:
            channel.overrides = cleaned
            channel.save(update_fields=["overrides"])


class Migration(migrations.Migration):

    dependencies = [
        ("channel", "0008_channelrequest_preset"),
    ]

    operations = [
        migrations.RunPython(drop_nulls, migrations.RunPython.noop),
    ]
