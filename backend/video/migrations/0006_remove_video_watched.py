from django.db import migrations

class Migration(migrations.Migration):

    dependencies = [
        ("video", "0005_copy_watched_to_accounts"),
    ]

    operations = [
        migrations.RemoveField(model_name="video", name="watched"),
        migrations.RemoveField(model_name="video", name="watched_at"),
    ]
