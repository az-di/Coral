// Real-sounding phrasings for every kind of message to the bot: typos, slang, emoji, lowercase.
// Each row runs two ways:
//  - rules: classifyWithRules (and TemplateBrain, which has no API key). When the rules answer,
//    they must give the expected kind. When they stay silent, the message is left for Claude.
//  - Claude: ClaudeBrain.classify with a stub client that returns the expected reading. Claude
//    must not be called for rows the rules answer, and must be called for the rest.
// The stub stands in for the model's understanding, so these rows test the mapping and the
// routing, not the model's accuracy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeBrain, type ClassifyOutput } from "../src/llm/claude.ts";
import type { MessageKind, Classification, ClassifyContext } from "../src/llm/brain.ts";
import { classifyWithRules } from "../src/llm/classify.ts";
import { TemplateBrain } from "../src/llm/index.ts";
import { isMuteRequest, isUnmuteRequest } from "../src/messaging/intent.ts";
import type { Vote } from "../src/types.ts";

const ctx: ClassifyContext = {
  now: new Date("2026-10-28T17:00:00Z"),
  timezone: "America/Los_Angeles",
  window: { start: "2026-11-07T08:00:00Z", end: "2026-11-09T08:00:00Z" },
};

interface Row {
  text: string;
  kind: MessageKind;
  vote?: Vote;
}

const v = (text: string, vote: Vote): Row => ({ text, kind: "vote", vote });

