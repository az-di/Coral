import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeDeadline,
  evaluateRound,
  quietAdjusted,
  reminderDue,
  tally,
} from "../src/plans/rules.ts";
import type { CandidateSlot, PlanMember, Response, Vote } from "../src/types.ts";

const H = 3_600_000;
const member = (userId: string, extra: Partial<PlanMember> = {}): PlanMember => ({
  planId: "p",
  userId,
  role: "essential",
  remindersSent: 0,
  lastRemindedAt: null,
  timedOut: false,
  muted: false,
  roleExplicit: false,
  ...extra,
});
const slot = (id: string, hour: number): CandidateSlot => ({
  id,
  planId: "p",
  round: 1,
  optionNumber: Number(id.slice(1)),
  start: new Date(Date.UTC(2026, 10, 7, hour)).toISOString(),
  end: new Date(Date.UTC(2026, 10, 7, hour + 2)).toISOString(),
  score: 1,
});
const vote = (userId: string, slotId: string, v: Vote): Response => ({
  id: `${userId}-${slotId}`,
  planId: "p",
  slotId,
  userId,
  vote: v,
  createdAt: "",
});

test("deadline: 24h or halfway to the earliest slot, whichever is sooner", () => {
  const now = new Date(0);
  assert.equal(computeDeadline(now, new Date(10 * 24 * H)).getTime(), 24 * H);
  assert.equal(computeDeadline(now, new Date(6 * H)).getTime(), 3 * H);
  assert.equal(computeDeadline(now, new Date(6 * H), 2).getTime(), 2 * H);
});

test("nudges: a day, 3 hours, then 30 minutes before the deadline; at most three; none to a muted person", () => {
  // Round starts 10:00 UTC, deadline 20:00 UTC. The day-before nudge doesn't fit, so two are left.
  const start = new Date(Date.UTC(2026, 10, 7, 10));
  const deadline = new Date(Date.UTC(2026, 10, 7, 20));
  const at = (h: number) => new Date(start.getTime() + h * H);
  assert.equal(reminderDue({ remindersSent: 0 }, start, deadline, at(6.9), "UTC"), null);
  assert.equal(reminderDue({ remindersSent: 0 }, start, deadline, at(7), "UTC"), 0, "3 hours before the deadline");
  assert.equal(reminderDue({ remindersSent: 1 }, start, deadline, at(9.4), "UTC"), null);
  assert.equal(reminderDue({ remindersSent: 1 }, start, deadline, at(9.5), "UTC"), 1, "30 minutes before");
  assert.equal(reminderDue({ remindersSent: 2 }, start, deadline, at(9.9), "UTC"), null, "no more than the room allows");
  assert.equal(reminderDue({ remindersSent: 0, muted: true }, start, deadline, at(8), "UTC"), null, "muted: no nudges");
});

test("nudges: one due in quiet hours goes out at the last allowed minute before them", () => {
  // Round starts 20:00 on the 7th; the deadline is 10:00 on the 8th. "3 hours before" is 07:00: quiet.
  const start = new Date(Date.UTC(2026, 10, 7, 20));
  const deadline = new Date(Date.UTC(2026, 10, 8, 10));
  const lastAllowed = Date.UTC(2026, 10, 7, 21, 59);
  assert.equal(reminderDue({ remindersSent: 0 }, start, deadline, new Date(lastAllowed - 60_000), "UTC"), null);
  assert.equal(reminderDue({ remindersSent: 0 }, start, deadline, new Date(lastAllowed), "UTC"), 0);
});

test("nudges: when the round started in quiet hours, the first allowed time after them, if before the deadline", () => {
  const start = Date.UTC(2026, 10, 7, 23);
  const deadline = Date.UTC(2026, 10, 8, 10);
  assert.equal(quietAdjusted(Date.UTC(2026, 10, 8, 7), start, deadline, "UTC"), Date.UTC(2026, 10, 8, 8));
  assert.equal(quietAdjusted(Date.UTC(2026, 10, 8, 7), start, Date.UTC(2026, 10, 8, 7, 30), "UTC"), null, "no allowed time left");
});

test("maybe counts as half a yes", () => {
  const [a, b] = tally(
    [slot("s1", 18), slot("s2", 20)],
    [vote("u1", "s1", "yes"), vote("u2", "s1", "maybe"), vote("u1", "s2", "maybe"), vote("u2", "s2", "maybe")],
    [member("u1"), member("u2")],
  );
  assert.equal(a.score, 1.5);
  assert.equal(b.score, 1);
});

