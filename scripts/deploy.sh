#!/usr/bin/env bash
# One-command production deploy (PRD §15.3): build images, run migrations,
# roll the stack, then reload nginx so it re-resolves the web replica IPs
# (its upstream DNS is resolved once at startup and goes stale after
# containers are replaced). Exit status 3: the migration step failed, and web
# and ws-backend were not replaced.
set -euo pipefail
cd "$(dirname "$0")/.."

source scripts/lib/production-compose.sh
source scripts/lib/failed-migrations.sh
# The monitoring services are behind a compose profile (opt-in). Once
# scripts/setup-monitoring.sh has rendered alertmanager's config, deploys
# include them so their images and definitions stay current like the rest.
if [ -f monitoring/alertmanager/alertmanager.yml ]; then
  COMPOSE+=(--profile monitoring)
fi

[ -f .env.prod ] || { echo "ERROR: .env.prod missing (copy .env.example)"; exit 1; }
require_walg_secrets
[ -e certs/live/openexam/fullchain.pem ] || {
  echo "ERROR: no TLS cert at certs/live/openexam/ — see DEPLOYMENT.md (bootstrap)"; exit 1
}

# The web tier refuses to boot without valid values for these (lib/env.ts:
# /datenschutz and /impressum must name the school). Checked here, before
# anything is built or rolled, so a bad value stops the deploy instead of
# crash-looping the replicas that are currently serving. The rules mirror
# lib/env.ts: PLACEHOLDER_RE for the required keys, and zod's email regex
# (z.string().email()) for the two address fields.
legal_placeholder_re='^(sk[-_]?)?(change[-_]?me|changeme|your[-_][a-z0-9-]+|example|placeholder|todo|dummy)$'
legal_email_re="^([A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$"
legal_value() {
  grep -E "^$1=" .env.prod | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true
}
bad_legal=()
for key in LEGAL_CONTROLLER_NAME LEGAL_CONTROLLER_ADDRESS LEGAL_CONTACT_EMAIL LEGAL_HOSTING_PROVIDER; do
  value=$(legal_value "$key")
  if [ -z "$value" ]; then
    bad_legal+=("$key (missing)")
  elif printf '%s' "$value" | grep -qiE "$legal_placeholder_re"; then
    bad_legal+=("$key (still a placeholder)")
  fi
done
for key in LEGAL_CONTACT_EMAIL LEGAL_DPO_EMAIL; do
  value=$(legal_value "$key")
  if [ -n "$value" ] && ! printf '%s' "$value" | grep -qE "$legal_email_re"; then
    bad_legal+=("$key (not an email address)")
  fi
done
if [ "${#bad_legal[@]}" -gt 0 ]; then
  echo "ERROR: fix these in .env.prod first (shown on /datenschutz and /impressum):"
  printf '         %s\n' "${bad_legal[@]}"
  echo "       See the 'Datenschutzerklärung & Impressum' section of .env.example, then re-run."
  exit 1
fi

# Same reasoning for the school email domains: lib/env.ts refuses to boot on
# a malformed domain or one listed as both student and teacher. The check is
# shared with the install wizard (oe_school_domains_issue in common.sh).
# shellcheck source=scripts/lib/env-file.sh
source scripts/lib/env-file.sh
# shellcheck source=scripts/cli/common.sh
source scripts/cli/common.sh
if ! domain_issue=$(oe_school_domains_issue \
  "$(env_get SCHOOL_STUDENT_DOMAINS .env.prod)" "$(env_get SCHOOL_TEACHER_DOMAINS .env.prod)"); then
  echo "ERROR: fix SCHOOL_STUDENT_DOMAINS / SCHOOL_TEACHER_DOMAINS in .env.prod first:"
  echo "         $domain_issue"
  exit 1
fi

# The redis service now mounts valkey_data, not redis_data (see its comment in
# docker-compose.prod.yml). Deploying before scripts/valkey-migrate.sh has run
# would start Valkey on a fresh, empty volume — dropping the Cap site key
# registration and anything else still in Redis 7 — so refuse instead.
if docker volume inspect openexam-prod_redis_data >/dev/null 2>&1 \
  && ! docker volume inspect openexam-prod_valkey_data >/dev/null 2>&1; then
  echo "ERROR: redis_data exists but valkey_data does not — the Valkey migration hasn't run."
  echo "       Run ./scripts/valkey-migrate.sh --rehearse, then --yes-i-am-sure (DEPLOYMENT.md)."
  exit 1
fi

