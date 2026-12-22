# shellcheck shell=bash
# Source after production-compose.sh.
#
# A failed migration stays recorded in _prisma_migrations, and while it does,
# `prisma migrate deploy` refuses to run (P3009) in every image, older releases
# included. web depends on that step, so no web container can be (re)created.

# Names of the migrations Prisma started and never finished. One that is still
# running right now looks the same.
failed_migrations() {
  "${COMPOSE[@]}" exec -T postgres psql -U openexam -d openexam -tAc \
    "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY migration_name" \
    | tr -d '\r' | sed '/^$/d'
}

# failed_migration_help IMAGE_TAG NAMES: what to check, and the command that
# clears the record (run with an image that exists on this host).
failed_migration_help() {
  local tag="$1" name
  echo "Failed migration(s):"
  for name in $2; do echo "  $name"; done
  echo "First check the database. Prisma runs a migration statement by statement, so what"
  echo "came before the failing one is still applied (unless inside the file's own BEGIN …"
  echo "COMMIT). Undo that by hand: DEPLOYMENT.md, 'Failed migrations'."
  echo "Only then mark it as rolled back:"
  for name in $2; do
    printf '  (cd %q && IMAGE_TAG=%s %s run --rm --no-deps migrate pnpm prisma migrate resolve --rolled-back %s)\n' \
      "$PWD" "$tag" "$COMPOSE_CMD" "$name"
  done
}
