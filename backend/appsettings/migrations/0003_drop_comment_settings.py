from django.db import migrations

def drop_keys(apps, schema_editor):
    """Comments are gone; forget their stored settings."""
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    for row in ApplicationSettings.objects.all():
        downloads = row.sections.get("downloads")
        if not isinstance(downloads, dict):
            continue
        stale = {"comment_max", "comment_sort"} & set(downloads)
        if stale:
            for key in stale:
                downloads.pop(key)
            row.save(update_fields=["sections"])

class Migration(migrations.Migration):

    dependencies = [
        ("appsettings", "0002_drop_autodelete_days"),
    ]

    operations = [
        migrations.RunPython(drop_keys, migrations.RunPython.noop),
    ]
