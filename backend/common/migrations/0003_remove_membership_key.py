"""Drop the credential of the removed membership feature."""

from django.db import migrations


def remove_key(apps, schema_editor):
    apps.get_model("common", "RuntimeValue").objects.filter(
        key="MB:KEY"
    ).delete()


class Migration(migrations.Migration):
    dependencies = [("common", "0002_reindex_queue_names")]
    operations = [migrations.RunPython(remove_key, migrations.RunPython.noop)]
