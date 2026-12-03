#!/usr/bin/env bash
# Self-test for scripts/lib/prometheus-config.sh: deploy.sh must recreate
# Prometheus only when its config changed, validate before recreating, and
# never record a fingerprint for a config that was not applied.
# `docker compose` is replaced by a stub that records each call.
set -euo pipefail
cd "$(dirname "$0")/.."

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

PROMETHEUS_CONFIG_DIR="$scratch/prometheus"
PROMETHEUS_CONFIG_STATE="$scratch/state"
mkdir -p "$PROMETHEUS_CONFIG_DIR/rules" "$PROMETHEUS_CONFIG_DIR/targets"
echo 'global: {}' >"$PROMETHEUS_CONFIG_DIR/prometheus.yml"
echo 'groups: []' >"$PROMETHEUS_CONFIG_DIR/rules/alerts.yml"
echo '[]' >"$PROMETHEUS_CONFIG_DIR/targets/probe.json"

# shellcheck source=scripts/lib/prometheus-config.sh
. scripts/lib/prometheus-config.sh

calls="$scratch/calls"
running=1 validate_rc=0 recreate_rc=0
fake_compose() {
  echo "$*" >>"$calls"
  case "$*" in
    "ps -q prometheus") if [ "$running" = 1 ]; then echo 0123abcd; fi ;;
    *"check config"*) return "$validate_rc" ;;
    *"--force-recreate"*) return "$recreate_rc" ;;
  esac
}
COMPOSE=(fake_compose)

failures=0
run() { : >"$calls"; rc=0; prometheus_sync_config >/dev/null 2>&1 || rc=$?; }
check() { # check <description> <condition...>
  local what=$1
  shift
  if "$@"; then echo "ok   $what"; else
    echo "FAIL $what"
    failures=$((failures + 1))
  fi
}
validated() { grep -q "check config" "$calls"; }
recreated() { grep -q -- "--force-recreate --no-deps prometheus" "$calls"; }
not() { ! "$@"; }
state_is() { [ "$(cat "$PROMETHEUS_CONFIG_STATE" 2>/dev/null)" = "$1" ]; }

running=0
run
check "monitoring not running: nothing validated or recreated" not validated
check "monitoring not running: no state written" not test -f "$PROMETHEUS_CONFIG_STATE"
running=1

run
check "first deploy: validates" validated
check "first deploy: recreates" recreated
check "first deploy: records fingerprint" state_is "$(prometheus_config_fingerprint)"

run
check "unchanged config: not validated" not validated
check "unchanged config: not recreated" not recreated

echo 'groups: [{name: x, rules: []}]' >"$PROMETHEUS_CONFIG_DIR/rules/alerts.yml"
run
check "changed rule file: recreates" recreated
check "changed rule file: records new fingerprint" state_is "$(prometheus_config_fingerprint)"

echo '[]' >"$PROMETHEUS_CONFIG_DIR/targets/extra.json"
run
check "added target file: recreates" recreated

before=$(cat "$PROMETHEUS_CONFIG_STATE")
echo 'global: {broken' >"$PROMETHEUS_CONFIG_DIR/prometheus.yml"
validate_rc=1
run
check "invalid config: not recreated" not recreated
check "invalid config: returns 0 (never blocks the deploy)" test "$rc" = 0
check "invalid config: fingerprint not recorded" state_is "$before"
run
check "invalid config: retried on the next deploy" validated
validate_rc=0

recreate_rc=1
run
check "failed recreate: returns non-zero" test "$rc" != 0
check "failed recreate: fingerprint not recorded" state_is "$before"
recreate_rc=0

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All prometheus-config checks passed."