const ROWS: Row[] = [
  // ── vote
  v("yes", "yes"), v("y", "yes"), v("yep", "yes"), v("yea sure", "yes"), v("ya", "yes"), v("down", "yes"),
  v("I'm down", "yes"), v("im in!", "yes"), v("count me in", "yes"), v("works for me", "yes"), v("sounds good", "yes"),
  v("sure thing", "yes"), v("lgtm", "yes"), v("👍🏽", "yes"), v("✅", "yes"), v("i can make it", "yes"),
  v("nah", "no"), v("nope", "no"), v("can't", "no"), v("cant make it", "no"), v("count me out", "no"),
  v("i'm out", "no"), v("not this time", "no"), v("no thanks", "no"), v("👎🏾", "no"), v("❌", "no"),
  v("maybe", "maybe"), v("idk", "maybe"), v("idk maybe", "maybe"), v("not sure", "maybe"), v("depends", "maybe"),
  v("probably", "maybe"), v("might", "maybe"), v("🤷🏽", "maybe"), v("❓", "maybe"),

  // ── constraint: "can't" about a time, without a vote on the current one
  { text: "i can't do saturday", kind: "constraint" },
  { text: "cant do sat", kind: "constraint" },
  { text: "im busy saturday", kind: "constraint" },
  { text: "i'm not free sat", kind: "constraint" },
  { text: "can't make saturday", kind: "constraint" },
  { text: "not free friday 3-5pm", kind: "constraint" },
  { text: "busy tomorrow", kind: "constraint" },
  { text: "i'm out friday night", kind: "constraint" },
  { text: "can't do this sunday", kind: "constraint" },
  { text: "i can't do thursday evening", kind: "constraint" },
  { text: "sat doesn't work for me", kind: "constraint" },
  { text: "i can't stop by saturday", kind: "constraint" },

  // ── suggested time: a different time, for the organizer to decide
  { text: "how about thursday instead", kind: "suggested_time" },
  { text: "next sunday evening works better", kind: "suggested_time" },
  { text: "what about friday", kind: "suggested_time" },
  { text: "could we do thursday", kind: "suggested_time" },
  { text: "thurs works better", kind: "suggested_time" },
  { text: "maybe thursday instead?", kind: "suggested_time" },
  { text: "how about sat 6 instead", kind: "suggested_time" },
  { text: "friday evening would be better", kind: "suggested_time" },
  { text: "move it to tuesday", kind: "suggested_time" },
  { text: "can we do sunday instead", kind: "suggested_time" },
  { text: "thursday instead pls", kind: "suggested_time" },
  { text: "sunday works better for me", kind: "suggested_time" },

  // ── mute: the whole message asks Coral to stop
  { text: "stop", kind: "mute" },
  { text: "pls stop", kind: "mute" },
  { text: "stop bugging me", kind: "mute" },
  { text: "can you stop bugging me", kind: "mute" },
  { text: "can you stop messaging me", kind: "mute" },
  { text: "leave me alone", kind: "mute" },
  { text: "stop texting me", kind: "mute" },
  { text: "enough reminders", kind: "mute" },
  { text: "unsubscribe me", kind: "mute" },
  { text: "i'll answer when i answer", kind: "mute" },
  { text: "please stop pinging me", kind: "mute" },
  { text: "stop spamming me pls", kind: "mute" },
  { text: "no more reminders please", kind: "mute" },
  { text: "back off", kind: "mute" },
  { text: "stop reminders", kind: "mute" },
  { text: "stop!!", kind: "mute" },

  // ── unmute
  { text: "turn reminders back on", kind: "unmute" },
  { text: "remind me again", kind: "unmute" },
  { text: "start reminders again", kind: "unmute" },
  { text: "unmute me", kind: "unmute" },
  { text: "turn them back on", kind: "unmute" },
  { text: "reminders back on", kind: "unmute" },
  { text: "resume reminders", kind: "unmute" },
  { text: "you can remind me again", kind: "unmute" },
  { text: "turn reminders on again", kind: "unmute" },
  { text: "please turn reminders back on", kind: "unmute" },

  // ── duration change
  { text: "let's do 3 hrs", kind: "duration_change" },
  { text: "make it longer", kind: "duration_change" },
  { text: "make it 3 hours", kind: "duration_change" },
  { text: "change it to 90 min", kind: "duration_change" },
  { text: "make it 2 hrs", kind: "duration_change" },
  { text: "lets do 2 hours", kind: "duration_change" },
  { text: "switch to 3 hours", kind: "duration_change" },
  { text: "go with 90 minutes", kind: "duration_change" },
  { text: "change it to 2.5 hours", kind: "duration_change" },
  { text: "make that 4 hours", kind: "duration_change" },
  { text: "make it shorter", kind: "duration_change" },
  { text: "let's make it 3 hours", kind: "duration_change" },

  // ── attendance change
  { text: "whoever can make it", kind: "attendance_change" },
  { text: "whoever's free", kind: "attendance_change" },
  { text: "doesn't matter who comes", kind: "attendance_change" },
  { text: "no worries if not everyone can come", kind: "attendance_change" },
  { text: "as long as 4 of us can", kind: "attendance_change" },
  { text: "need at least 3", kind: "attendance_change" },
  { text: "as long as 4 people can come", kind: "attendance_change" },
  { text: "everyone has to make it", kind: "attendance_change" },
  { text: "we need 4 people", kind: "attendance_change" },
  { text: "at least 3 of us", kind: "attendance_change" },
  { text: "min 4 people", kind: "attendance_change" },
  { text: "whoever shows up is fine", kind: "attendance_change" },

  // ── role change (the rules leave these to Claude)
  { text: "sam is optional", kind: "role_change" },
  { text: "make theo optional", kind: "role_change" },
  { text: "priya is required", kind: "role_change" },
  { text: "sam can skip it", kind: "role_change" },
  { text: "jordan has to be there", kind: "role_change" },
  { text: "theo's optional", kind: "role_change" },
  { text: "we don't need priya", kind: "role_change" },
  { text: "make sam required", kind: "role_change" },
  { text: "alex is not required", kind: "role_change" },
  { text: "priya must come", kind: "role_change" },
  { text: "sam's a must", kind: "role_change" },
  { text: "jordan is optional i think", kind: "role_change" },

  // ── nudge
  { text: "@coral nudge", kind: "nudge" },
  { text: "nudge everyone", kind: "nudge" },
  { text: "remind everyone", kind: "nudge" },
  { text: "ping the people who haven't answered", kind: "nudge" },
  { text: "can you nudge them", kind: "nudge" },
  { text: "nudge people who haven't answered", kind: "nudge" },
  { text: "remind the ones who haven't answered", kind: "nudge" },
  { text: "ping everyone pls", kind: "nudge" },
  { text: "nudge the group", kind: "nudge" },
  { text: "could you remind everyone to vote", kind: "nudge" },
  { text: "poke everyone who hasn't voted", kind: "nudge" },
  { text: "remind people", kind: "nudge" },

  // ── new request
  { text: "dinner next weekend", kind: "new_request" },
  { text: "drinks friday", kind: "new_request" },
  { text: "lunch tomorrow", kind: "new_request" },
  { text: "anyone free for coffee saturday?", kind: "new_request" },
  { text: "let's get dinner this weekend", kind: "new_request" },
  { text: "game night thursday", kind: "new_request" },
  { text: "brunch sunday", kind: "new_request" },
  { text: "hike saturday morning", kind: "new_request" },
  { text: "wanna grab food tomorrow", kind: "new_request" },
  { text: "movie friday night", kind: "new_request" },
  { text: "coffee tues", kind: "new_request" },
  { text: "can we plan dinner next week", kind: "new_request" },

  // ── question about the plan
  { text: "when is it again?", kind: "question" },
  { text: "what time is dinner?", kind: "question" },
  { text: "where are we going?", kind: "question" },
  { text: "what's the plan", kind: "question" },
  { text: "who's coming?", kind: "question" },
  { text: "how long is dinner?", kind: "question" },
  { text: "is it still on?", kind: "question" },
  { text: "what's the location", kind: "question" },
  { text: "wait what time", kind: "question" },
  { text: "who all said yes", kind: "question" },
  { text: "what's the deadline", kind: "question" },
  { text: "is the time still good", kind: "question" },

  // ── acknowledgement: thanks, not an answer
  { text: "k thx", kind: "acknowledgement" },
  { text: "kk thanks", kind: "acknowledgement" },
  { text: "ty", kind: "acknowledgement" },
  { text: "thx!", kind: "acknowledgement" },
  { text: "thanks", kind: "acknowledgement" },
  { text: "ok thx", kind: "acknowledgement" },
  { text: "thank you", kind: "acknowledgement" },
  { text: "thx!!", kind: "acknowledgement" },
  { text: "tysm", kind: "acknowledgement" },
  { text: "got it thanks", kind: "acknowledgement" },
  { text: "cool thx", kind: "acknowledgement" },
  { text: "thanks!", kind: "acknowledgement" },

  // ── other: chatter and anything else
  { text: "lol", kind: "other" },
  { text: "haha that's funny", kind: "other" },
  { text: "omg yes lol", kind: "other" },
  { text: "see you there!", kind: "other" },
  { text: "thanks coral", kind: "other" },
  { text: "good bot", kind: "other" },
  { text: "👀", kind: "other" },
  { text: "cool cool", kind: "other" },
  { text: "hi", kind: "other" },
  { text: "ha", kind: "other" },
  { text: "stop, friday works", kind: "other" },
];

