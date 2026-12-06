import { test } from "node:test";
import assert from "node:assert/strict";
import { interpretWithRules } from "../src/llm/interpret.ts";
import { parseAttendanceWithRules, stripAttendance } from "../src/llm/rules.ts";
import { evaluateRound } from "../src/plans/rules.ts";
import type { Attendance, CandidateSlot, PlanMember, Response, Vote } from "../src/types.ts";

const opts = { now: new Date("2026-12-07T23:00:00Z"), timezone: "America/Los_Angeles" };

test("attendance phrases are read from a message", () => {
  assert.deepEqual(parseAttendanceWithRules("dinner next weekend, need at least 3"), { kind: "min", count: 3 });
  assert.deepEqual(parseAttendanceWithRules("dinner Saturday as long as 4 people can come"), { kind: "min", count: 4 });
  assert.deepEqual(parseAttendanceWithRules("dinner Saturday, whoever's free"), { kind: "whoever" });
  assert.deepEqual(parseAttendanceWithRules("dinner, no worries if not everyone can come"), { kind: "whoever" });
  assert.equal(parseAttendanceWithRules("dinner next weekend"), null);
});

test("the attendance phrase is taken out before the rest is read as a request", () => {
  assert.equal(stripAttendance("dinner next weekend, need at least 3"), "dinner next weekend,");
  const r = interpretWithRules("dinner next weekend, need at least 3", opts);
  assert.equal(r.result.kind, "request");
  if (r.result.kind === "request") {
    assert.equal(r.result.request.activity, "dinner");
    assert.deepEqual(r.result.attendance, { kind: "min", count: 3 });
  }
});

test("a message that is only an attendance change is read as one", () => {
  assert.deepEqual(interpretWithRules("whoever's free", opts).result, { kind: "attendance", attendance: { kind: "whoever" } });
});

// ─── the round rules, one mode at a time ───

const slot: CandidateSlot = { id: "s1", planId: "p", round: 1, optionNumber: 1, start: "2026-11-07T02:00:00Z", end: "2026-11-07T04:00:00Z", score: 1 };
const member = (userId: string, role: "essential" | "optional", timedOut = false): PlanMember => ({
  planId: "p", userId, role, remindersSent: 0, lastRemindedAt: null, timedOut,
});
const vote = (userId: string, v: Vote): Response => ({ id: `${userId}-${v}`, planId: "p", slotId: "s1", userId, vote: v, createdAt: "" });
const run = (members: PlanMember[], votes: [string, Vote][], attendance: Attendance, deadlinePassed = false) =>
  evaluateRound({
    slots: [slot],
    responses: votes.map(([u, v]) => vote(u, v)),
    members,
    deadlinePassed,
    attendance,
  }).type;

test("everyone (default): every required person's yes locks, and a silent optional person holds nothing up", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"], ["b", "yes"]], { kind: "everyone" }), "lock");
  assert.equal(run(members, [["a", "yes"]], { kind: "everyone" }), "wait");
});

test("min N: locks once N people say yes or maybe, required people still in", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  // Two yes, both required people in: lock with Cara silent.
  assert.equal(run(members, [["a", "yes"], ["b", "yes"]], { kind: "min", count: 2 }), "lock");
  // Enough people, but a required person hasn't said yet: wait.
  assert.equal(run(members, [["a", "yes"], ["c", "yes"]], { kind: "min", count: 2 }), "wait");
  // Only one yes is short of N: wait.
  assert.equal(run(members, [["a", "yes"]], { kind: "min", count: 2 }), "wait");
});

test("min N: a no only blocks the time when it drops below N", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  // Cara's no leaves 2 who could still make it, which is enough for min 2: the round waits.
  assert.equal(run(members, [["c", "no"]], { kind: "min", count: 2 }), "wait");
  // With min 3, Cara's no leaves 2 < 3: the time is blocked, so the round moves on.
  assert.equal(run(members, [["c", "no"]], { kind: "min", count: 3 }), "next_round");
});

test("min N at the deadline: the time needs N yes or maybe", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"], ["b", "maybe"]], { kind: "min", count: 2 }, true), "lock");
  assert.equal(run(members, [["a", "yes"]], { kind: "min", count: 2 }, true), "next_round");
});

test("whoever: an optional person who said no is out, so the rest locking is enough", () => {
  const members = [member("a", "essential"), member("b", "optional", true), member("c", "optional")];
  // Bob is out, so he doesn't hold the time. Cara is still in, so the time waits for her.
  assert.equal(run(members, [["a", "yes"]], { kind: "whoever" }), "wait");
  assert.equal(run(members, [["a", "yes"], ["c", "yes"]], { kind: "whoever" }), "lock");
});

test("whoever: waits for the people still in", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"], ["b", "yes"]], { kind: "whoever" }), "wait", "Cara hasn't answered and isn't out");
  assert.equal(run(members, [["a", "yes"], ["b", "yes"], ["c", "yes"]], { kind: "whoever" }), "lock");
});

test("whoever: a required person's no still blocks the time", () => {
  const members = [member("a", "essential"), member("b", "essential")];
  assert.equal(run(members, [["b", "no"]], { kind: "whoever" }), "next_round");
});
