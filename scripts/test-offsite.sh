#!/usr/bin/env bash
# Self-test for scripts/offsite.sh push: remote dumps are pruned only when a
# dump younger than the retention period is offsite, so failing backups can
# never age the last good copies away. `docker run rclone` is replaced by a
# stub working on a local directory, with rclone's age filters and exit codes.
#
# "A dump offsite" only means something if a failed pg_dump leaves no file
# named like one, so the second half covers that for scripts/backup.sh and the
# safety dump of scripts/pitr-restore.sh, with `pg_dump` stubbed too.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/bin"
cat >"$scratch/bin/docker" <<'STUB'
#!/usr/bin/env bash
src=""
while [ $# -gt 0 ]; do
  case "$1" in
    -v) case "$2" in *:/data/backups:ro) src=${2%:/data/backups:ro} ;; esac; shift ;;
    rclone/*) shift; break ;;
  esac
  shift
done
cmd=$1
shift
echo "$cmd" >>"$STUB_CALLS"
[ "$cmd" != "${STUB_FAIL:-}" ] || { echo "stub: $cmd failed" >&2; exit 1; }
age=()
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --min-age | --max-age)
      case "$2" in
        *d) minutes=$((${2%d} * 1440)) ;;
        *h) minutes=$((${2%h} * 60)) ;;
        *Z) minutes=$((($(date +%s) - $(date -d "$2" +%s)) / 60)); echo "$cmd $2" >>"$STUB_CALLS" ;;
      esac
      if [ "$1" = --min-age ]; then age=(-mmin "+$minutes"); else age=(-mmin "-$minutes"); fi
      shift ;;
    --include | --format | --separator | --stats) shift ;;
    -*) ;;
    *) args+=("$1") ;;
  esac
  shift
done
matching() { find "$1" -maxdepth 1 -name 'openexam-*.dump' ${age[@]+"${age[@]}"}; }
remote() { printf '%s/%s' "$STUB_REMOTE" "${1#offsite:}"; }
case "$cmd" in
  copy)
    matching "$src" | while read -r f; do
      mkdir -p "$(remote "${args[1]}")"
      cp -p "$f" "$(remote "${args[1]}")/"
    done ;;
  copyto) mkdir -p "$STUB_REMOTE/env" ;;
  delete | lsf)
    dir=$(remote "${args[0]}")
    [ -d "$dir" ] || { echo "directory not found" >&2; exit 3; }
    if [ "$cmd" = delete ]; then
      matching "$dir" | while read -r f; do rm "$f"; done
    else
      matching "$dir" | sed 's|.*/||'
    fi ;;
esac
STUB
chmod +x "$scratch/bin/docker"

failures=0
check() { # check <description> <condition...>
  local what=$1
  shift
  if "$@"; then echo "ok   $what"; else
    echo "FAIL $what"
    sed 's/^/     | /' "$scratch/out"
    failures=$((failures + 1))
  fi
}
not() { ! "$@"; }

new_install() {
  fx=$(mktemp -d "$scratch/fx.XXXXXX")
  mkdir -p "$fx/scripts" "$fx/backups" "$fx/remote"
  cp "$repo/scripts/offsite.sh" "$fx/scripts/"
  : >"$fx/.rclone.conf"
  : >"$fx/.env.prod"
}
dump() { touch -d "$2 ago" "$1/openexam-$3.dump"; } # dump <dir> <age> <name>
remote_dump() { mkdir -p "$fx/remote/dumps"; dump "$fx/remote/dumps" "$1" "$2"; }
has() { [ -f "$fx/remote/dumps/openexam-$1.dump" ]; }
called() { grep -qx "$1" "$fx/calls"; }
said() { grep -q -- "$1" "$scratch/out"; }
push() {
  : >"$fx/calls"
  rc=0
  PATH="$scratch/bin:$PATH" STUB_REMOTE="$fx/remote" STUB_CALLS="$fx/calls" \
    bash "$fx/scripts/offsite.sh" push "$@" >"$scratch/out" 2>&1 || rc=$?
}

new_install
remote_dump '40 days' expired
remote_dump '2 days' recent
dump "$fx/backups" '2 hours' new
push
check "healthy: succeeds" test "$rc" = 0
check "healthy: new dump copied" has new
check "healthy: expired dump pruned" not has expired
check "healthy: recent dump kept" has recent

cutoffs() { sed -n "s/^$1 //p" "$fx/calls"; }
check "healthy: checked and pruned by the same cutoff" \
  test -n "$(cutoffs lsf)" -a "$(cutoffs lsf)" = "$(cutoffs delete)"

new_install
remote_dump '45 days' older
remote_dump '31 days' last-good
push
check "backups failing past retention: exits non-zero" test "$rc" != 0
check "backups failing past retention: nothing pruned" has older
check "backups failing past retention: last good dump kept" has last-good
check "backups failing past retention: says so" said "nothing pruned"
check "backups failing past retention: no OK line" not said "^OK:"
check "backups failing past retention: .env.prod still copied" called copyto

new_install
push
check "empty remote, no local dumps: exits non-zero" test "$rc" != 0
check "empty remote: no prune" not called delete

new_install
dump "$fx/backups" '10 minutes' first
push
check "first dump too young: exits non-zero (nothing is offsite yet)" test "$rc" != 0
check "first dump too young: says how to push it now" said -- --fresh
push --fresh
check "first dump with --fresh: succeeds" test "$rc" = 0
check "first dump with --fresh: copied" has first

