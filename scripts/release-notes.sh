#!/usr/bin/env bash
# Prints the GitHub release notes for a version: its CHANGELOG.md section plus
# the compare link. Fails if package.json has another version or the changelog
# has no entry for it. Used by .github/workflows/release.yml; preview with:
#   scripts/release-notes.sh 1.1.0
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 X.Y.Z" >&2; exit 2; }

package_version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
if [ "$package_version" != "$version" ]; then
  echo "ERROR: package.json has version $package_version, not $version" >&2
  exit 1
fi

# index(), not a regex: the dots and brackets are literal. The link references
# at the end of the file also start with "[", so a section ends at any "## ".
notes=$(awk -v head="## [$version] - " '
  /^## / { on = index($0, head) == 1; next }
  on
' CHANGELOG.md)
if [ -z "${notes//[[:space:]]/}" ]; then
  echo "ERROR: CHANGELOG.md has no entry under \"## [$version] - YYYY-MM-DD\"" >&2
  exit 1
fi

link=$(awk -v ref="[$version]: " 'index($0, ref) == 1 { print substr($0, length(ref) + 1) }' CHANGELOG.md)
if [ -z "$link" ]; then
  echo "ERROR: CHANGELOG.md has no \"[$version]: <compare link>\" at the end" >&2
  exit 1
fi

# $(...) dropped the trailing newlines; drop the leading blank line too.
printf '%s\n\n**Full changelog:** %s\n' "${notes#$'\n'}" "$link"
