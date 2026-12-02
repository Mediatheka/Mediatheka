"""Drop YouTube counters after the data cleanup commits."""

from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [("video", "0011_clean_upstream_statistics")]

    operations = [
        migrations.RemoveField(model_name="video", name="view_count"),
        migrations.RemoveField(model_name="video", name="like_count"),
    ]
