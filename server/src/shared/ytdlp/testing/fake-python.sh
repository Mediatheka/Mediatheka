#!/usr/bin/env bash
# A Python whose "-m pip install" behaves as $1 (fail, succeed-empty or install),
# writing pip's arguments to $2; every other call runs the real Python in $3.
set -euo pipefail
behaviour="$1"
args_file="$2"
real="$3"
shift 3
if [[ "$1" == "-m" && "$2" == "pip" ]]; then
	printf '%s\n' "$@" >"$args_file"
	target=""
	for arg in "$@"; do
		case "$arg" in --target=*) target="${arg#--target=}" ;; esac
	done
	case "$behaviour" in
	fail) exit 1 ;;
	succeed-empty) exit 0 ;;
	install)
		mkdir -p "$target/yt_dlp"
		: >"$target/yt_dlp/__init__.py"
		printf '__version__ = "2099.01.01.000000"\nCHANNEL = "nightly"\nRELEASE_GIT_HEAD = None\n' >"$target/yt_dlp/version.py"
		exit 0
		;;
	esac
fi
exec "$real" "$@"
