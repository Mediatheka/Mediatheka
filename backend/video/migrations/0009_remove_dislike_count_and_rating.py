from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [
        ("video", "0008_availability_checked_at"),
    ]

    operations = [
        migrations.RunSQL(
            [
                f"""
                UPDATE video_video
                SET metadata = jsonb_set(
                    metadata,
                    '{{{section}}}',
                    (metadata -> '{section}') - ARRAY['dislike_count', 'average_rating']
                )
                WHERE jsonb_typeof(metadata -> '{section}') = 'object'
                    AND (metadata -> '{section}') ?| ARRAY['dislike_count', 'average_rating']
                """
                for section in ("stats", "player")
            ],
            reverse_sql=migrations.RunSQL.noop,
        ),
        migrations.RemoveField(model_name="video", name="dislike_count"),
    ]
