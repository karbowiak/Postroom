#!/bin/sh
# Installs NSH $NSH_VERSION from its GitHub release, after checking the archive against the
# SHA-256 that nsh.sha256 next to this script pins. nsh.dev/install.sh checks against a checksum
# from the same release, so a replaced release or installer would pass it; this refuses them.
#
#   NSH_VERSION=v0.8.1 sh frontend/scripts/install-nsh.sh
#
# The layout is the official installer's: the distribution in ~/.nsh, `nsh` in ~/.nsh/bin.
set -eu

version="${NSH_VERSION:?set NSH_VERSION to a release tag, such as v0.8.1}"
pins="$(cd "$(dirname "$0")" && pwd)/nsh.sha256"
dir="$HOME/.nsh"

fail() {
  echo "nsh: $*" >&2
  exit 1
}

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) platform=macos-arm64 ;;
  Darwin/x86_64) platform=macos-x86_64 ;;
  Linux/x86_64 | Linux/amd64) platform=linux-x86_64 ;;
  Linux/aarch64 | Linux/arm64) platform=linux-arm64 ;;
  *) fail "no prebuilt NSH for $(uname -s) $(uname -m)" ;;
esac
asset="nsh-$platform.tar.gz"
expected=$(awk -v version="$version" -v asset="$asset" '$1 == version && $3 == asset { print $2 }' "$pins")
[ -n "$expected" ] || fail "nsh.sha256 pins no $asset for $version"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 -o "$work/$asset" \
  "https://github.com/longbridge/nsh/releases/download/$version/$asset" ||
  fail "could not download $asset"
if command -v sha256sum > /dev/null 2>&1; then
  actual=$(sha256sum "$work/$asset" | cut -d ' ' -f 1)
else
  actual=$(shasum -a 256 "$work/$asset" | cut -d ' ' -f 1)
fi
[ "$actual" = "$expected" ] || fail "$asset does not match its pinned SHA-256"

tar -xzf "$work/$asset" -C "$work"
[ -x "$work/nsh/bin/nsh" ] || fail "$asset holds no nsh/bin/nsh"
rm -rf "$dir"
mv "$work/nsh" "$dir"
"$dir/bin/nsh" --version
