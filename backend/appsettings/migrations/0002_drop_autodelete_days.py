from django.db import migrations

def drop_key(apps, schema_editor):
    """Watched-age auto-delete is gone; forget its stored setting."""
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    for row in ApplicationSettings.objects.all():
        downloads = row.sections.get("downloads")
        if isinstance(downloads, dict) and "autodelete_days" in downloads:
            downloads.pop("autodelete_days")
            row.save(update_fields=["sections"])

class Migration(migrations.Migration):

    dependencies = [
        ("appsettings", "0001_initial"),
    ]

    operations = [
        migrations.RunPython(drop_key, migrations.RunPython.noop),
    ]
