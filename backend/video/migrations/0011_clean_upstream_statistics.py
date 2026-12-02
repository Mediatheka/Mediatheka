"""Remove YouTube counters while retaining local playback and library data."""

from django.db import migrations

VIDEO_COUNTS = (
    "ARRAY['view_count', 'like_count', 'dislike_count', 'average_rating']"
)


class Migration(migrations.Migration):
    dependencies = [
        ("video", "0010_remove_stored_sponsorblock"),
        ("channel", "0014_stagger_fallback"),
        ("download", "0001_initial"),
        ("user", "0002_usersettings"),
    ]

    operations = [
        migrations.RunSQL(
            [
                f"""
                UPDATE video_video
                SET metadata = metadata - ({VIDEO_COUNTS} || ARRAY['stats'])
                WHERE jsonb_typeof(metadata) = 'object'
                    AND metadata ?| ({VIDEO_COUNTS} || ARRAY['stats'])
                """,
                f"""
                UPDATE video_video
                SET metadata = jsonb_set(
                    metadata, '{{player}}',
                    (metadata -> 'player') - {VIDEO_COUNTS}
                )
                WHERE jsonb_typeof(metadata -> 'player') = 'object'
                    AND (metadata -> 'player') ?| {VIDEO_COUNTS}
                """,
                """
                UPDATE channel_channel
                SET metadata = metadata - 'channel_subs'
                WHERE jsonb_typeof(metadata) = 'object'
                    AND metadata ? 'channel_subs'
                """,
                f"""
                UPDATE download_download
                SET metadata = metadata - (
                    {VIDEO_COUNTS} || ARRAY['stats', 'channel_subs']
                )
                WHERE jsonb_typeof(metadata) = 'object'
                    AND metadata ?| (
                        {VIDEO_COUNTS} || ARRAY['stats', 'channel_subs']
                    )
                """,
                """
                UPDATE user_usersettings
                SET "values" = "values"
                    || '{"sort_by":"published","sort_order":"desc"}'::jsonb
                WHERE "values" ->> 'sort_by' IN ('views', 'likes')
                """,
            ],
            reverse_sql=migrations.RunSQL.noop,
        ),
    ]
