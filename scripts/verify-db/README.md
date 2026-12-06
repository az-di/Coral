# Database verification

Checks the schema end to end on a fresh Postgres: every migration in `supabase/migrations`
applies in order, every column the Supabase repo uses exists, and the app works against it.

    npm run verify:db

## What it needs

- Postgres 16: `brew install postgresql@16` (set `PG_BIN` if it's elsewhere)
- PostgREST: `brew install postgrest`
- Node 24+ (the app runs on Node's type stripping)
- Ports 55432, 3001, 3002, 3100 free (override with `PG_PORT`, `API_PORT`, `POSTGREST_PORT`, `APP_PORT`)

## What it does, in order

1. **Fresh cluster** in a temp directory (deleted nowhere, so logs stay around; the path is printed).
2. **Platform bootstrap** (`bootstrap.sql`): the `anon`, `authenticated`, `service_role` and
   `authenticator` roles PostgREST uses. Supabase provides these itself; they are not a migration.
3. **Migrations** 001 → 014, one at a time, stopping at the first failure and printing its error.
4. **Column check** (`check-columns.mjs`): every column name `src/db/supabase.ts` reads, writes,
   or filters on must exist in the migrated schema.
5. **PostgREST** behind a small proxy (`proxy.mjs`) that serves it under `/rest/v1`, the path
   supabase-js calls on Supabase.
6. **The app**, started with `SUPABASE_URL` pointing at that API and `MESSAGING_PROVIDERS=console`.
7. **Smoke test** (`smoke.mjs`), through the sendblue webhook, with state read back over REST:
   create a plan (need at least 2), vote, change the duration, change the attendance mode
   (the organizer stays required), mute a member, and lock.

Everything is stopped when it finishes. `KEEP=1 npm run verify:db` leaves the cluster, PostgREST
and the app running, for poking at the database with `psql`.

## Adding a migration

Add a new file with the next number. Don't edit an existing one: this script runs them in order,
so a change to an old file only shows up on a database that already has it.
