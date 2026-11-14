from django.db import migrations

def drop_key(apps, schema_editor):
    """Subscribed playlists download every entry; the page size is gone."""
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    for row in ApplicationSettings.objects.all():
        subs = row.sections.get("subscriptions")
        if isinstance(subs, dict) and "playlist_size" in subs:
            subs.pop("playlist_size")
            row.save(update_fields=["sections"])

class Migration(migrations.Migration):

    dependencies = [
        ("appsettings", "0004_default_channel_preset"),
    ]

    operations = [
        migrations.RunPython(drop_key, migrations.RunPython.noop),
    ]
