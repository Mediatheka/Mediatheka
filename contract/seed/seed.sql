-- Deterministic contract seed for the YouTube Archivar HTTP API.
-- Applies to a freshly migrated database whose first superuser exists
-- (the container creates it from APP_USERNAME and APP_PASSWORD).
-- Every timestamp is fixed so recorded answers stay comparable.
BEGIN;

-- Regular account "viewer", password "viewer-contract-only" (test-only).
INSERT INTO user_account (id, password, last_login, is_superuser, name, is_staff)
VALUES (1001, 'pbkdf2_sha256$1200000$contractviewersalt$PNFlFK7I5meETyVEB89xkRhqz1zhWG4VR2evnZOZGM4=', NULL, false, 'viewer', false);

-- Test-only API tokens for the administrator and the viewer.
INSERT INTO authtoken_token (key, created, user_id)
SELECT 'contract0admin0token00000000000000000000', '2026-01-01T00:00:00Z', id
FROM user_account WHERE is_superuser ORDER BY id LIMIT 1;
INSERT INTO authtoken_token (key, created, user_id)
VALUES ('contract0viewer0token0000000000000000000', '2026-01-01T00:00:00Z', 1001);

INSERT INTO channel_channel (id, name, description, active, subscribed, last_refresh, overrides, metadata, next_subscription_check, subscription_schedule, check_generation, check_policy) VALUES
('UCcontractAAAAAAAAAAAAAA', 'Contract Channel A', 'First channel of the contract seed.', true, true, 1767225600, '{}', '{"channel_thumb_url":"https://example.com/a-thumb.jpg","channel_banner_url":"https://example.com/a-banner.jpg","channel_tvart_url":"https://example.com/a-tvart.jpg","channel_views":1000,"channel_tags":["contract","alpha"],"channel_tabs":["videos","shorts"]}', '2099-01-01T00:00:00Z', '{}', 0, 'inherit'),
('UCcontractBBBBBBBBBBBBBB', 'Contract Channel B', NULL, true, false, 1767225600, '{"rolling_window_size": 5}', '{"channel_thumb_url":"https://example.com/b-thumb.jpg","channel_banner_url":false,"channel_tvart_url":false,"channel_views":10,"channel_tags":[],"channel_tabs":["videos"]}', NULL, '{}', 0, 'inherit');

INSERT INTO video_video (id, title, description, published, downloaded_at, last_refresh, video_type, active, duration, media_url, media_size, tags, metadata, channel_id, availability_checked_at, podcast) VALUES
('contractV01', 'Alpha first video', 'A searchable description about gardening.', '2025-01-01T12:00:00+00:00', '2026-01-02T12:00:00+00:00', 1767225600, 'videos', true, 120, 'UCcontractAAAAAAAAAAAAAA/contractV01.mp4', 4096, '["garden","alpha"]', '{"streams":[{"type":"video","index":0,"codec":"h264","width":1280,"height":720,"bitrate":1000000},{"type":"audio","index":1,"codec":"aac","bitrate":128000}],"category":["Education"],"player":{},"vid_thumb_url":"https://i.ytimg.com/vi/x/maxresdefault.jpg","subtitles":[{"ext":"vtt","lang":"en","name":"English","source":"user","url":"https://example.com/sub.vtt","media_url":"UCcontractAAAAAAAAAAAAAA/contractV01.en.vtt"}]}', 'UCcontractAAAAAAAAAAAAAA', NULL, false),
('contractV02', 'Alpha second video', 'Another description.', '2025-02-01T12:00:00+00:00', '2026-01-03T12:00:00+00:00', 1767225600, 'videos', true, 300, 'UCcontractAAAAAAAAAAAAAA/contractV02.mp4', 4096, '["alpha"]', '{"streams":[{"type":"video","index":0,"codec":"h264","width":1280,"height":720,"bitrate":1000000},{"type":"audio","index":1,"codec":"aac","bitrate":128000}],"category":["Education"],"player":{},"vid_thumb_url":"https://i.ytimg.com/vi/x/maxresdefault.jpg","subtitles":[{"ext":"vtt","lang":"en","name":"English","source":"user","url":"https://example.com/sub.vtt","media_url":"UCcontractAAAAAAAAAAAAAA/contractV02.en.vtt"}]}', 'UCcontractAAAAAAAAAAAAAA', NULL, false),
('contractS01', 'Alpha short', '', '2025-03-01T12:00:00+00:00', '2026-01-04T12:00:00+00:00', 1767225600, 'shorts', true, 30, 'UCcontractAAAAAAAAAAAAAA/contractS01.mp4', 4096, '[]', '{"streams":[{"type":"video","index":0,"codec":"h264","width":1280,"height":720,"bitrate":1000000},{"type":"audio","index":1,"codec":"aac","bitrate":128000}],"category":["Entertainment"],"player":{},"vid_thumb_url":"https://i.ytimg.com/vi/x/maxresdefault.jpg","subtitles":[{"ext":"vtt","lang":"en","name":"English","source":"user","url":"https://example.com/sub.vtt","media_url":"UCcontractAAAAAAAAAAAAAA/contractS01.en.vtt"}]}', 'UCcontractAAAAAAAAAAAAAA', NULL, false),
('contractV04', 'Beta only video', 'Beta channel video.', '2025-04-01T12:00:00+00:00', '2026-01-05T12:00:00+00:00', 1767225600, 'videos', true, 600, 'UCcontractBBBBBBBBBBBBBB/contractV04.mp4', 4096, '["beta"]', '{"streams":[{"type":"video","index":0,"codec":"h264","width":1280,"height":720,"bitrate":1000000},{"type":"audio","index":1,"codec":"aac","bitrate":128000}],"category":["Music"],"player":{},"vid_thumb_url":"https://i.ytimg.com/vi/x/maxresdefault.jpg","subtitles":[{"ext":"vtt","lang":"en","name":"English","source":"user","url":"https://example.com/sub.vtt","media_url":"UCcontractBBBBBBBBBBBBBB/contractV04.en.vtt"}]}', 'UCcontractBBBBBBBBBBBBBB', NULL, false);

