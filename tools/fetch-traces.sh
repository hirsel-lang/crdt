#!/usr/bin/env bash
# Fetches every trace oracle/traces.txt pins, at its commit, into DIR/<owner>/<repo>/<path>, and
# checks each file's SHA-256.
#
#   tools/fetch-traces.sh DIR
set -euo pipefail
dir=${1:?usage: tools/fetch-traces.sh DIR}
manifest="$(dirname "$0")/../oracle/traces.txt"
grep -v '^#' "$manifest" | while read -r sha repo commit path; do
    [ -n "$sha" ] || continue
    out="$dir/$repo/$path"
    mkdir -p "$(dirname "$out")"
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 \
        "https://raw.githubusercontent.com/$repo/$commit/$path" -o "$out"
    printf '%s  %s\n' "$sha" "$out" | sha256sum --check --strict --quiet -
done
