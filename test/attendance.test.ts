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
  planId: "p", userId, role, remindersSent: 0, lastRemindedAt: null, timedOut, muted: false, roleExplicit: false,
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

test("whoever: the required yes alone doesn't lock; the people still in must answer (Bob is out, so he doesn't count)", () => {
  const members = [member("a", "essential"), member("b", "optional", true), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"]], { kind: "whoever" }), "wait", "Cara is still in and hasn't answered");
  assert.equal(run(members, [["a", "yes"], ["c", "yes"]], { kind: "whoever" }), "lock", "everyone in has said yes");
});

test("whoever: at the deadline, the required yes alone is enough to lock the most-voted time", () => {
  const members = [member("a", "essential"), member("b", "optional"), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"]], { kind: "whoever" }, true), "lock");
});

test("whoever: waits for everyone still in, not just the required; the deadline decides otherwise", () => {
  const members = [member("a", "essential"), member("b", "essential"), member("c", "optional")];
  assert.equal(run(members, [["a", "yes"], ["b", "yes"]], { kind: "whoever" }), "wait");
  assert.equal(run(members, [["a", "yes"], ["b", "yes"]], { kind: "whoever" }, true), "lock");
});

test("whoever: a required person's no still blocks the time", () => {
  const members = [member("a", "essential"), member("b", "essential")];
  assert.equal(run(members, [["b", "no"]], { kind: "whoever" }), "next_round");
});

// ─── a group of six, "need at least 4": only the organizer is required ───

const sixPeople = () => [member("o", "essential"), ...["p1", "p2", "p3", "p4", "p5"].map((u) => member(u, "optional"))];
const need4: Attendance = { kind: "min", count: 4 };

test("group of 6, need at least 4: any 4 yeses lock the time, whoever they are (the organizer among them)", () => {
  assert.equal(run(sixPeople(), [["o", "yes"], ["p1", "yes"], ["p2", "yes"], ["p3", "yes"]], need4), "lock");
  assert.equal(run(sixPeople(), [["o", "yes"], ["p4", "yes"], ["p5", "yes"], ["p1", "maybe"]], need4), "lock", "maybe counts");
  assert.equal(run(sixPeople(), [["p1", "yes"], ["p2", "yes"], ["p3", "yes"], ["p4", "yes"]], need4), "wait", "the organizer hasn't said yes");
});

test("group of 6, need at least 4: two optional no's don't kill the time", () => {
  assert.equal(run(sixPeople(), [["p1", "no"], ["p2", "no"], ["o", "yes"], ["p3", "yes"]], need4), "wait", "4 could still make it");
  assert.equal(run(sixPeople(), [["p1", "no"], ["p2", "no"], ["o", "yes"], ["p3", "yes"], ["p4", "yes"], ["p5", "yes"]], need4), "lock");
});

test("group of 6, need at least 4: a third no leaves only 3 who could make it, so the time is blocked", () => {
  assert.equal(
    run(sixPeople(), [["p1", "no"], ["p2", "no"], ["p3", "no"], ["o", "yes"]], need4),
    "next_round",
    "3 left can't reach 4: the follow-up is triggered",
  );
});

test("group of 6, need at least 4: a required person's no kills the time even with 4 yeses", () => {
  assert.equal(run(sixPeople(), [["o", "no"], ["p1", "yes"], ["p2", "yes"], ["p3", "yes"], ["p4", "yes"]], need4), "next_round");
});
