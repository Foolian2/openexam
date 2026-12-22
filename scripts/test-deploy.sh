#!/usr/bin/env bash
# Self-test for the failed-migration path of scripts/deploy.sh, rollback.sh and
# `./openexam update`: the new release migrates before web/ws-backend are
# replaced, and a recorded failed migration is never rolled into (P3009).
# `docker` is replaced by a stub that records each call; the fixture is a
# throwaway git checkout holding copies of the real scripts.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/bin"
cat >"$scratch/bin/docker" <<'STUB'
#!/usr/bin/env bash
if [ "$1" != compose ]; then
  echo "$*" >>"$STUB/calls"
  [ "$1" != images ] || printf 'latest\nolder\n'
  [ "$1" != volume ] # no redis_data volume
  exit
fi
shift
while case "$1" in -f | --env-file | --profile) true ;; *) false ;; esac; do shift 2; done
echo "${IMAGE_TAG:-unset} $*" >>"$STUB/calls"
case "$*" in
  *"migrate resolve --rolled-back"*) : >"$STUB/failed" ;;
  "run --rm -T migrate")
    if [ "${STUB_MIGRATE_RC:-0}" != 0 ]; then
      printf '%s' "${STUB_FAILS:-}" >"$STUB/failed"
      exit "$STUB_MIGRATE_RC"
    fi ;;
  "up -d --remove-orphans")
    # `up` runs the migrate service too (a no-op after a successful run).
    if [ "${STUB_MIGRATE_RC:-0}" != 0 ]; then
      printf '%s' "${STUB_FAILS:-}" >"$STUB/failed"
      exit 1
    fi ;;
  "ps -a migrate "*) echo 0 ;;
  *"finished_at IS NULL"*) cat "$STUB/failed" ;;
  *"finished_at IS NOT NULL"*) cat "$STUB/applied" ;;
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
said() { grep -qF -- "$1" "$scratch/out"; }
called() { grep -qE -- "$1" "$STUB/calls"; }
line_of() { grep -nE -- "$1" "$STUB/calls" | head -n 1 | cut -d: -f1; }
in_order() { # in_order <pattern>...: each first occurs after the one before
  local last=0 n p
  for p in "$@"; do
    n=$(line_of "$p")
    [ -n "$n" ] && [ "$n" -gt "$last" ] || return 1
    last=$n
  done
}
g() { git -C "$fx" -c user.name=t -c user.email=t@example.org -c commit.gpgsign=false "$@"; }
commit() {
  g add -A
  g commit -qm "$1"
  g rev-parse --short HEAD
}
migration() {
  mkdir -p "$fx/prisma/migrations/$1"
  echo 'SELECT 1;' >"$fx/prisma/migrations/$1/migration.sql"
}

# Two releases already deployed (v1, then v2 which is running) and a third,
# checked out, that adds a migration.
new_install() {
  fx=$(mktemp -d "$scratch/fx.XXXXXX")
  STUB=$(mktemp -d "$scratch/stub.XXXXXX")
  : >"$STUB/calls"
  : >"$STUB/failed"
  echo 20260101000000_one >"$STUB/applied"
  mkdir -p "$fx/certs/live/openexam"
  : >"$fx/certs/live/openexam/fullchain.pem"
  cp -R "$repo/scripts" "$repo/openexam" "$fx/"
  printf '%s\n' .env.prod .deploy-history certs >"$fx/.gitignore"
  cat >"$fx/.env.prod" <<'ENV'
WALG_STORAGE_BACKEND=disabled
LEGAL_CONTROLLER_NAME=Kantonsschule Musterstadt
LEGAL_CONTROLLER_ADDRESS=Musterstrasse 1, 8000 Musterstadt
LEGAL_CONTACT_EMAIL=datenschutz@example-school.ch
LEGAL_HOSTING_PROVIDER=Hetzner Online GmbH
NEXT_PUBLIC_CAP_WIDGET_ENDPOINT=
ENV
  git -C "$fx" init -q
  migration 20260101000000_one
  v1=$(commit v1)
  echo two >"$fx/release"
  v2=$(commit v2)
  migration 20260201000000_bad
  v3=$(commit v3)
  printf '%s x\n' "$v1" "$v2" >"$fx/.deploy-history"
}
run() { # run <script> [args...]
  rc=0
  PATH="$scratch/bin:$PATH" STUB="$STUB" OE_LOG="$scratch/log" \
    bash "$fx/$1" "${@:2}" >"$scratch/out" 2>&1 </dev/null || rc=$?
}
history_is() { [ "$(cut -d' ' -f1 "$fx/.deploy-history" | tr '\n' ' ')" = "$* " ]; }
roll='up -d.*(--remove-orphans|web)'

