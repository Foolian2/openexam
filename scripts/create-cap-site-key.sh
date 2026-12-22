#!/usr/bin/env bash
# Create the Cap CAPTCHA site key via cap's admin API and write the real
# values into .env.prod (NEXT_PUBLIC_CAP_WIDGET_ENDPOINT + CAP_SECRET_KEY).
# This replaces the old SSH-tunnel-to-the-dashboard workflow: the admin API
# lives at /server/* inside the Docker network and authenticates with a login
# session created from CAP_ADMIN_KEY — no port publishing, no browser.
#
# Requires the stack to be up (cap + redis running) and .env.prod to exist.
# Idempotent: if the site key already baked into .env.prod is registered in
# cap, no key is created. Its secret is reset if cap would reject the one in
# .env.prod: Cap 4 refuses secrets stored by Cap 3.1.10 or older. The site
# key itself stays. Either way the key gets a class-sized rate limit if
# it has none yet (see CAP_RATELIMIT_* below); a limit already set, e.g. in
# cap's dashboard, is left alone, and so is a dashboard global limit that
# already admits at least that rate. After a NEW key, REDEPLOY — the widget
# endpoint is baked into the web image at build time — and after a reset
# SECRET too, so web picks it up (deploy.sh does both by itself on an upgrade):
#   ./scripts/create-cap-site-key.sh && ./scripts/deploy.sh
#
# Development (`./openexam install local` with the real captcha): point it at
# the dev stack and .env instead — then restart `pnpm dev`, which reads the
# endpoint at startup:
#   OE_COMPOSE_FILE=docker-compose.yml OE_ENV_FILE=.env ./scripts/create-cap-site-key.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# shellcheck source=scripts/lib/env-file.sh
. scripts/lib/env-file.sh

ENV_FILE="${OE_ENV_FILE:-.env.prod}"
[ -f "$ENV_FILE" ] || { echo "ERROR: $ENV_FILE missing (scripts/gen-env-prod.sh)"; exit 1; }
if [ -n "${OE_COMPOSE_FILE:-}" ]; then
  COMPOSE=(docker compose -f "$OE_COMPOSE_FILE" --env-file "$ENV_FILE")
else
  # shellcheck source=scripts/lib/production-compose.sh
  source scripts/lib/production-compose.sh
fi

endpoint=$(env_get NEXT_PUBLIC_CAP_WIDGET_ENDPOINT "$ENV_FILE")
site_key=$(printf '%s' "$endpoint" | cut -d/ -f3)
[ -n "$site_key" ] || { echo "ERROR: no site key in NEXT_PUBLIC_CAP_WIDGET_ENDPOINT ($ENV_FILE)"; exit 1; }

cap_id=$("${COMPOSE[@]}" ps -q cap)
[ -n "$cap_id" ] || { echo "ERROR: cap service not running — run ./scripts/deploy.sh first"; exit 1; }

# Cap rate-limits per client IP, and a school sends a whole class through one
# NAT address. Its default (30 requests per 5 s) refuses a class signing in
# together; one sign-in costs the widget 2-3 cap requests (a prefetched
# challenge, the challenge, the redeem), so this admits about 200 students per
# minute — the same cohort lib/auth.ts's per-IP sign-in rule is sized for.
# The proof-of-work, not this limit, is what makes each attempt expensive.
CAP_RATELIMIT_MAX=600
CAP_RATELIMIT_MS=60000

# Already registered? Then only its rate limit may need setting.
create=1
if "${COMPOSE[@]}" exec -T redis valkey-cli --scan --pattern "cap:key:*" 2>/dev/null \
  | grep -q "^cap:key:${site_key}$"; then
  create=0
fi

# Exported and passed to docker by NAME, so the value never appears on a
# command line (/proc/<pid>/cmdline) — the convention the rest of the CLI keeps.
CAP_ADMIN_KEY=$(env_get CAP_ADMIN_KEY "$ENV_FILE")
CAP_SECRET_KEY=$(env_get CAP_SECRET_KEY "$ENV_FILE")
export CAP_ADMIN_KEY CAP_SECRET_KEY
# What cap has on file for the key's secret; empty when the key is new.
CAP_STORED_HASH=$("${COMPOSE[@]}" exec -T redis valkey-cli hget "cap:key:${site_key}" secretHash 2>/dev/null | tr -d '\r\n')
export CAP_STORED_HASH
out=$(mktemp); chmod 600 "$out"; trap 'rm -f "$out" "$err"' EXIT
err=$(mktemp); chmod 600 "$err"

