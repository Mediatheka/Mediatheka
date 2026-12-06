#!/usr/bin/env bash
# Install the Bun that .mise.toml pins into a directory, for linux-x64 CI runners.
set -euo pipefail

# Refresh together with the .mise.toml pin. The release checksum is listed in the release's
# SHASUMS256.txt; the mirror checksum is of the npm tarball carrying the same binary.
readonly PINNED_VERSION=1.4.5
readonly RELEASE_SHA256=dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463
readonly MIRROR_SHA256=c18ff4130882eaa8209f0b3e66a202abd1e07a137f38a254d0b7431bc6a03827

work=""
cleanup() {
	if [ -n "$work" ]; then rm -rf "$work"; fi
}
trap cleanup EXIT

fetch() {
	local url=$1 output=$2
	curl --fail --silent --show-error --location --retry 2 --connect-timeout 10 --max-time 300 --output "$output" "$url"
}

verified() {
	local digest=$1 path=$2
	printf '%s  %s\n' "$digest" "$path" | sha256sum --check --status
}

main() {
	local dest=${1:?usage: install-bun.sh <directory>}
	local version
	version=$(sed -n 's/^bun = "\(.*\)"$/\1/p' .mise.toml)
	if [ "$version" != "$PINNED_VERSION" ]; then
		echo ".mise.toml pins Bun $version, scripts/install-bun.sh has checksums for $PINNED_VERSION" >&2
		exit 1
	fi

	# The baseline build runs on x64 CPUs without AVX2.
	local release="https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-linux-x64-baseline.zip"
	local mirror="https://registry.npmjs.org/@oven/bun-linux-x64-baseline/-/bun-linux-x64-baseline-$version.tgz"
	work=$(mktemp -d)
	mkdir -p "$dest"
	# The pinned host comes first; the mirror only stands in when it fails, under its own checksum.
	if fetch "$release" "$work/bun.zip" && verified "$RELEASE_SHA256" "$work/bun.zip"; then
		python3 -I -m zipfile -e "$work/bun.zip" "$work/release"
		install -m 0755 "$work/release/bun-linux-x64-baseline/bun" "$dest/bun"
	else
		echo "Fetching Bun from fallback $mirror"
		fetch "$mirror" "$work/bun.tgz"
		if ! verified "$MIRROR_SHA256" "$work/bun.tgz"; then
			echo "Bun mirror tarball does not match its pinned checksum" >&2
			exit 1
		fi
		tar -xzf "$work/bun.tgz" -C "$work" package/bin/bun
		install -m 0755 "$work/package/bin/bun" "$dest/bun"
	fi
	test "$("$dest/bun" --version)" = "$version"
}

main "$@"
