"""Drop the stored switch of the removed snapshot feature."""

from django.db import migrations


def drop_snapshot_setting(apps, schema_editor):
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    rows = ApplicationSettings.objects.using(schema_editor.connection.alias)
    for row in rows.all():
        application = row.sections.get("application")
        if isinstance(application, dict) and "enable_snapshot" in application:
            del application["enable_snapshot"]
            row.save(update_fields=["sections"])


class Migration(migrations.Migration):
    dependencies = [
        ("appsettings", "0007_retire_video_refresh_and_embedding"),
    ]
    operations = [
        migrations.RunPython(drop_snapshot_setting, migrations.RunPython.noop)
    ]
