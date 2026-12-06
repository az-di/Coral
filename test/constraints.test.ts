import { test } from "node:test";
import assert from "node:assert/strict";
import { interpretWithRules } from "../src/llm/interpret.ts";
import { readConstraint } from "../src/llm/rules.ts";

// Monday Dec 7, 3 PM Pacific: "Friday" is Dec 11, "Saturday" is Dec 12.
const opts = { now: new Date("2026-12-07T23:00:00Z"), timezone: "America/Los_Angeles" };
const pacific = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" })
    .format(new Date(iso))
    .replace(", ", " ");

test("an explicit clock range is the hours that don't work, not the whole day", () => {
  const r = readConstraint("I'm not free Friday 3-5pm", opts);
  assert.deepEqual(r.windows.map((w) => [pacific(w.start), pacific(w.end)]), [["12/11 15", "12/11 17"]]);
  assert.equal(r.confident, true);
});

test("'after' and 'before' give open-ended hours", () => {
  assert.deepEqual(
    readConstraint("can't do friday after 7", opts).windows.map((w) => [pacific(w.start), pacific(w.end)]),
    [["12/11 19", "12/12 00"]],
  );
  assert.deepEqual(
    readConstraint("can't do Friday before 10am", opts).windows.map((w) => [pacific(w.start), pacific(w.end)]),
    [["12/11 00", "12/11 10"]],
  );
});

test("every day named is read, not just the first", () => {
  const r = readConstraint("I can't do Thursday and Friday", opts);
  assert.equal(r.windows.length, 2);
  assert.equal(r.confident, true);
});

test("a part of day that covers only some of the days is read by Claude, not trusted", () => {
  const r = readConstraint("I can't do Thursday evening and Friday", opts);
  assert.equal(r.confident, false, "Friday all day or Friday evening? Claude decides");
});

test("a clock range the parser can't read is not confident", () => {
  assert.equal(readConstraint("can't do Friday 10-3", opts).confident, false);
});

test("explicit dates and unknown words are not confident, so Claude reads them", () => {
  assert.deepEqual(readConstraint("I can't do Sat Dec 12", opts).windows, []);
  assert.equal(readConstraint("I can't do the 12th, after the party", opts).confident, false);
});

test("interpretation carries the confidence through to the brain", () => {
  const sure = interpretWithRules("I'm not free Friday 3-5pm", opts);
  assert.equal(sure.result.kind, "constraint");
  assert.equal(sure.confident, true);
  const unsure = interpretWithRules("I can't do Thursday evening and Friday", opts);
  assert.equal(unsure.result.kind, "constraint");
  assert.equal(unsure.confident, false);
});

// With a plan window, a day name means the day inside it. Monday Dec 7: nearest Friday is Dec 11.
test("a day name resolves inside the plan's window first", () => {
  const window = { start: "2026-12-18T08:00:00.000Z", end: "2026-12-20T08:00:00.000Z" }; // Fri–Sat, Dec 18–19
  const r = readConstraint("I can't do Friday", { ...opts, window });
  assert.deepEqual(r.windows.map((w) => pacific(w.start)), ["12/18 00"]);
});

test("a day name falls back to the nearest date when the window has no such day", () => {
  // Dec 21–23 is Mon–Wed: no Friday in it, so "Friday" is the nearest one, Dec 11.
  const window = { start: "2026-12-20T08:00:00.000Z", end: "2026-12-23T08:00:00.000Z" };
  const r = readConstraint("I can't do Friday", { ...opts, window });
  assert.deepEqual(r.windows.map((w) => pacific(w.start)), ["12/11 00"]);
});