echo "── deploy.sh"
new_install
run scripts/deploy.sh
check "successful deploy: exits 0" test "$rc" = 0
check "successful deploy: build, migrate, :latest, up, nginx reload" \
  in_order " build$" "run --rm -T migrate" "^tag openexam-web:$v3 openexam-web:latest" \
  "up -d --remove-orphans" "exec nginx nginx -s reload"
check "successful deploy: recorded" history_is "$v1" "$v2" "$v3"

new_install
STUB_MIGRATE_RC=1 STUB_FAILS=20260201000000_bad run scripts/deploy.sh
check "failed migration: exits 3" test "$rc" = 3
check "failed migration: the migrate step ran" called "run --rm -T migrate"
check "failed migration: nothing is brought up" not called "$roll"
check "failed migration: :latest not moved" not called "^tag "
check "failed migration: not recorded" history_is "$v1" "$v2"
check "failed migration: names it" said "20260201000000_bad"
check "failed migration: prints the resolve command" \
  said "run --rm --no-deps migrate pnpm prisma migrate resolve --rolled-back 20260201000000_bad"

new_install
STUB_MIGRATE_RC=1 run scripts/deploy.sh
check "migrate step fails without a record: exits 3" test "$rc" = 3
check "migrate step fails without a record: no up" not called "$roll"
check "migrate step fails without a record: says so" said "No failed migration is recorded"

echo "── rollback.sh"
new_install
run scripts/rollback.sh
check "no failed migration: rolls to the previous deploy" called "^$v1 up -d --no-build web ws-backend"
check "no failed migration: nothing resolved" not called "migrate resolve"

new_install
echo 20260201000000_bad >"$STUB/failed"
run scripts/rollback.sh
check "failed migration: refuses" test "$rc" != 0
check "failed migration: nothing is brought up" not called "$roll"
check "failed migration: nothing resolved" not called "migrate resolve"
check "failed migration: names it" said "20260201000000_bad"
check "failed migration: offers the flag" said "--resolve-failed-migration"
# The printed command, run as an operator would paste it.
cmd=$(grep -F "migrate resolve --rolled-back" "$scratch/out" | head -n 1 || true)
: >"$STUB/calls"
(cd / && PATH="$scratch/bin:$PATH" STUB="$STUB" bash -c "$cmd") >/dev/null 2>&1 || true
check "failed migration: printed command resolves with the last good image" \
  called "^$v2 run --rm --no-deps migrate pnpm prisma migrate resolve --rolled-back 20260201000000_bad"

new_install
echo 20260201000000_bad >"$STUB/failed"
run scripts/rollback.sh --force
check "--force alone does not get past a failed migration" not called "$roll"

new_install
echo 20260201000000_bad >"$STUB/failed"
run scripts/rollback.sh --resolve-failed-migration
check "--resolve-failed-migration: succeeds" test "$rc" = 0
# v2, the last successful deploy, is what was running — not the one before it.
check "--resolve-failed-migration: resolves, then brings up the last good deploy" \
  in_order "^$v2 run .*resolve --rolled-back 20260201000000_bad" "^$v2 up -d --no-build web ws-backend"

new_install
echo 20260201000000_bad >"$STUB/failed"
printf '%s\n' 20260101000000_one 20260115000000_extra >"$STUB/applied"
run scripts/rollback.sh --resolve-failed-migration
check "database also ahead, no --force: refuses" test "$rc" != 0
check "database also ahead, no --force: nothing resolved or started" not called "resolve|$roll"

echo "── ./openexam update"
# deploy.sh and rollback.sh are replaced: only the update command is under test.
update() { # update <deploy.sh exit code>
  new_install
  printf '#!/usr/bin/env bash\nexit %s\n' "$1" >"$fx/scripts/deploy.sh"
  printf '#!/usr/bin/env bash\necho "rollback $*" >>"$STUB/calls"\n' >"$fx/scripts/rollback.sh"
  chmod +x "$fx/scripts/deploy.sh" "$fx/scripts/rollback.sh"
  commit stubs >/dev/null
  git init -q --bare "$fx.origin"
  g remote add origin "$fx.origin"
  g -c push.negotiate=false push -q origin HEAD
  g reset -q --hard HEAD~1
  git -C "$fx" status --porcelain >/dev/null
  run openexam update --yes
}

update 3
check "update, migration failed: exits non-zero" test "$rc" != 0
check "update, migration failed: no rollback" not called "^rollback"
check "update, migration failed: says the old version still serves" said "$v2 keeps serving"

update 1
check "update, later failure: still offers (and unattended, runs) the rollback" called "^rollback $v2"

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All deploy/rollback checks passed."