# The cap container is bun-based (its entrypoint runs `bun run …`), so its own
# bun does the admin API calls — no extra tooling on the host or in other
# containers. The site key/secret are written to a 0600 temp file, never echoed.
if ! docker exec -e CAP_ADMIN_KEY -e CAP_SECRET_KEY -e CAP_STORED_HASH -e CAP_CREATE="$create" -e CAP_SITE_KEY="$site_key" \
  -e CAP_RATELIMIT_MAX="$CAP_RATELIMIT_MAX" -e CAP_RATELIMIT_MS="$CAP_RATELIMIT_MS" \
  "$cap_id" bun -e '
  const base = "http://localhost:3000";
  const login = await (await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ admin_key: process.env.CAP_ADMIN_KEY }),
  })).json();
  if (!login.success) { console.error("cap login failed — wrong CAP_ADMIN_KEY?"); process.exit(1); }
  const auth = btoa(JSON.stringify({ token: login.session_token, hash: login.hashed_token }));
  const headers = { "content-type": "application/json", authorization: `Bearer ${auth}` };

  let siteKey = process.env.CAP_SITE_KEY;
  let secretKey = "-";
  if (process.env.CAP_CREATE === "1") {
    const r = await fetch(`${base}/server/keys`, {
      method: "POST",
      headers,
      // Both differ from the Cap 4 defaults, so that new keys behave like the
      // ones existing installs already have:
      // - sha256-pow also solves without WebAssembly; the default, hashwx,
      //   cannot.
      // - instrumentation makes Cap refuse browsers that fail its environment
      //   check. Not verified against Safe Exam Browser yet, where a false
      //   positive would lock students out of an exam.
      body: JSON.stringify({ name: "openexam", protocol: "sha256-pow", instrumentation: false }),
    });
    const keys = await r.json();
    if (!keys.siteKey) { console.error("key creation failed:", JSON.stringify(keys)); process.exit(1); }
    siteKey = keys.siteKey;
    secretKey = keys.secretKey;
  }

  const current = await (await fetch(`${base}/server/keys/${siteKey}`, { headers })).json();
  if (!current.key) { console.error("reading key failed:", JSON.stringify(current)); process.exit(1); }
  const config = current.key.config;
  // Reset the secret when it is in the old format, or when it is not the one
  // in the env file (e.g. an earlier run was interrupted before writing it).
  const stored = process.env.CAP_STORED_HASH;
  const expected = "sha256:" + new Bun.CryptoHasher("sha256").update(process.env.CAP_SECRET_KEY).digest("hex");
  if (secretKey === "-" &&
      (current.key.secretOutdated || (stored.startsWith("sha256:") && stored !== expected))) {
    const r = await (await fetch(`${base}/server/keys/${siteKey}/rotate-secret`, { method: "POST", headers })).json();
    if (!r.secretKey) { console.error("resetting the secret failed:", JSON.stringify(r)); process.exit(1); }
    secretKey = r.secretKey;
    // Printed right away: the old secret is gone, so the new one must reach the
    // env file even if a later step fails.
    console.log(`secret ${secretKey}`);
  }
  const wantMax = Number(process.env.CAP_RATELIMIT_MAX);
  const wantMs = Number(process.env.CAP_RATELIMIT_MS);
  let limit = "kept";
  let ownLimit = config.ratelimitMax != null && config.ratelimitDuration != null;
  if (!ownLimit) {
    // Without its own limit the key falls back to the cap global limit
    // (dashboard setting, default 30 per 5 s). Keep a global limit that
    // already admits at least the class-sized rate instead of lowering it.
    const g = await (await fetch(`${base}/server/settings/ratelimit`, { headers })).json();
    if (Number.isFinite(g.max) && Number.isFinite(g.duration) &&
        g.max * wantMs >= wantMax * g.duration) {
      config.ratelimitMax = g.max;
      config.ratelimitDuration = g.duration;
      limit = "global";
      ownLimit = true;
    }
  }
  if (!ownLimit) {
    const r = await fetch(`${base}/server/keys/${siteKey}/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        ratelimitMax: wantMax,
        ratelimitDuration: wantMs,
      }),
    });
    const res = await r.json();
    if (!res.success) { console.error("setting the rate limit failed:", JSON.stringify(res)); process.exit(1); }
    config.ratelimitMax = wantMax;
    config.ratelimitDuration = wantMs;
    limit = "set";
  }
  console.log(`key ${siteKey} ${secretKey} ${limit} ${config.ratelimitMax} ${config.ratelimitDuration}`);
' > "$out" 2>"$err"; then
  failed=1
else
  failed=0
fi

reset_secret=$(sed -n 's/^secret //p' "$out")
if [ -n "$reset_secret" ]; then
  env_set CAP_SECRET_KEY "$reset_secret" "$ENV_FILE"
  echo "Reset the secret of site key $site_key and wrote CAP_SECRET_KEY to $ENV_FILE."
fi
if [ "$failed" = 1 ]; then
  cat "$err" >&2
  exit 1
fi

read -r _ new_site_key new_secret_key limit_state limit_max limit_ms < <(grep '^key ' "$out")
limit_note="rate limit ${limit_max} requests per $((limit_ms / 1000)) s per IP"
if [ "$limit_state" = set ]; then
  limit_note="set its $limit_note"
elif [ "$limit_state" = global ]; then
  limit_note="left it on cap's global $limit_note (already at least the class-sized limit)"
else
  limit_note="kept its existing $limit_note"
fi

if [ "$create" = 0 ]; then
  echo "site key $site_key already registered in cap; $limit_note."
  if [ -n "$reset_secret" ] && [ "${OE_CAP_FROM_DEPLOY:-0}" != 1 ]; then
    if [ "$ENV_FILE" = .env.prod ]; then
      echo "Redeploy so the web tier uses the new secret: ./scripts/deploy.sh"
    else
      echo "Restart \`pnpm dev\` so it uses the new secret."
    fi
  fi
  exit 0
fi

[ -n "$new_site_key" ] && [ "$new_secret_key" != "-" ] || { echo "ERROR: cap returned no key pair"; exit 1; }

env_set NEXT_PUBLIC_CAP_WIDGET_ENDPOINT "/cap-api/$new_site_key/" "$ENV_FILE"
env_set CAP_SECRET_KEY "$new_secret_key" "$ENV_FILE"

echo "Created site key $new_site_key (replacing $site_key), $limit_note, and wrote CAP_SECRET_KEY to $ENV_FILE."
if [ "$ENV_FILE" = .env.prod ]; then
  echo "Redeploy to bake it into the web image: ./scripts/deploy.sh"
fi