# Tag this build with the commit it came from. Compose reads IMAGE_TAG from the
# process environment (which wins over --env-file), so `build` produces
# openexam-web:<sha> instead of overwriting whatever is currently deployed —
# that surviving previous image is the whole basis of scripts/rollback.sh.
#
# Locally built images only. The pulled ones stay digest-pinned in the compose
# file and are unaffected by this. openexam-postgres is also built locally
# but is deliberately excluded here — its image tag in docker-compose.prod.yml
# is fixed at :latest, not ${IMAGE_TAG}, so it never gets recreated by an
# ordinary app deploy (see that service's comment). `compose build` tags it
# straight to :latest itself; there is no per-commit tag to move or prune.
BUILT_IMAGES=(openexam-web openexam-migrate openexam-ws-backend)
KEEP_TAGS=5
DEPLOY_HISTORY=.deploy-history

IMAGE_TAG=$(git rev-parse --short HEAD)
export IMAGE_TAG
if [ -n "$(git status --porcelain)" ]; then
  # The tag would name a commit that does not describe what was built, and
  # rollback.sh's migration guard resolves migrations from exactly that commit.
  echo "ERROR: working tree is dirty — commit or stash before deploying."
  echo "       (IMAGE_TAG comes from the commit SHA; a dirty tree makes it a lie.)"
  exit 1
fi
echo "Deploying ${IMAGE_TAG}."

"${COMPOSE[@]}" build

# The new release's migrations run on their own, before `up` touches web or
# ws-backend: if one fails, the old containers keep serving. (`run` first starts
# postgres and waits until it is healthy, so this also works on a fresh host.)
# From here to the end of the roll the old code runs against the new schema;
# migrations have to be expand/contract for that, as rollback.sh needs anyway.
# `up` below runs the migrate service again, with nothing left to apply.
if ! "${COMPOSE[@]}" run --rm -T migrate </dev/null; then
  echo >&2
  echo "ERROR: the database migration step failed (output above). web and ws-backend were" >&2
  echo "       not replaced, and nothing was recorded in $DEPLOY_HISTORY. What was already" >&2
  echo "       applied to the database stays applied." >&2
  if ! failed=$(failed_migrations); then
    echo "       Could not ask the database whether a failed migration is recorded." >&2
  elif [ -z "$failed" ]; then
    echo "       No failed migration is recorded. Fix the cause and run ./scripts/deploy.sh again." >&2
  else
    failed_migration_help "$IMAGE_TAG" "$failed" >&2
    echo "Finally fix the migration (or the data it tripped over), commit, and run ./scripts/deploy.sh again." >&2
  fi
  exit 3
fi

# Move :latest to what was just built (only now that it has migrated), so a
# bare `docker compose up` (without IMAGE_TAG in the environment) keeps
# resolving to the current deploy rather than to whatever happened to be tagged
# latest first.
for image in "${BUILT_IMAGES[@]}"; do
  docker tag "${image}:${IMAGE_TAG}" "${image}:latest"
done

# Before the roll, not after it, and only when the config changed: a
# Prometheus recreated mid-roll pages ContainerDown for replicas that no
# longer exist. See scripts/lib/prometheus-config.sh.
source scripts/lib/prometheus-config.sh
prometheus_sync_config || {
  echo "WARNING: recreating Prometheus failed — monitoring may be down;" >&2
  echo "         the app deploy continues. Check: ${COMPOSE_CMD} ps prometheus" >&2
}

# Cap 4 refuses site-key secrets stored by Cap 3.1.10 or older: every sign-in
# and sign-up would fail the captcha until the secret is reset. Bring cap up
# first, reset it, and let the `up -d` below hand web the new CAP_SECRET_KEY.
# Anything other than the hash of the current secret counts, so an interrupted
# run heals too.
site_key=$(env_get NEXT_PUBLIC_CAP_WIDGET_ENDPOINT .env.prod | cut -d/ -f3)
if [ -n "$site_key" ] && [ -n "$("${COMPOSE[@]}" ps -q redis 2>/dev/null)" ]; then
  cap_hash=$("${COMPOSE[@]}" exec -T redis valkey-cli hget "cap:key:${site_key}" secretHash 2>/dev/null | tr -d '\r\n' || true)
  want_hash="sha256:$(printf '%s' "$(env_get CAP_SECRET_KEY .env.prod)" | sha256sum | cut -d' ' -f1)"
  if [ -n "$cap_hash" ] && [ "$cap_hash" != "$want_hash" ]; then
    echo "Resetting the Cap site key's secret (cap would reject the one in .env.prod)..."
    "${COMPOSE[@]}" up -d --wait --wait-timeout 120 cap
    OE_CAP_FROM_DEPLOY=1 ./scripts/create-cap-site-key.sh
  fi
