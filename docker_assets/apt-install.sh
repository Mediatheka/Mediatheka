#!/usr/bin/env bash
set -euo pipefail

readonly PGDG_FINGERPRINT=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8

use_pgdg() {
	apt-get install -y --no-install-recommends ca-certificates curl gnupg
	install -d /usr/share/postgresql-common/pgdg
	curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
		| gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg
	gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg \
		| awk -F: -v fingerprint="$PGDG_FINGERPRINT" '$10 == fingerprint {found=1} END {exit !found}'
	echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main' \
		> /etc/apt/sources.list.d/pgdg.list
	apt-get update
}

main() {
	local source=${1:?usage: apt-install.sh public [--pgdg] <package>...}
	shift
	local pgdg=false
	if [ "${1:-}" = --pgdg ]; then
		pgdg=true
		shift
	fi
	if [ "$#" -eq 0 ]; then
		echo 'apt-install.sh: no packages named' >&2
		exit 1
	fi
	[[ "$source" == public ]] || exit 1
	apt-get update
	if [ "$pgdg" = true ]; then use_pgdg; fi
	apt-get install -y --no-install-recommends "$@"
	rm -rf /var/lib/apt/lists/*
}

main "$@"
