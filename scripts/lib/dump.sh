# shellcheck shell=bash
# Source from the repository root. dump_database FILE DUMP_COMMAND... writes the
# output of DUMP_COMMAND to FILE, which appears only once it is complete.
#
# It is written under a name no reader of openexam-*.dump matches and renamed at
# the end: a half-written file would be pushed offsite and would pass for a
# recent backup there. The caller sets umask 077 and creates the directory.
#
# Runs in a subshell so that its EXIT trap can't replace one of the caller.
dump_database() (
  set -euo pipefail
  out=$1
  shift
  dir=$(dirname "$out")
  [ ! -e "$out" ] || { echo "ERROR: $out already exists; refusing to overwrite a dump." >&2; exit 1; }
  # A kill -9 skips the trap, so sweep old leftovers (a day old, not to touch
  # another run's).
  find "$dir" -name '.openexam-partial.*' -mtime +0 -delete
  partial=$(mktemp "$dir/.openexam-partial.XXXXXX")
  trap 'rm -f "$partial"' EXIT
  # Through cat, so that a full disk fails the pipeline even if docker does not
  # report its own write errors.
  "$@" | cat > "$partial"
  [ -s "$partial" ] || { echo "ERROR: empty dump $out" >&2; exit 1; }
  mv "$partial" "$out"
)
