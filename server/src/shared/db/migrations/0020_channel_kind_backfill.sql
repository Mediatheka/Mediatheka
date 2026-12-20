-- Custom SQL migration file, put your code below! --
UPDATE "channel"
SET "kind" = CASE
	WHEN "source" IN ('ard', 'zdf') AND "metadata" ->> 'channel_kind' = 'broadcaster' THEN 'films'
	WHEN "source" IN ('ard', 'zdf') THEN 'series'
	ELSE "kind"
END,
"metadata" = "metadata" - 'channel_kind'
WHERE "source" IN ('ard', 'zdf') OR "metadata" ? 'channel_kind';