INSERT INTO video_subtitlefragment (id, language, source, position, start, "end", text, metadata, video_id) VALUES
(1, 'en', 'user', 0, 0, 2.5, 'welcome to the contract garden', '{}', 'contractV01'),
(2, 'en', 'user', 1, 2.5, 5, 'tomatoes need sun', '{}', 'contractV01');

INSERT INTO playlist_playlist (id, name, description, channel_id, channel_name, active, subscribed, sort_order, playlist_type, last_refresh, metadata) VALUES
('PLcontract000000000000000000000001', 'Contract playlist', 'Regular playlist of channel A.', 'UCcontractAAAAAAAAAAAAAA', 'Contract Channel A', true, true, 'top', 'regular', 1767225600, '{"playlist_thumbnail":"https://example.com/pl.jpg"}'),
('playlist_00000000-0000-4000-8000-00000000c0de', 'Contract custom list', NULL, '', '', true, false, 'top', 'custom', 1767225600, '{}');

INSERT INTO playlist_playlistentry (id, video_id, position, title, uploader, playlist_id) VALUES
(1, 'contractV01', 0, 'Alpha first video', 'Contract Channel A', 'PLcontract000000000000000000000001'),
(2, 'contractX99', 1, 'Missing entry', 'Contract Channel A', 'PLcontract000000000000000000000001'),
(3, 'contractV02', 2, 'Alpha second video', 'Contract Channel A', 'PLcontract000000000000000000000001'),
(4, 'contractV04', 0, 'Beta only video', 'Contract Channel B', 'playlist_00000000-0000-4000-8000-00000000c0de');

INSERT INTO download_download (id, channel_id, title, status, video_type, "timestamp", metadata) VALUES
('contractQ01', 'UCcontractAAAAAAAAAAAAAA', 'Queued alpha video', 'pending', 'videos', 1767225600, '{"channel_name":"Contract Channel A","channel_indexed":true,"published":"2025-05-01","duration":"10:00","vid_thumb_url":"https://example.com/q1.jpg","auto_start":false}'),
('contractQ02', 'UCcontractBBBBBBBBBBBBBB', 'Queued beta short', 'pending', 'shorts', 1767225601, '{"channel_name":"Contract Channel B","channel_indexed":true,"published":"2025-05-02","duration":"0:30","vid_thumb_url":"https://example.com/q2.jpg","auto_start":false}'),
('contractQ03', 'UCcontractAAAAAAAAAAAAAA', 'Ignored alpha video', 'ignore', 'videos', 1767225602, '{"channel_name":"Contract Channel A","channel_indexed":true,"published":"2025-05-03","duration":"5:00","vid_thumb_url":"https://example.com/q3.jpg","auto_start":false,"ignore_reason":"rolling_window"}');

INSERT INTO channel_channelfollow (id, created_at, account_id, channel_id)
SELECT 1, '2026-01-01T00:00:00Z', id, 'UCcontractAAAAAAAAAAAAAA' FROM user_account WHERE is_superuser ORDER BY id LIMIT 1;
INSERT INTO channel_channelfollow (id, created_at, account_id, channel_id)
SELECT 2, '2026-01-01T00:00:00Z', id, 'UCcontractBBBBBBBBBBBBBB' FROM user_account WHERE is_superuser ORDER BY id LIMIT 1;
INSERT INTO channel_channelfollow (id, created_at, account_id, channel_id) VALUES
(3, '2026-01-01T00:00:00Z', 1001, 'UCcontractAAAAAAAAAAAAAA');

INSERT INTO video_videowatch (id, watched_at, account_id, video_id) VALUES
(1, 1767312000, 1001, 'contractV01');

INSERT INTO channel_channelrequest (id, channel_id, url, status, reason, created_at, decided_at, followed_at, decided_by_id, requested_by_id, preset, preset_size) VALUES
(1, 'UCcontractRequest0000001', 'https://www.youtube.com/channel/UCcontractRequest0000001', 'pending', '', '2026-01-01T00:00:00Z', NULL, NULL, NULL, 1001, NULL, NULL);
INSERT INTO channel_channelrequest_requesters (id, channelrequest_id, account_id) VALUES (1, 1, 1001);

-- Django's worker dispatches whatever is due every minute, so a seed that leaves work due makes the answers depend
-- on when the replay crosses a minute boundary. Channel A (subscribed, global auto policy) waits for its next check
-- and the daily schedules that startup created count as run, both far in the future, so no dispatch starts during a
-- replay.
UPDATE task_customperiodictask SET last_run_at = '2099-01-01T00:00:00Z';

-- Keep identity sequences ahead of the explicit seed ids.
SELECT setval('user_account_id_seq', GREATEST((SELECT max(id) FROM user_account), 1001));
SELECT setval('channel_channelfollow_id_seq', 100);
SELECT setval('channel_channelrequest_id_seq', 100);
SELECT setval('channel_channelrequest_requesters_id_seq', 100);
SELECT setval('playlist_playlistentry_id_seq', 100);
SELECT setval('video_subtitlefragment_id_seq', 100);
SELECT setval('video_videowatch_id_seq', 100);

COMMIT;
