# shellcheck shell=bash
# Recreate Prometheus only when its configuration on disk has changed since it
# was last (re)created by deploy.sh. Sourced by scripts/deploy.sh; expects the
# COMPOSE array from scripts/lib/production-compose.sh and the repo root as
# the working directory.
#
# Why recreate at all: prometheus.yml is bind-mounted as a single FILE, and
# Docker binds a file by inode. `git pull` replaces the file rather than
# writing in place, so the running container keeps serving the old inode — a
# /-/reload would faithfully re-read the stale config. Compose will not
# recreate the service on its own either: its image, service definition and
# mount paths are all unchanged by an app deploy. Before deploy.sh did this, a
# scrape job or alert rule added in a commit stayed inert on every host until
# someone recreated Prometheus by hand. (DEPLOYMENT.md, "Recreating single
# containers by hand".)
#
# Why only on change: recreating it on EVERY deploy raced the web roll. The
# old Prometheus recorded `up == 0` for a replica that was being replaced and
# was then killed before it could write that target's staleness marker; the
# new one never scraped the target, so nothing ended the series. `up == 0`
# stayed visible for the 5-minute lookback and ContainerDown (critical) paged
# for a replica that no longer existed. A Prometheus that keeps running
# through the roll retires the vanished targets itself.
#
# The fingerprint covers everything Prometheus reads from the repo:
# prometheus.yml, the rule files and the file_sd target files. It is recorded
# only after a recreate succeeds, so a failed validation retries next deploy.

PROMETHEUS_CONFIG_DIR=${PROMETHEUS_CONFIG_DIR:-monitoring/prometheus}
# Host-local state, like .deploy-history (gitignored).
PROMETHEUS_CONFIG_STATE=${PROMETHEUS_CONFIG_STATE:-.deploy-prometheus-config}

prometheus_config_fingerprint() {
  (
    cd "$PROMETHEUS_CONFIG_DIR" &&
      find prometheus.yml rules targets -type f -print0 2>/dev/null |
        LC_ALL=C sort -z |
        xargs -0 sha256sum
  ) | sha256sum | cut -d' ' -f1
}

# Prints what it does; returns 0 unless the recreate itself fails. A config
# that fails validation is NOT fatal: monitoring must never block an app
# deploy, so Prometheus keeps its previous config and the next deploy retries.
prometheus_sync_config() {
  if [ -z "$("${COMPOSE[@]}" ps -q prometheus 2>/dev/null)" ]; then
    # Opt-in monitoring stack (scripts/setup-monitoring.sh) not running.
    return 0
  fi

  local want have=""
  want=$(prometheus_config_fingerprint)
  [ -f "$PROMETHEUS_CONFIG_STATE" ] && have=$(cat "$PROMETHEUS_CONFIG_STATE")
  if [ "$want" = "$have" ]; then
    echo "Prometheus config unchanged — leaving Prometheus running."
    return 0
  fi

  # Validate the files ON DISK in a one-off container: `exec` into the running
  # one would check the stale prometheus.yml inode described above.
  echo "Validating Prometheus config..."
  if ! "${COMPOSE[@]}" run --rm --no-deps -T --entrypoint promtool prometheus \
    check config /etc/prometheus/prometheus.yml; then
    echo "WARNING: Prometheus config failed validation — NOT recreating." >&2
    echo "         Monitoring is running the previous config; fix and re-run." >&2
    return 0
  fi

  echo "Recreating Prometheus to pick up config and rule changes..."
  "${COMPOSE[@]}" up -d --force-recreate --no-deps prometheus || return 1
  printf '%s\n' "$want" >"$PROMETHEUS_CONFIG_STATE"
}
