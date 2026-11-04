from django.db import migrations

def add_keys(apps, schema_editor):
    """Stored configs predate the default channel preset: add it. Keep
    latest 30 matches the pre-existing behaviour of nothing configured
    except that new subscriptions now get a window."""
    ApplicationSettings = apps.get_model("appsettings", "ApplicationSettings")
    for row in ApplicationSettings.objects.all():
        subs = row.sections.get("subscriptions")
        if isinstance(subs, dict):
            subs.setdefault("default_preset", "keep_latest")
            subs.setdefault("default_keep_latest", 30)
            row.save(update_fields=["sections"])

class Migration(migrations.Migration):

    dependencies = [
        ("appsettings", "0003_drop_comment_settings"),
    ]

    operations = [
        migrations.RunPython(add_keys, migrations.RunPython.noop),
    ]