fi

"${COMPOSE[@]}" up -d --remove-orphans

"${COMPOSE[@]}" exec nginx nginx -s reload

# nginx-log-exporter runs with `network_mode: "service:nginx"`, so whenever the
# `up -d` above recreated (or restarted) nginx, the exporter is left in a
# network namespace that no longer exists: still `Up`, but nothing listens on
# :4040, the nginx-log scrape fails and ContainerDown pages every two minutes
# until someone notices. `restart: unless-stopped` does not save it — the
# process never exits. Probe the port from inside nginx's namespace (where the
# exporter is supposed to live) and recreate the exporter alone if it is not
# there; recreating it joins the current nginx namespace. (DEPLOYMENT.md,
# "Recreating single containers by hand".)
exporter_listening() {
  local _
  for _ in 1 2 3 4 5; do
    if "${COMPOSE[@]}" exec -T nginx \
        wget -q -T 2 -O /dev/null http://127.0.0.1:4040/metrics 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}
if [ -n "$("${COMPOSE[@]}" ps -q nginx-log-exporter 2>/dev/null)" ]; then
  if ! exporter_listening; then
    echo "nginx-log-exporter is detached from nginx's network namespace — recreating it..."
    "${COMPOSE[@]}" up -d --force-recreate --no-deps nginx-log-exporter
    if ! exporter_listening; then
      # Not fatal, same reasoning as the Prometheus block below.
      echo "WARNING: nginx-log-exporter still not answering on nginx:4040." >&2
      echo "         Check: ${COMPOSE[*]} logs nginx-log-exporter" >&2
    fi
  fi
fi

source scripts/lib/pitr-state.sh

# Recorded after the deploy succeeds, never before: rollback.sh reads this file
# to find "the previous deploy", and a tag that failed on the way up is not one.
# Appending (rather than tracking only the last) keeps more than one step back
# available when a regression is noticed late.
printf '%s %s\n' "$IMAGE_TAG" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$DEPLOY_HISTORY"

# Keep the last few builds and drop the rest. Untagging is all that happens
# here — Docker reclaims the layers on its own once nothing references them,
# and :latest plus any running container keep the current images alive
# regardless of where they fall in this list.
#
# Which tags to keep comes from DEPLOY_HISTORY, not `docker images` output
# order: when a component is unchanged between deploys, the build cache
# reuses the same image ID and just adds a new tag, so several recent tags
# share old creation metadata and `docker images`' age-based ordering does
# not reflect deployment order — pruning by it can drop a tag that
# DEPLOY_HISTORY still advertises as available.
keep_tags=$(awk -v keep="$KEEP_TAGS" '{ tags[NR] = $1 }
  END {
    n = 0
    for (i = NR; i >= 1 && n < keep; i--) {
      if (!(tags[i] in seen)) { seen[tags[i]] = 1; print tags[i]; n++ }
    }
  }' "$DEPLOY_HISTORY")

for image in "${BUILT_IMAGES[@]}"; do
  docker images --format '{{.Tag}}' "$image" \
    | grep -v '^latest$' \
    | while read -r old_tag; do
        if ! grep -qxF "$old_tag" <<< "$keep_tags"; then
          docker rmi "${image}:${old_tag}" >/dev/null 2>&1 || true
        fi
      done
done

echo "Deployed ${IMAGE_TAG}. Status:"
"${COMPOSE[@]}" ps

# Warn (not fail) when the Cap site key baked into the web image isn't
# registered in cap yet: the captcha gates (sign-up, sign-in, access-code
# join) answer 404 until scripts/create-cap-site-key.sh runs and the image is
# rebuilt. A mismatch shows up as a silent captcha failure, so surface it here
# at every deploy instead of leaving it to the first puzzled user.
site_key=$(grep '^NEXT_PUBLIC_CAP_WIDGET_ENDPOINT=' .env.prod 2>/dev/null | cut -d= -f2- | cut -d/ -f3)
if [ -n "$site_key" ]; then
  registered=$("${COMPOSE[@]}" exec -T redis valkey-cli --scan --pattern "cap:key:*" 2>/dev/null \
    | grep -c "^cap:key:${site_key}$" || true)
  if [ "$registered" -eq 0 ]; then
    echo
    echo "NOTE: Cap site key ${site_key} is not registered in cap yet — captcha gates will 404."
    echo "      Run ./scripts/create-cap-site-key.sh and deploy again."
  fi
fi
