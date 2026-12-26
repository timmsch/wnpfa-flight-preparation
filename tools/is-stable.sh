#!/usr/bin/env bash
# Succeeds when the newest version in the changelog is marked stable, e.g. "## 1.0.0 – 2027-01-15 · stable",
# and is the version of the app. Usage: tools/is-stable.sh [CHANGELOG.md] [index.html]
set -euo pipefail
head="$(grep -m1 '^## [0-9]' "${1:-CHANGELOG.md}")"
v="$(sed -n "s/^const VERSION='\([0-9.]*\)'.*/\1/p" "${2:-index.html}")"
[[ "$head" == "## $v "*" · stable" ]]
