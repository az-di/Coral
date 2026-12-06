// Every column the Supabase repo reads, writes, or filters on must exist after the migrations.
// Usage: node check-columns.mjs <psql connection args...>   (reads the migrated database)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../../src/db/supabase.ts"), "utf8");

const used = new Set();
for (const m of src.matchAll(/\br\.([a-z_]+)\b/g)) used.add(m[1]);                 // row → camelCase mapping reads
for (const m of src.matchAll(/^\s+([a-z_]+): (?:p|patch)\./gm)) used.add(m[1]);     // writes
for (const m of src.matchAll(/\.(?:eq|in|order|is|neq|gt|lt)\("([a-z_]+)"/g)) used.add(m[1]);
for (const m of src.matchAll(/onConflict: "([a-z_,]+)"/g)) for (const c of m[1].split(",")) used.add(c);

const psqlArgs = process.argv.slice(2);
const have = new Set(
  execFileSync("psql", [...psqlArgs, "-At", "-c",
    "select column_name from information_schema.columns where table_schema = 'public'"], { encoding: "utf8" })
    .split("\n").filter(Boolean),
);
const missing = [...used].filter((c) => !have.has(c)).sort();
console.log(`${used.size} columns used by src/db/supabase.ts; ${missing.length} missing from the migrated schema`);
if (missing.length) { console.log("MISSING:", missing.join(", ")); process.exit(1); }