/** What the model would answer for this row: the reading the stub hands back. */
function modelReading(row: Row): ClassifyOutput {
  const base: ClassifyOutput = {
    kind: row.kind,
    vote: null,
    windows: [],
    duration_text: null,
    attendance_mode: null,
    attendance_min: null,
  };
  switch (row.kind) {
    case "vote":
      return { ...base, vote: row.vote ?? "yes" };
    case "constraint":
    case "suggested_time":
      return { ...base, windows: [{ start_local: "2026-11-07T00:00", end_local: "2026-11-08T00:00" }] };
    case "duration_change":
      return { ...base, duration_text: "3 hours" };
    case "attendance_change":
      return { ...base, attendance_mode: "whoever" };
    default:
      return base;
  }
}

function stubClient(output: ClassifyOutput) {
  const state = { calls: 0 };
  const client = {
    beta: {
      messages: {
        parse: async () => {
          state.calls++;
          return { parsed_output: output, stop_reason: "end_turn" };
        },
      },
    },
  };
  return { client: client as unknown as ConstructorParameters<typeof ClaudeBrain>[0], state };
}

const kinds = [...new Set(ROWS.map((r) => r.kind))];

test("every kind has at least ten phrasings", () => {
  for (const kind of kinds) {
    const n = ROWS.filter((r) => r.kind === kind).length;
    assert.ok(n >= 10, `${kind} has ${n}`);
  }
  assert.equal(kinds.length, 13, "all thirteen kinds are covered");
});

