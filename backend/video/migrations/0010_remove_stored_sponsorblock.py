from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [
        ("video", "0009_remove_dislike_count_and_rating"),
    ]

    operations = [
        migrations.RunSQL(
            """
            UPDATE video_video
            SET metadata = metadata - 'sponsorblock'
            WHERE jsonb_typeof(metadata) = 'object'
                AND metadata ? 'sponsorblock'
            """,
            reverse_sql=migrations.RunSQL.noop,
        ),
    ]
