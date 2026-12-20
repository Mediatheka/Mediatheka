#!/usr/bin/env bash
# Writes the contract seed's media and artwork files.
# Usage: contract/seed/install-media.sh <media-dir> <cache-dir>
# Run it where the backend reads /media and /cache, for example through
# docker exec -i <container> bash -s -- /media /cache < contract/seed/install-media.sh
set -euo pipefail

main() {
	local media_dir=$1/channels cache_dir=$2
	local channel_a=UCcontractAAAAAAAAAAAAAA channel_b=UCcontractBBBBBBBBBBBBBB
	# Smallest baseline JPEG; the routes return stored bytes unchanged.
	local jpeg='/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='

	mkdir -p "$media_dir/$channel_a" "$media_dir/$channel_b" \
		"$cache_dir/videos/c" "$cache_dir/channels" "$cache_dir/playlists"
	video_bytes "contractV01" >"$media_dir/$channel_a/contractV01.mp4"
	video_bytes "contractV02" >"$media_dir/$channel_a/contractV02.mp4"
	video_bytes "contractS01" >"$media_dir/$channel_a/contractS01.mp4"
	video_bytes "contractV04" >"$media_dir/$channel_b/contractV04.mp4"
	printf 'WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nwelcome to the contract garden\n\n00:00:02.500 --> 00:00:05.000\ntomatoes need sun\n' \
		>"$media_dir/$channel_a/contractV01.en.vtt"
	local id
	for id in contractV01 contractV02 contractS01 contractV04; do
		printf '%s' "$jpeg" | base64 -d >"$cache_dir/videos/c/$id.jpg"
	done
	for id in "${channel_a}_thumb" "${channel_a}_banner" "${channel_a}_tvart" "${channel_b}_thumb"; do
		printf '%s' "$jpeg" | base64 -d >"$cache_dir/channels/$id.jpg"
	done
	printf '%s' "$jpeg" | base64 -d >"$cache_dir/playlists/PLcontract000000000000000000000001.jpg"
}

# 4096 deterministic bytes, enough for ranged reads.
video_bytes() {
	local id=$1 line data=''
	line=$(printf 'contract media %s ' "$id")
	while (( ${#data} < 4096 )); do data+=$line; done
	printf '%s' "${data:0:4096}"
}

main "$@"