test("rules: whenever the rules answer, the answer is the expected kind (and vote)", () => {
  for (const row of ROWS) {
    const got = classifyWithRules(row.text, ctx);
    if (!got) continue;
    assert.equal(got.kind, row.kind, `rules read ${JSON.stringify(row.text)} as ${got.kind}`);
    if (row.vote) assert.equal(got.vote, row.vote, `vote for ${JSON.stringify(row.text)}`);
  }
});

test("rules-only (no API key): the template brain answers what the rules can, and is silent on the rest", async () => {
  const brain = new TemplateBrain();
  for (const row of ROWS) {
    const got: Classification | null = await brain.classify(row.text, ctx);
    const fromRules = classifyWithRules(row.text, ctx);
    assert.equal(got?.kind ?? null, fromRules?.kind ?? null, `template brain for ${JSON.stringify(row.text)}`);
  }
});

test("Claude path: each phrasing comes out as its kind, and the model is called only when the rules are silent", async () => {
  for (const row of ROWS) {
    const { client, state } = stubClient(modelReading(row));
    const brain = new ClaudeBrain(client);
    const got = await brain.classify(row.text, ctx);
    assert.equal(got?.kind, row.kind, `${JSON.stringify(row.text)} → ${got?.kind}`);
    if (row.vote) assert.equal(got?.vote, row.vote, `vote for ${JSON.stringify(row.text)}`);
    const answeredByRules = classifyWithRules(row.text, ctx) !== null;
    assert.equal(state.calls, answeredByRules ? 0 : 1, `model calls for ${JSON.stringify(row.text)}`);
  }
});

test("a constraint or suggestion from Claude carries its times; a vote with a constraint carries both", async () => {
  const cons = await new ClaudeBrain(stubClient(modelReading({ text: "", kind: "constraint" })).client).classify("i can't do the 7th", ctx);
  assert.equal(cons?.kind, "constraint");
  assert.equal(cons?.windows?.length, 1);
  const vote = await new ClaudeBrain(stubClient({ ...modelReading({ text: "", kind: "vote", vote: "no" }), windows: [{ start_local: "2026-11-07T00:00", end_local: "2026-11-08T00:00" }] }).client).classify("no, can't do the 7th", ctx);
  assert.equal(vote?.kind, "vote");
  assert.equal(vote?.vote, "no");
  assert.equal(vote?.windows?.length, 1);
});

test("the mute safety rule: only a whole stop request mutes", () => {
  for (const text of ["I can't stop by Saturday", "stop, Friday works", "stop by the store then dinner", "stop and get dinner friday"]) {
    assert.equal(isMuteRequest(text), false, text);
    assert.notEqual(classifyWithRules(text, ctx)?.kind, "mute", text);
  }
  for (const text of ["stop", "can you stop bugging me", "pls stop"]) assert.equal(isMuteRequest(text), true, text);
  assert.equal(isUnmuteRequest("turn reminders back on"), true);
});

test("a message neither the rules nor Claude understands comes back null, so the coordinator sends a hint", async () => {
  const { client } = stubClient({ kind: "other", vote: null, windows: [], duration_text: null, attendance_mode: null, attendance_min: null });
  const got = await new ClaudeBrain(client).classify("asdf qwerty zxc", ctx);
  assert.equal(got?.kind, "other");
  const template = await new TemplateBrain().classify("asdf qwerty zxc", ctx);
  assert.equal(template, null, "no rule matched, and no model to ask");
});
