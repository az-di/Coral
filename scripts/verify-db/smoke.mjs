// Smoke test against a running app backed by Supabase (PostgREST). Messages go in through the
// sendblue webhook, the way a real message does; state is read back through PostgREST.
// Usage: API_URL=http://localhost:3001 SERVICE_KEY=... APP_URL=http://localhost:3100 node smoke.mjs
const { API_URL, SERVICE_KEY, APP_URL } = process.env;
if (!API_URL || !SERVICE_KEY || !APP_URL) throw new Error("set API_URL, SERVICE_KEY, APP_URL");

const BOT = "+15550000000";
const ALICE = "+15550000001", BOB = "+15550000002", CARA = "+15550000003";
const GROUP = "smoke-group";
const GROUP_ADDR = `imessage:${GROUP}`;
let seq = 0;
const steps = [];
const pass = (name, ok, detail = "") => { steps.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rest = async (path) => {
  const res = await fetch(`${API_URL}/rest/v1/${path}`, { headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}` } });
  if (!res.ok) throw new Error(`PostgREST ${path}: ${res.status} ${await res.text()}`);
  return res.json();
};
const send = async ({ from, text, dm = false, replyTo = null }) => {
  const body = {
    content: text,
    from_number: from,
    to_number: BOT,
    message_handle: `smoke-${++seq}-${Date.now()}`,
    ...(dm ? {} : { group_id: GROUP, participants: [ALICE, BOB, CARA] }),
    ...(replyTo ? { reply_to: { message_handle: replyTo } } : {}),
  };
  const res = await fetch(`${APP_URL}/webhooks/sendblue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
};
// The app answers the webhook first and works in the background, so poll the database.
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(250); }
  const dump = await Promise.all([rest("plans?select=id,group_id,status"), rest("users?select=address")]).catch((e) => [String(e)]);
  throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)}; plans: ${JSON.stringify(dump[0])}; users: ${JSON.stringify(dump[1])})`);
}
const plan = async () => (await rest(`plans?group_id=eq.${GROUP_ADDR}&order=created_at.desc&limit=1`))[0];
const userId = async (address) => (await rest(`users?address=eq.${encodeURIComponent(`imessage:${address}`)}&select=id`))[0]?.id;
const member = async (p, address) => (await rest(`plan_members?plan_id=eq.${p.id}&user_id=eq.${await userId(address)}`))[0];

async function main() {
  const health = await fetch(`${APP_URL}/health`).then((r) => r.ok).catch(() => false);
  pass("app is up", health);

  // 1. Create a plan with a mode (need at least 2) and a proposed time.
  await send({ from: ALICE, text: "@coral dinner next weekend, need at least 2" });
  const created = await until(async () => { const p = await plan(); return p && p.status === "proposed" ? p : null; }, "plan proposed");
  pass("create: plan is proposed", created.status === "proposed", `round ${created.round}`);
  pass("create: attendance stored", JSON.stringify(created.attendance) === '{"kind":"min","count":2}', JSON.stringify(created.attendance));

  // 2. Vote by private message.
  await send({ from: BOB, text: "yes", dm: true });
  const voted = await until(async () => (await rest(`responses?plan_id=eq.${created.id}&select=vote`)).length > 0 ? true : null, "a vote recorded");
  pass("vote: Bob's yes recorded", voted);

  // 3. Change duration (by a member, not the organizer).
  await send({ from: BOB, text: "@coral make it 3 hours" });
  const changed = await until(async () => { const p = await plan(); return p.duration_changed_at ? p : null; }, "duration change stored");
  pass("duration: change stored", changed.request.durationMinutes === 180, `${changed.request.durationMinutes} min`);

  // 4. Change attendance mode (organizer only) and check the explicit requirement survived.
  await send({ from: ALICE, text: "@coral whoever's free" });
  const modeChanged = await until(async () => { const p = await plan(); return p.attendance?.kind === "whoever" ? p : null; }, "attendance changed");
  pass("attendance: mode changed", modeChanged.attendance.kind === "whoever");
  pass("attendance: organizer is still required", (await member(modeChanged, ALICE)).role === "essential");

  // 5. Mute: "stop" from Cara.
  await send({ from: CARA, text: "stop", dm: true });
  const muted = await until(async () => (await member(modeChanged, CARA)).muted ? true : null, "Cara muted");
  pass("mute: Cara muted", muted);

  // 6. Lock: everyone in says yes; the time locks.
  for (const from of [ALICE, BOB, CARA]) await send({ from, text: "yes", dm: true });
  const locked = await until(async () => { const p = await plan(); return p.status === "locked" ? p : null; }, "plan locked");
  pass("lock: plan locked with a slot", !!locked.locked_slot_id, locked.locked_slot_id ?? "");

  const failed = steps.filter((ok) => !ok).length;
  console.log(`\n${steps.length - failed}/${steps.length} smoke checks passed`);
  if (failed) process.exit(1);
}
main().catch((e) => { console.error("SMOKE ERROR:", e.message); process.exit(1); });