const base = { deadlinePassed: false };

test("unanimous yes locks immediately", () => {
  const out = evaluateRound({
    ...base,
    slots: [slot("s1", 18), slot("s2", 20)],
    responses: [vote("u1", "s2", "yes"), vote("u2", "s2", "yes")],
    members: [member("u1"), member("u2")],
  });
  assert.deepEqual(out, { type: "lock", slotId: "s2" });
});

test("waits for quorum (everyone) before deciding", () => {
  const out = evaluateRound({
    ...base,
    slots: [slot("s1", 18)],
    responses: [vote("u1", "s1", "yes")],
    members: [member("u1"), member("u2")],
  });
  assert.deepEqual(out, { type: "wait" });
});

test("after everyone answers, best viable slot wins; essential no blocks, optional no doesn't", () => {
  const slots = [slot("s1", 18), slot("s2", 20)];
  const members = [member("u1"), member("u2"), member("u3", { role: "optional" })];
  const out = evaluateRound({
    ...base,
    slots,
    members,
    responses: [
      vote("u1", "s1", "yes"), vote("u2", "s1", "no"), vote("u3", "s1", "yes"),
      vote("u1", "s2", "maybe"), vote("u2", "s2", "yes"), vote("u3", "s2", "no"),
    ],
  });
  assert.deepEqual(out, { type: "lock", slotId: "s2" });
});

test("a single essential no moves to the next round without waiting", () => {
  const out = evaluateRound({
    ...base,
    slots: [slot("s1", 18)],
    responses: [vote("u1", "s1", "no")],
    members: [member("u1"), member("u2"), member("u3")],
  });
  assert.deepEqual(out, { type: "next_round" });
});

test("there is no round limit: a no in a late round still moves on to the next time", () => {
  const out = evaluateRound({
    ...base,
    slots: [{ ...slot("s1", 18), round: 7 }],
    responses: [vote("u1", "s1", "no")],
    members: [member("u1"), member("u2")],
  });
  assert.deepEqual(out, { type: "next_round" });
});

test("an optional member's no doesn't move on; it waits for the others", () => {
  const out = evaluateRound({
    ...base,
    slots: [slot("s1", 18)],
    responses: [vote("u3", "s1", "no")],
    members: [member("u1"), member("u2"), member("u3", { role: "optional" })],
  });
  assert.deepEqual(out, { type: "wait" });
});

test("a deadline with no yes or maybe moves on to the next time", () => {
  const out = evaluateRound({
    deadlinePassed: true,
    slots: [slot("s1", 18)],
    responses: [],
    members: [member("u1"), member("u2")],
  });
  assert.deepEqual(out, { type: "next_round" });
});

test("deadline decides without timed-out members", () => {
  const out = evaluateRound({
    deadlinePassed: true,
    slots: [slot("s1", 18)],
    responses: [vote("u1", "s1", "yes")],
    members: [member("u1"), member("u2", { timedOut: true })],
  });
  assert.deepEqual(out, { type: "lock", slotId: "s1" });
});

test("early lock needs yes or maybe from every essential member; optional members don't hold it up", () => {
  const out = evaluateRound({
    ...base,
    slots: [slot("s1", 18), slot("s2", 20)],
    responses: [vote("u1", "s1", "yes"), vote("u2", "s1", "maybe")],
    members: [member("u1"), member("u2"), member("u3", { role: "optional" })],
  });
  assert.deepEqual(out, { type: "lock", slotId: "s1" });
});

test("a skipped option is no response, not a no: no early lock, but it can win at the deadline", () => {
  const input = {
    ...base,
    slots: [slot("s1", 18), slot("s2", 20)],
    // u1 turns down s1 and skips s2; everyone else likes s2.
    responses: [vote("u1", "s1", "no"), vote("u2", "s2", "yes"), vote("u3", "s2", "yes")],
    members: [member("u1"), member("u2"), member("u3")],
  };
  assert.deepEqual(evaluateRound(input), { type: "wait" });
  assert.deepEqual(evaluateRound({ ...input, deadlinePassed: true }), { type: "lock", slotId: "s2" });
});
