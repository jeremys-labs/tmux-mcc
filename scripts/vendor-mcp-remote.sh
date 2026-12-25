#!/usr/bin/env bash
# Vendored mcp-remote for the OB1 wrapper (isla msg_e75c63b6 / msg_24b8c3b7; eli msg_14e4f95d).
#
# The wrapper used to run `npx --offline -y mcp-remote@0.19.1`, which depends on ~/.npm/_cacache:
# one `npm cache clean` and every agent silently starts without memory tools. This installs the
# exact lockfile in scripts/vendor/mcp-remote/ (13 registry tarballs, each sha512-checked by npm
# against the lock; no install scripts, no native addons, no file: deps) into a directory OUTSIDE
# the cache, checks the version and a tree hash committed next to the lock, and leaves it
# read-only. The wrapper runs it with node directly. No network: install is --offline, and there
# is no fallback to fetching.
#
#   vendor-mcp-remote.sh install   build ROOT (refuses if ROOT already exists)
#   vendor-mcp-remote.sh verify    exit 0 only if ROOT matches the committed version + tree hash
#   vendor-mcp-remote.sh tree      print the tree hash of ROOT (to record a new pin)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC="$HERE/vendor/mcp-remote"
VERSION=0.19.1
ROOT=${OB1_MCP_REMOTE_ROOT:-/Volumes/Repo-Drive/services/mcp-remote-$VERSION}
ENTRY_REL=node_modules/mcp-remote/dist/proxy.js

tree_hash() {
  # npm's own node_modules/.package-lock.json embeds the root package name, so it is excluded:
  # the hash then equals the tree npx ran from the cache (measured 2026-12-25, 4d2f28f4...).
  (cd "$1" && find node_modules -type f -not -path node_modules/.package-lock.json -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -d' ' -f1)
}

check() {
  local dir=$1
  [[ -f "$dir/$ENTRY_REL" ]] || { echo "vendor-mcp-remote: $dir/$ENTRY_REL missing" >&2; return 1; }
  local got want have
  got=$(node -p "require(process.argv[1]).version" "$dir/node_modules/mcp-remote/package.json")
  [[ "$got" == "$VERSION" ]] || { echo "vendor-mcp-remote: version $got, want $VERSION" >&2; return 1; }
  want=$(tr -d '[:space:]' < "$SRC/TREE_SHA256")
  have=$(tree_hash "$dir")
  [[ "$have" == "$want" ]] || { echo "vendor-mcp-remote: tree hash $have, want $want (pinned in $SRC/TREE_SHA256)" >&2; return 1; }
}

case "${1:-}" in
  install)
    [[ ! -e "$ROOT" ]] || { echo "vendor-mcp-remote: $ROOT exists; run verify, or remove it deliberately first" >&2; exit 1; }
    tmp="$ROOT.partial.$$"
    trap 'chmod -R u+w "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
    mkdir -p "$tmp"
    cp "$SRC/package.json" "$SRC/package-lock.json" "$tmp/"
    (cd "$tmp" && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error)
    check "$tmp"
    chmod -R a-w "$tmp"
    mv "$tmp" "$ROOT"
    trap - EXIT
    echo "vendor-mcp-remote: installed $VERSION at $ROOT"
    ;;
  verify) check "$ROOT" && echo "vendor-mcp-remote: $ROOT ok ($VERSION)" ;;
  tree) tree_hash "$ROOT" ;;
  *) echo "usage: $0 install|verify|tree" >&2; exit 2 ;;
esac
