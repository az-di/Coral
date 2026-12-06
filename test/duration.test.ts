import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDuration, parseDurationReply, statedDuration } from "../src/plans/duration.ts";
import { parseRequestWithRules } from "../src/llm/rules.ts";

test("lengths stated with a unit", () => {
  const cases: [string, number | null][] = [
    ["a 3 hour hike", 180],
    ["coffee for 30 min", 30],
    ["2-hour dinner", 120],
    ["an hour and a half", 90],
    ["half an hour", 30],
    ["2 and a half hours", 150],
    ["2-3 hours", 180],
    ["1h30", 90],
    ["90 minutes", 90],
    ["two hours", 120],
    ["dinner for 4", null],
    ["dinner at 8", null],
    ["a movie", null],
    ["a hike", null],
  ];
  for (const [text, minutes] of cases) assert.equal(statedDuration(text), minutes, text);
});

test("the organizer's reply: keep, a new length, or a nudge", () => {
  assert.deepEqual(parseDurationReply("sounds good", 120), { kind: "keep" });
  assert.deepEqual(parseDurationReply("Yes!", 120), { kind: "keep" });
  assert.deepEqual(parseDurationReply("👍", 120), { kind: "keep" });
  assert.deepEqual(parseDurationReply("make it 3 hours", 120), { kind: "set", minutes: 180 });
  assert.deepEqual(parseDurationReply("yes, but 3 hours", 120), { kind: "set", minutes: 180 }, "a length wins over yes");
  assert.deepEqual(parseDurationReply("3", 120), { kind: "set", minutes: 180 });
  assert.deepEqual(parseDurationReply("about 2.5ish", 120), { kind: "set", minutes: 150 });
  assert.deepEqual(parseDurationReply("45", 120), { kind: "set", minutes: 45 });
  assert.deepEqual(parseDurationReply("a bit longer", 120), { kind: "set", minutes: 180 });
  assert.deepEqual(parseDurationReply("shorter", 60), { kind: "set", minutes: 30 });
  assert.equal(parseDurationReply("can't wait!", 120), null);
  assert.equal(parseDurationReply("Sam is optional", 120), null);
});

test("lengths read naturally", () => {
  assert.deepEqual([45, 60, 90, 120, 150, 135].map(formatDuration), [
    "45 minutes",
    "1 hour",
    "90 minutes",
    "2 hours",
    "2.5 hours",
    "2 hours 15 minutes",
  ]);
});

test("a stated length is used and marked confirmed; otherwise it's the activity's guess", () => {
  const opts = { now: new Date("2026-10-28T17:00:00Z"), timezone: "America/Los_Angeles" };
  const hike = parseRequestWithRules("hike saturday for 4 hours", opts)!;
  assert.deepEqual([hike.durationMinutes, hike.durationConfirmed], [240, true]);
  const dinner = parseRequestWithRules("dinner at 8 tomorrow for 3 hours", opts)!;
  assert.deepEqual([dinner.preferredStartHour, dinner.preferredEndHour], [20, 23], "the asked-for time spans the stated length");
  const guess = parseRequestWithRules("dinner next weekend", opts)!;
  assert.deepEqual([guess.durationMinutes, guess.durationConfirmed], [120, undefined]);
});
