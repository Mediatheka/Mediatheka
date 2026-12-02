"""Store YouTube podcast membership independently of video format."""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("video", "0012_remove_upstream_statistics_columns")]

    operations = [
        migrations.AddField(
            model_name="video",
            name="podcast",
            field=models.BooleanField(db_index=True, default=False),
        ),
    ]
