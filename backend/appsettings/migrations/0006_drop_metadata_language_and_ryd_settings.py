from django.db import migrations


def drop_keys(apps, schema_editor):
    """Remove stored settings for metadata language and Return YouTube Dislike."""
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    rows = ApplicationSettings.objects.using(schema_editor.connection.alias)
    for row in rows.all():
        downloads = row.sections.get("downloads")
        if not isinstance(downloads, dict):
            continue

        obsolete = downloads.keys() & {"extractor_lang", "integrate_ryd"}
        if obsolete:
            for key in obsolete:
                del downloads[key]
            row.save(update_fields=["sections"])


class Migration(migrations.Migration):
    dependencies = [
        ("appsettings", "0005_drop_playlist_size"),
    ]

    operations = [
        migrations.RunPython(drop_keys, migrations.RunPython.noop),
    ]
