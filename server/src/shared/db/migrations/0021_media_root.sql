-- Custom SQL migration file, put your code below! --
WITH owners AS (
	SELECT id, CASE kind WHEN 'channel' THEN 'channels' ELSE kind END || '/' AS prefix
	FROM channel
)
UPDATE video v
SET media_url = owners.prefix || v.media_url,
	metadata = CASE WHEN jsonb_typeof(v.metadata->'subtitles') = 'array' THEN
		jsonb_set(v.metadata, '{subtitles}', COALESCE((
			SELECT jsonb_agg(CASE WHEN jsonb_typeof(track->'media_url') = 'string'
				THEN jsonb_set(track, '{media_url}', to_jsonb(owners.prefix || (track->>'media_url')))
				ELSE track END ORDER BY position)
			FROM jsonb_array_elements(v.metadata->'subtitles') WITH ORDINALITY AS tracks(track, position)
		), '[]'::jsonb))
	ELSE v.metadata END
FROM owners WHERE v.channel_id = owners.id;--> statement-breakpoint
-- Recovery runs after migration. A committed deletion may already have removed the video row.
UPDATE runtime_value r
SET value = jsonb_set(r.value::jsonb, '{files}', (
	SELECT jsonb_agg((CASE c.kind WHEN 'series' THEN 'series/' WHEN 'films' THEN 'films/' ELSE 'channels/' END)
		|| f.path ORDER BY f.ordinal)
	FROM jsonb_array_elements_text(r.value::jsonb->'files') WITH ORDINALITY AS f(path, ordinal)
	LEFT JOIN channel c ON c.id = split_part(f.path, '/', 1)
))::text
WHERE CASE WHEN r.key LIKE 'title-filter-files:%' THEN jsonb_array_length(r.value::jsonb->'files') > 0 ELSE false END;
