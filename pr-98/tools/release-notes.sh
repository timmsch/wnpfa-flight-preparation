#!/usr/bin/env bash
# Prints the section of one version from the changelog, without its heading.
# Usage: tools/release-notes.sh 1.0.0 [CHANGELOG.md]
set -euo pipefail
out="$(awk -v v="$1" '/^## /{on=($2==v);next} on' "${2:-CHANGELOG.md}")"
[ -n "${out//[[:space:]]/}" ] || { echo "No entry for version $1 in the changelog" >&2; exit 1; }
printf '%s\n' "$out" | sed '/./,$!d'
