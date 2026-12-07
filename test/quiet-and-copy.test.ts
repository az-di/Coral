import { test } from "node:test";
import assert from "node:assert/strict";
import { deadlineOutsideQuiet } from "../src/plans/rules.ts";
import { renderTemplate } from "../src/llm/templates.ts";

// Pacific time: 10:00 PM is 05:00 UTC the next day, 8:00 AM is 15:00 UTC, 10:00 AM is 17:00 UTC.
const LA = "America/Los_Angeles";
const now = new Date("2026-10-28T17:00:00Z"); // 10:00 AM Pacific, Wed Oct 28

test("a deadline in quiet hours moves to 8 AM when that's still before the proposed time", () => {
  const deadline = new Date("2026-10-29T06:00:00Z"); // 11:00 PM Pacific
  const proposed = new Date("2026-10-29T17:00:00Z"); // 10:00 AM Pacific, the next day
  assert.equal(deadlineOutsideQuiet(deadline, proposed, now, LA).toISOString(), "2026-10-29T15:00:00.000Z");
});

test("a deadline in quiet hours moves to 10 PM when 8 AM would be after the proposed time", () => {
  const deadline = new Date("2026-10-29T06:00:00Z"); // 11:00 PM Pacific
  const proposed = new Date("2026-10-29T14:30:00Z"); // 7:30 AM Pacific: before 8 AM
  assert.equal(deadlineOutsideQuiet(deadline, proposed, now, LA).toISOString(), "2026-10-29T05:00:00.000Z");
});

test("a deadline outside quiet hours is left alone", () => {
  const deadline = new Date("2026-10-28T19:00:00Z"); // noon Pacific
  assert.equal(deadlineOutsideQuiet(deadline, new Date("2026-10-29T17:00:00Z"), now, LA), deadline);
});

test("the proposal copy from a group chat says where the message came from, not the place", () => {
  const text = renderTemplate({
    kind: "proposal",
    name: null,
    organizerName: "Maya",
    activity: "coffee",
    groupName: "#general",
    round: 1,
    slotLabel: "Thu, Dec 10, 9:00–10:00 AM",
    deadlineLabel: "Wed 9:00 AM",
    reactions: true,
    reason: "confident",
  });
  assert.match(text, /^Coral here \(from #general\): can you make coffee at this time\?/);
  assert.doesNotMatch(text, /coffee in #general/);
});

test("the round-two copy doesn't name the chat as a place either", () => {
  const text = renderTemplate({
    kind: "proposal",
    name: null,
    organizerName: "Maya",
    activity: "coffee",
    groupName: "#general",
    round: 2,
    slotLabel: "Thu, Dec 10, 9:00–10:00 AM",
    deadlineLabel: "Wed 9:00 AM",
    reactions: true,
    reason: "after_no",
  });
  assert.match(text, /so how about this for coffee instead\?/);
  assert.doesNotMatch(text, /#general/);
});