new_install
remote_dump '40 days' expired
remote_dump '1 days' recent
STUB_FAIL=lsf push
check "listing fails: exits non-zero" test "$rc" != 0
check "listing fails: no prune" not called delete
check "listing fails: says so" said "cannot list"
STUB_FAIL=copy push
check "copy fails: exits non-zero" test "$rc" != 0
check "copy fails: no prune" not called delete

new_install
remote_dump '10 days' ten-days
OFFSITE_RETENTION_DAYS=7 push
check "custom retention, no dump that recent: nothing pruned" has ten-days

echo "── dumps that fail"
# pg_dump (through `compose exec`) behaves as $STUB_DUMP says.
cat >"$scratch/bin/pgdocker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$STUB_CALLS"
case "$*" in
  *pg_dump*)
    case "$STUB_DUMP" in
      ok) printf 'PGDMP complete' ;;
      dies) printf 'PGDMP part'; exit 7 ;;
      empty) ;;
      # The disk fills up and the docker CLI does not report it.
      full) trap '' XFSZ; head -c 100000 /dev/zero 2>/dev/null; exit 0 ;;
      term) printf 'PGDMP part'; kill -TERM "$PPID" ;;
      kill9) printf 'PGDMP part'; kill -KILL "$PPID" ;;
    esac ;;
  *" -s") cat >/dev/null ;; # the restore program on stdin
  *psql*) echo f ;;
esac
STUB
chmod +x "$scratch/bin/pgdocker"
mkdir "$scratch/pgbin"
ln -s "$scratch/bin/pgdocker" "$scratch/pgbin/docker"

new_dumper() {
  fx=$(mktemp -d "$scratch/fx.XXXXXX")
  mkdir -p "$fx/scripts/lib" "$fx/backups" "$fx/monitoring-data/textfile-collector" "$fx/secrets"
  cp "$repo/scripts/backup.sh" "$repo/scripts/pitr-restore.sh" "$fx/scripts/"
  cp "$repo"/scripts/lib/*.sh "$fx/scripts/lib/"
  echo 'WALG_STORAGE_BACKEND=sftp' >"$fx/.env.prod"
  dump "$fx/backups" '40 days' expired
}
dump_with() { # dump_with <mode> <script> [args...]
  : >"$fx/calls"
  rc=0
  # The subshell keeps the shell's "Killed" notice and ulimit to itself.
  {
    (
      [ "$1" != full ] || ulimit -f 8
      PATH="$scratch/pgbin:$PATH" STUB_DUMP="$1" STUB_CALLS="$fx/calls" bash "$fx/scripts/$2" "${@:3}"
    ) >"$scratch/out" 2>&1 </dev/null || rc=$?
  } 2>/dev/null
}
# Every reader (offsite.sh, restore, status, pg-upgrade.sh) goes by this name.
dumps() { find "$fx/backups" -name 'openexam-*.dump' | wc -l | tr -d ' '; }
partials() { find "$fx/backups" -type f ! -name 'openexam-*.dump' | wc -l | tr -d ' '; }
metric() { [ -f "$fx/monitoring-data/textfile-collector/pg_dump_backup.prom" ]; }

for case in dies:7 empty:1 full:any term:143 kill9:137; do
  mode=${case%:*} want=${case#*:}
  new_dumper
  dump_with "$mode" backup.sh
  if [ "$want" = any ]; then check "backup, $mode: fails" test "$rc" != 0
  else check "backup, $mode: exits $want" test "$rc" = "$want"; fi
  check "backup, $mode: no dump left, old one not pruned" test "$(dumps)" = 1
  check "backup, $mode: no success metric" not metric
  [ "$mode" = kill9 ] || check "backup, $mode: partial file removed" test "$(partials)" = 0
done

# Still $fx of the kill -9 case: its leftover goes once it is a day old.
check "kill -9: leftover is not named like a dump" test "$(partials)" = 1
dump_with ok backup.sh
check "next backup: a fresh leftover (maybe another run's) stays" test "$(partials)" = 1
find "$fx/backups" -type f ! -name '*.dump' -exec touch -d '2 days ago' {} +
new=$(find "$fx/backups" -name 'openexam-*.dump')
mv "$new" "$fx/backups/openexam-earlier.dump"
dump_with ok backup.sh
check "next backup: a day-old leftover is removed" test "$(partials)" = 0

new_dumper
dump_with ok backup.sh
check "backup: succeeds" test "$rc" = 0
check "backup: one new dump, expired one pruned" test "$(dumps)" = 1
check "backup: reports the final file" grep -Eq '^OK: \./backups/openexam-[0-9-]+\.dump ' "$scratch/out"
new=$(find "$fx/backups" -name 'openexam-*.dump')
check "backup: complete" test "$(cat "$new")" = "PGDMP complete"
check "backup: private" test "$(stat -c %a "$new")" = 600
check "backup: success metric written" metric

for mode in dies empty full term kill9; do
  new_dumper
  dump_with "$mode" pitr-restore.sh --latest --yes-i-am-sure
  check "safety dump, $mode: restore aborts" test "$rc" != 0
  check "safety dump, $mode: no dump left" test "$(dumps)" = 1
  check "safety dump, $mode: nothing stopped" not grep -q ' stop ' "$fx/calls"
done
new_dumper
dump_with ok pitr-restore.sh --latest --yes-i-am-sure
check "safety dump: restore runs" test "$rc" = 0
check "safety dump: kept under a dump name" test "$(dumps)" = 2
check "safety dump: no partial file" test "$(partials)" = 0

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All offsite and dump checks passed."
