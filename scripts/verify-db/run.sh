#!/usr/bin/env bash
# Verifies the database end to end on a fresh Postgres:
#   1. starts a new Postgres cluster in a temp directory
#   2. applies the platform bootstrap (API roles), then supabase/migrations 001..N in order
#   3. checks every column the code uses exists in the migrated schema
#   4. starts PostgREST (the API Supabase's client talks to) and the app against it
#   5. runs the smoke test: create, vote, change duration, change attendance, mute, lock
# Needs: postgresql@16 (initdb, pg_ctl, psql), postgrest, node 24+.
# Install on macOS: brew install postgresql@16 postgrest
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PG_BIN="${PG_BIN:-$(brew --prefix postgresql@16 2>/dev/null)/bin}"
[ -x "$PG_BIN/initdb" ] || PG_BIN="$(dirname "$(command -v initdb)")"
export PATH="$PG_BIN:$PATH"
PG_PORT="${PG_PORT:-55432}"; API_PORT="${API_PORT:-3001}"; POSTGREST_PORT="${POSTGREST_PORT:-3002}"; APP_PORT="${APP_PORT:-3100}"
for p in "$PG_PORT" "$API_PORT" "$POSTGREST_PORT" "$APP_PORT"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $p is busy: stop whatever is using it, then rerun"; exit 1; fi
done
WORK="$(mktemp -d "${TMPDIR:-/tmp}/dh-verify.XXXXXX")"
DB=dh_verify
SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
PIDS=()

cleanup() {
  if [ -n "${KEEP:-}" ]; then echo "KEEP=1: left running (ports $API_PORT, $APP_PORT); logs: $WORK"; return; fi
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do kill "$pid" 2>/dev/null; done
  wait 2>/dev/null
  pg_ctl -D "$WORK/pgdata" -m fast stop >/dev/null 2>&1
  echo "logs: $WORK"
}
trap cleanup EXIT
fail() { echo "FAIL  $1"; [ -n "${2:-}" ] && sed 's/^/      /' "$2" | head -20; exit 1; }
wait_for() { for _ in $(seq 1 60); do "$@" >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }

echo "== Postgres: fresh cluster in $WORK"
initdb -D "$WORK/pgdata" -U postgres --auth=trust >"$WORK/initdb.log" 2>&1 || fail "initdb" "$WORK/initdb.log"
pg_ctl -D "$WORK/pgdata" -o "-p $PG_PORT -k $WORK" -l "$WORK/pg.log" -w start >/dev/null || fail "pg_ctl start" "$WORK/pg.log"
createdb -h "$WORK" -p "$PG_PORT" -U postgres "$DB" || fail "createdb"
PSQL=(psql -h "$WORK" -p "$PG_PORT" -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q)
echo "OK    cluster started on port $PG_PORT"

echo "== Platform bootstrap (API roles; not a migration)"
"${PSQL[@]}" -f "$ROOT/scripts/verify-db/bootstrap.sql" >"$WORK/bootstrap.log" 2>&1 || fail "bootstrap" "$WORK/bootstrap.log"
echo "OK    bootstrap"

echo "== Migrations, in order"
COUNT=0
for f in $(ls "$ROOT"/supabase/migrations/*.sql | sort); do
  if "${PSQL[@]}" -f "$f" >"$WORK/migration.log" 2>&1; then
    echo "OK    $(basename "$f")"; COUNT=$((COUNT + 1))
  else
    fail "$(basename "$f")" "$WORK/migration.log"
  fi
done
echo "      $COUNT migrations applied"

echo "== Columns the code uses vs the migrated schema"
node "$ROOT/scripts/verify-db/check-columns.mjs" -h "$WORK" -p "$PG_PORT" -U postgres -d "$DB" || fail "columns"

echo "== PostgREST on port $API_PORT"
KEY="$(node -e '
  const c = require("crypto"), s = process.argv[1];
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = b({ alg: "HS256", typ: "JWT" }), p = b({ role: "service_role", iss: "dh-verify", exp: Math.floor(Date.now() / 1000) + 86400 });
  console.log(`${h}.${p}.${c.createHmac("sha256", s).update(h + "." + p).digest("base64url")}`);' "$SECRET")"
PGRST_DB_URI="postgres://authenticator@localhost:$PG_PORT/$DB" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon \
  PGRST_JWT_SECRET="$SECRET" PGRST_SERVER_PORT="$POSTGREST_PORT" postgrest >"$WORK/postgrest.log" 2>&1 &
PIDS+=($!)
node "$ROOT/scripts/verify-db/proxy.mjs" "$API_PORT" "$POSTGREST_PORT" >"$WORK/proxy.log" 2>&1 &
PIDS+=($!)
wait_for curl -sf -H "apikey: $KEY" "http://localhost:$API_PORT/rest/v1/plans?select=id&limit=1" || fail "postgrest did not start" "$WORK/postgrest.log"
echo "OK    PostgREST answers, through the /rest/v1 gateway path"

echo "== App against the database (port $APP_PORT)"
(cd "$ROOT" && SUPABASE_URL="http://localhost:$API_PORT" SUPABASE_SERVICE_ROLE_KEY="$KEY" \
  MESSAGING_PROVIDERS=console PORT="$APP_PORT" node src/index.ts >"$WORK/app.log" 2>&1) &
PIDS+=($!)
wait_for curl -sf "http://localhost:$APP_PORT/health" || fail "app did not start" "$WORK/app.log"
echo "OK    app is up"

echo "== Smoke test"
API_URL="http://localhost:$API_PORT" SERVICE_KEY="$KEY" APP_URL="http://localhost:$APP_PORT" \
  node "$ROOT/scripts/verify-db/smoke.mjs" || { echo "      app log: $WORK/app.log"; exit 1; }
