#!/usr/bin/env bash
# Stands in for the Python driver in tests: keeps the request it reads from stdin
# in $2 and answers with the recorded driver output in $1.
set -euo pipefail
{
	cat
	printf '\n'
} >>"$2"
if [[ -f "$1.delay" ]]; then
	sleep "$(cat "$1.delay")"
fi
cat "$1"
