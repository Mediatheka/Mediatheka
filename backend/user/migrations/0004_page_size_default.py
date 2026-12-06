"""Raise the untouched old page size default to the new one."""

from django.db import migrations

OLD_DEFAULT = 25
NEW_DEFAULT = 100


def raise_default_page_size(apps, schema_editor):
    # 25 was the stored default for every account; nobody chose it on purpose.
    UserSettings = apps.get_model("user", "UserSettings")
    for row in UserSettings.objects.filter(values__page_size=OLD_DEFAULT):
        row.values["page_size"] = NEW_DEFAULT
        row.save(update_fields=["values"])


class Migration(migrations.Migration):

    dependencies = [
        ("user", "0003_oidctransaction_federatedidentity"),
    ]

    operations = [
        migrations.RunPython(raise_default_page_size, migrations.RunPython.noop),
    ]
