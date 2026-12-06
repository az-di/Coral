import { test } from "node:test";
import assert from "node:assert/strict";
import { localHour } from "../src/calendar/slots.ts";
import { MemoryRepo } from "../src/db/memory.ts";
import { TemplateBrain } from "../src/llm/index.ts";
import { imessageAddress } from "../src/messaging/address.ts";
import { parseInbound } from "../src/messaging/providers/sendblue/parse.ts";
import { ConsoleMessenger } from "../src/messaging/providers/console/index.ts";
import { Coordinator, extractOptional } from "../src/plans/coordinator.ts";
import { formatSlot, localParts, startOfLocalDay, zonedTimeToUtc } from "../src/time.ts";

// What a Sendblue webhook carries, and the addresses the coordinator sees for them.
const BOT_NUMBER = "+15550000000";
const GROUP_ID = "group-1";
const ALICE = "imessage:+15550000001";
const BOB = "imessage:+15550000002";
const CARA = "imessage:+15550000003";
const GROUP = imessageAddress.wrap(GROUP_ID);
const number = imessageAddress.unwrap;

function setup({ askDuration = false } = {}) {
  const repo = new MemoryRepo();
  const messenger = new ConsoleMessenger();
  let now = new Date("2026-10-28T17:00:00Z"); // Wed 10:00 PDT
  const coordinator = new Coordinator({
    repo,
    messenger,
    brain: new TemplateBrain(),
    now: () => now,
    timezone: "America/Los_Angeles",
    calendarsEnabled: false, askDuration,
  });
  let seq = 0;
  const send = (from: string, content: string, extra: Record<string, unknown> = {}) =>
    coordinator.handleInbound(
      parseInbound({
        content,
        from_number: number(from),
        to_number: BOT_NUMBER,
        group_id: GROUP_ID,
        participants: [number(ALICE), number(BOB), number(CARA), BOT_NUMBER],
        message_handle: `in-${++seq}`,
        ...extra,
      }),
    );
  /** A private message to the bot: how everyone votes. */
  const dm = (from: string, content: string, extra: Record<string, unknown> = {}) =>
    coordinator.handleInbound(
      parseInbound({
        content,
        from_number: number(from),
        to_number: BOT_NUMBER,
        group_id: "",
        message_handle: `dm-${++seq}`,
        ...extra,
      }),
    );
  const plan = async () => (await repo.getOpenPlanForGroup(GROUP)) ?? [...repo.plans.values()].at(-1)!;
  return { repo, messenger, coordinator, send, dm, plan, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

/** Each member's private copy of a proposed time. */
const proposals = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "direct" && /Please answer by/.test(o.content));
/** The proposed times, in order, once each (every member gets the same one). */
const proposedTimes = (m: ConsoleMessenger) => [...new Set(proposals(m).map((o) => o.content.split("\n\n")[1]))];
const reminderDms = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "direct" && /Voting closes/.test(o.content));

test("happy path: request → one time, sent to each member privately → votes → locked", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner sometime next weekend");

  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(repo.members.length, 3, "bot is not a member");
  // One time per round, sent to each member, even with no calendars connected.
  assert.deepEqual(proposals(messenger).map((o) => o.to).sort(), [ALICE, BOB, CARA]);
  assert.equal(proposedTimes(messenger).length, 1);
  assert.ok(messenger.outbox.filter((o) => o.kind === "group").every((o) => !/Please answer by/.test(o.content)), "the time isn't posted to the group");
  assert.match(proposals(messenger).find((o) => o.to === BOB)!.content, /…0001 is planning dinner/);

  await dm(ALICE, "yes");
  await dm(BOB, "maybe");
  assert.equal((await plan()).status, "proposed", "still waiting on Cara");
  assert.match(messenger.outbox.at(-1)!.content, /^Got it, you're a maybe for dinner/);
  await dm(CARA, "👍");

  const locked = await plan();
  assert.equal(locked.status, "locked");
  assert.equal(locked.lockedSlotId, repo.slots[0].id);
  assert.equal(messenger.outbox.at(-1)!.kind, "group");
  assert.match(messenger.outbox.at(-1)!.content, /Locked in: dinner/);
});

test("a tapback on the private proposal counts as a vote, without a reply", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner lunch tomorrow");
  const mine = proposals(messenger).find((o) => o.to === BOB)!;
  const before = messenger.outbox.length;

  await dm(BOB, "", { reaction: "like", reply_to: { message_handle: mine.messageHandle } });
  const votes = await repo.listResponses((await plan()).id);
  assert.deepEqual(votes.map((v) => [v.slotId, v.vote]), [[repo.slots[0].id, "yes"]]);
  assert.equal(messenger.outbox.length, before, "a reaction needs no confirmation");
});

test("votes in the group chat don't count; only private ones do", async () => {
  const { repo, send, plan } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await send(BOB, "no");
  assert.equal(repo.responses.length, 0);
  assert.equal((await plan()).round, 1);
});

test("a private reply that isn't a vote asks again", async () => {
  const { repo, messenger, send, dm } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(BOB, "what's the address?");
  assert.equal(repo.responses.length, 0);
  assert.equal(messenger.outbox.at(-1)!.to, BOB);
  assert.match(messenger.outbox.at(-1)!.content, /^Sorry, I didn't catch that. Can you make dinner on /);
});

test("a vote on a time from an earlier round is turned away with the current time", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner next weekend");
  const old = proposals(messenger).find((o) => o.to === CARA)!;
  await dm(BOB, "no");
  assert.equal((await plan()).round, 2);

  await dm(CARA, "", { reaction: "like", reply_to: { message_handle: old.messageHandle } });
  const round2 = new Set(repo.slots.filter((x) => x.round === 2).map((x) => x.id));
  assert.equal(repo.responses.filter((r) => round2.has(r.slotId)).length, 0);
  assert.match(messenger.outbox.at(-1)!.content, /^That time for dinner has been replaced. The latest is /);
});

test("an essential no moves on to round 2 with the next-best time", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(BOB, "no");

  const p = await plan();
  assert.equal(p.round, 2);
  assert.equal(p.status, "proposed");
  const [r1, r2] = [1, 2].map((r) => repo.slots.filter((s) => s.round === r));
  assert.deepEqual([r1.length, r2.length], [1, 1], "one time per round");
  const round2 = messenger.outbox.filter((o) => /^That time didn't work for everyone/.test(o.content));
  assert.deepEqual(round2.map((o) => o.to).sort(), [ALICE, BOB, CARA], "everyone gets the next time privately");
  for (const a of r2) for (const b of r1) assert.ok(a.start >= b.end || a.end <= b.start, "no overlap with rejected");
  for (const s of r2) {
    const [start, end] = [s.start, s.end].map((t) => localHour(new Date(t), "America/Los_Angeles"));
    assert.ok(start >= 17 && end <= 22, `round 2 is still dinner time: ${s.start}`);
  }
});

test("once every dinner-time slot is turned down, the organizer picks instead of off-hours times", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner tomorrow");
  await dm(BOB, "no");
  assert.equal((await plan()).round, 2);
  await dm(BOB, "no");

  const p = await plan();
  assert.equal(p.status, "organizer_pick");
  // 5–7 PM and 7–9 PM are the only non-overlapping two-hour dinners between 5 and 10.
  assert.equal(repo.slots.length, 2, "no off-hours times were proposed");
  const pick = messenger.outbox.find((o) => /Reply with a number/.test(o.content))!;
  assert.deepEqual([pick.kind, pick.to], ["direct", ALICE], "the organizer picks privately");
  assert.match(messenger.outbox.at(-1)!.content, /I sent …0001 the closest options/);
});

test("an explicit time outside the activity's usual hours is honored", async () => {
  const { messenger, send, plan } = setup();
  await send(ALICE, "@planner dinner at 4pm tomorrow");
  assert.equal((await plan()).status, "proposed");
  assert.deepEqual(proposedTimes(messenger), ["Thu, Oct 29, 4:00–6:00 PM"]);
});

test("an explicit late time is proposed even past 11 PM", async () => {
  const { messenger, send } = setup();
  await send(ALICE, "@planner drinks at 11pm tomorrow");
  assert.deepEqual(proposedTimes(messenger), ["Thu, Oct 29, 11:00 PM–1:00 AM"]);
});

test("\"tomorrow\" follows the coordinator's clock as it moves", async () => {
  const { messenger, send, advance } = setup(); // Wed Oct 28
  advance(2 * 24 * 3_600_000); // Fri Oct 30
  await send(ALICE, "@planner drinks at 11pm tomorrow");
  assert.deepEqual(proposedTimes(messenger), ["Sat, Oct 31, 11:00 PM–1:00 AM"]);
});

test("\"tomorrow\" uses the real date when no clock is injected", async () => {
  const messenger = new ConsoleMessenger();
  const coordinator = new Coordinator({
    repo: new MemoryRepo(),
    messenger,
    brain: new TemplateBrain(),
    timezone: "America/Los_Angeles",
    calendarsEnabled: false, askDuration: false,
  });
  await coordinator.handleInbound(
    parseInbound({ content: "@planner drinks at 11pm tomorrow", from_number: number(ALICE), group_id: GROUP_ID, participants: [number(ALICE), number(BOB)], message_handle: "real-1" }),
  );
  const tz = "America/Los_Angeles";
  const t = localParts(startOfLocalDay(new Date(), tz, 1), tz);
  const start = zonedTimeToUtc(t.year, t.month, t.day, 23, tz);
  assert.deepEqual(proposedTimes(messenger), [formatSlot(start, new Date(start.getTime() + 2 * 3_600_000), tz)]);
});

test("there's no round limit: it keeps offering the next time until none are left, then the organizer picks", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");
  for (let i = 0; i < 20 && (await plan()).status === "proposed"; i++) await dm(BOB, "no");

  const p = await plan();
  assert.equal(p.status, "organizer_pick");
  assert.ok(p.round > 3, `more than 3 rounds: ${p.round}`);
  assert.equal(repo.slots.length, p.round - 1, "one time per round; the last round found none");
  for (const a of repo.slots) {
    for (const b of repo.slots) assert.ok(a === b || a.start >= b.end || a.end <= b.start, "no time offered twice");
  }
  assert.ok(messenger.outbox.some((o) => o.to === ALICE && /Reply with a number/.test(o.content)));

  await dm(BOB, "1"); // not the organizer: ignored
  assert.equal((await plan()).status, "organizer_pick");
  await dm(ALICE, "1");
  assert.equal((await plan()).status, "locked");
});

test("reminders (max 2), then the deadline decides without silent members", async () => {
  const { repo, messenger, coordinator, send, dm, plan, advance } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");

  const p = await plan();
  const span = Date.parse(p.deadline!) - Date.parse(p.roundStartedAt!);
  const reminders = () => reminderDms(messenger);

  advance(span * 0.5);
  await coordinator.tick();
  advance(span * 0.36);
  await coordinator.tick();
  await coordinator.tick();
  assert.equal(reminders().length, 2);
  assert.ok(reminders().every((r) => r.to === CARA));

  advance(span * 0.2);
  await coordinator.tick();
  const done = await plan();
  assert.equal(done.status, "locked");
  assert.equal(repo.slots.find((s) => s.id === done.lockedSlotId)!.optionNumber, 1);
  assert.ok(repo.members.find((m) => m.timedOut), "Cara timed out");
  assert.ok(messenger.outbox.some((o) => o.to === CARA && /went ahead and picked/.test(o.content)));
});

test("chatter and second requests are handled politely", async () => {
  const { messenger, send } = setup();
  await send(ALICE, "lol hi");
  assert.equal(messenger.outbox.length, 0, "ignores messages without a plan or mention");
  await send(ALICE, "@planner hi");
  assert.match(messenger.outbox.at(-1)!.content, /didn't quite get that/);
  await send(ALICE, "@planner dinner next weekend");
  await send(BOB, "@planner drinks friday");
  assert.match(messenger.outbox.at(-1)!.content, /still working on dinner/);
});

// ─── how long it takes ───

const groupSays = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "group").map((o) => o.content);
const slotMinutes = (s: { start: string; end: string }) => (Date.parse(s.end) - Date.parse(s.start)) / 60_000;

test("with no length in the request, the organizer is asked to confirm a guess before any time goes out", async () => {
  const { repo, messenger, send, plan } = setup({ askDuration: true });
  await send(ALICE, "@planner dinner next weekend");
  assert.equal((await plan()).status, "collecting");
  assert.equal(proposals(messenger).length, 0, "nothing proposed yet");
  assert.match(groupSays(messenger).at(-1)!, /^…0001, how long should dinner take\? I'm guessing about 2 hours\. Reply 👍 or "sounds good"/);

  // Someone else's reply isn't the answer, and neither is the organizer's unrelated chatter.
  await send(BOB, "3 hours");
  await send(ALICE, "can't wait!");
  assert.equal((await plan()).request.durationConfirmed, undefined);

  await send(ALICE, "make it 3 hours");
  const p = await plan();
  assert.deepEqual([p.request.durationMinutes, p.request.durationConfirmed, p.status], [180, true, "proposed"]);
  assert.ok(groupSays(messenger).includes("Got it, I'll plan 3 hours for dinner."));
  assert.equal(slotMinutes(repo.slots[0]), 180, "the proposed time is the new length");
  assert.equal(proposals(messenger).length, 3);
});

test("a 👍 on the question, or \"sounds good\", keeps the guess", async () => {
  for (const answer of [{ content: "", reaction: "like" }, { content: "sounds good" }]) {
    const { repo, messenger, send, plan } = setup({ askDuration: true });
    await send(ALICE, "@planner lunch tomorrow");
    const question = messenger.outbox.at(-1)!;
    const { content, ...extra } = answer;
    await send(ALICE, content, extra.reaction ? { reaction: extra.reaction, reply_to: { message_handle: question.messageHandle } } : {});
    assert.equal((await plan()).status, "proposed");
    assert.equal(slotMinutes(repo.slots[0]), 90);
    assert.ok(groupSays(messenger).includes("Great, 90 minutes for lunch it is."));
  }
});

test("an @mention without a length asks again; \"longer\" adds an hour", async () => {
  const { messenger, send, plan } = setup({ askDuration: true });
  await send(ALICE, "@planner dinner next weekend");
  await send(ALICE, "@planner hmm not sure");
  assert.match(groupSays(messenger).at(-1)!, /^How long should dinner take\? Reply with a length like "90 minutes"/);
  await send(ALICE, "@planner a bit longer");
  assert.equal((await plan()).request.durationMinutes, 180);
});

test("with no answer, the guess is used once the grace period ends", async () => {
  const { coordinator, messenger, send, plan, advance } = setup({ askDuration: true });
  await send(ALICE, "@planner dinner next weekend");
  advance(11 * 60_000);
  await coordinator.tick();
  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(p.request.durationMinutes, 120);
  assert.equal(proposals(messenger).length, 3);
  await send(ALICE, "3 hours");
  assert.equal((await plan()).request.durationMinutes, 120, "too late: the times already went out");
});

test("a request that says how long isn't asked about", async () => {
  const { repo, messenger, send, plan } = setup({ askDuration: true });
  await send(ALICE, "@planner a 4 hour hike saturday");
  assert.equal((await plan()).status, "proposed");
  assert.ok(!groupSays(messenger).some((t) => /how long should/.test(t)));
  assert.equal(slotMinutes(repo.slots[0]), 240);
});

test("a new length moves the end of an asked-for time with it", async () => {
  const { send, plan } = setup({ askDuration: true });
  await send(ALICE, "@planner dinner at 8 tomorrow");
  assert.deepEqual([(await plan()).request.preferredStartHour, (await plan()).request.preferredEndHour], [20, 22]);
  await send(ALICE, "3");
  assert.deepEqual([(await plan()).request.preferredStartHour, (await plan()).request.preferredEndHour], [20, 23]);
});

test("a DM gets a how-to reply instead of starting a plan", async () => {
  const { repo, coordinator, messenger } = setup();
  await coordinator.handleInbound(
    parseInbound({ content: "hello?", from_number: number(ALICE), to_number: BOT_NUMBER, group_id: "", message_handle: "dm-1" }),
  );
  assert.equal(repo.plans.size, 0);
  assert.equal(messenger.outbox.at(-1)?.to, ALICE);
  assert.match(messenger.outbox.at(-1)!.content, /Add me to your group/);
});

test("a private message about a closed plan says voting is over", async () => {
  const { messenger, send, dm, plan } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  await dm(CARA, "yes");
  assert.equal((await plan()).status, "locked");
  const mine = proposals(messenger).find((o) => o.to === BOB)!;
  await dm(BOB, "no", { reply_to: { message_handle: mine.messageHandle } });
  assert.equal(messenger.outbox.at(-1)!.content, "Voting for dinner has already closed.");
});

test("a failed DM (e.g. allowlist rejection) doesn't break the plan", async () => {
  const { messenger, send, plan } = setup();
  messenger.sendDirect = async () => {
    throw new Error("Target not allowed for this project");
  };
  await send(ALICE, "@planner dinner next weekend");
  assert.equal((await plan()).status, "proposed");
});

test("organizer can mark people optional inline", () => {
  const { request, optionalPhones } = extractOptional("dinner next weekend optional: +15550000002, (555) 000-0003");
  assert.equal(request, "dinner next weekend");
  assert.deepEqual([...optionalPhones], ["+15550000002", "+15550000003"]);
});

test("someone who voted isn't reminded; someone who didn't is", async () => {
  const { messenger, coordinator, send, dm, plan, advance } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "maybe");

  const p = await plan();
  const span = Date.parse(p.deadline!) - Date.parse(p.roundStartedAt!);
  advance(span * 0.5);
  await coordinator.tick();
  assert.deepEqual(reminderDms(messenger).map((r) => r.to), [CARA]);
});

test("reminders respect the cap and skip people who already voted", async () => {
  const { repo, messenger, coordinator, send, dm, plan, advance } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");

  const p = await plan();
  const span = Date.parse(p.deadline!) - Date.parse(p.roundStartedAt!);
  const bob = await repo.upsertUserByAddress(BOB);
  await repo.updateMember(p.id, bob.id, { remindersSent: 2 }); // already used up
  advance(span * 0.9);
  await coordinator.tick();
  assert.deepEqual(reminderDms(messenger).map((o) => o.to), [CARA], "Bob is capped");
});

const roleOf = async (repo: MemoryRepo, phone: string) => {
  const user = await repo.upsertUserByAddress(phone);
  return repo.members.find((m) => m.userId === user.id)!.role;
};

test("organizer marks people optional by name when starting a plan", async () => {
  const { repo, messenger, send, plan } = setup();
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@planner dinner next weekend, Cara is optional");
  assert.equal((await plan()).request.activity, "dinner", "the role clause isn't part of the request");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(await roleOf(repo, BOB), "essential");
  assert.match(messenger.outbox[0].content, /^On it! .* Cara is optional\./);
});

test("mid-plan role change by name settles the round when the rest already agreed", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@planner dinner next weekend");
  await dm(ALICE, "yes");
  assert.equal((await plan()).status, "proposed");

  await send(BOB, "@planner Cara is optional");
  assert.match(messenger.outbox.at(-1)!.content, /Only …0001, who started this plan/);
  assert.equal(await roleOf(repo, CARA), "essential", "only the organizer can change roles");

  await send(ALICE, "@planner Bob and Cara are optional");
  assert.ok(messenger.outbox.some((o) => o.content === "Got it: Bob and Cara are optional."));
  assert.equal((await plan()).status, "locked", "Alice is the only required member and said yes");
});

test("an unknown name is asked about once, then applied when that person introduces themselves", async () => {
  const { repo, messenger, send } = setup();
  await send(ALICE, "@planner dinner next weekend, Sam is optional");
  const questions = () => messenger.outbox.filter((o) => /I don't know who Sam is yet/.test(o.content));
  assert.equal(questions().length, 1);
  assert.match(questions()[0].content, /reply "@planner I'm Sam"/);

  await send(ALICE, "@planner Sam is optional");
  assert.equal(questions().length, 1, "doesn't ask again");

  await send(CARA, "@planner I'm Sam");
  assert.equal((await repo.upsertUserByAddress(CARA)).name, "Sam");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(messenger.outbox.at(-1)!.content, "Thanks, Sam! You're optional for dinner.");
});

test("an ambiguous name gets one question; the organizer answers with the full name", async () => {
  const { repo, messenger, send, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Sam Lee" });
  await repo.upsertUserByAddress(CARA, { name: "Sam Patel" });
  await send(ALICE, "@planner dinner next weekend");
  await send(ALICE, "@planner sam is optional");
  assert.match(messenger.outbox.at(-1)!.content, /^Which Sam do you mean: Sam Lee or Sam Patel\?/);
  assert.equal(await roleOf(repo, BOB), "essential");

  await send(ALICE, "@planner Sam Patel");
  assert.equal(messenger.outbox.at(-1)!.content, "Got it: Sam Patel is optional.");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(await roleOf(repo, BOB), "essential");
  assert.deepEqual((await plan()).pendingRoles, []);
});

test("introducing yourself outside a plan just saves the name", async () => {
  const { repo, messenger, send } = setup();
  await send(BOB, "@planner my name is bob");
  assert.equal((await repo.upsertUserByAddress(BOB)).name, "Bob");
  assert.equal(messenger.outbox.at(-1)!.content, "Nice to meet you, Bob!");
  assert.equal(repo.plans.size, 0);
});

test("any member can make themselves optional, but not required and not someone else", async () => {
  const { repo, messenger, send } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@planner dinner next weekend, Bob is optional");

  await send(CARA, "@planner I'm optional");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(messenger.outbox.at(-1)!.content, "Got it: Cara is optional.");

  await send(BOB, "@planner I'm required");
  assert.equal(await roleOf(repo, BOB), "optional", "can't override the organizer");
  assert.match(messenger.outbox.at(-1)!.content, /^Only …0001/);

  await send(CARA, "@planner I'm optional and Bob is required");
  assert.equal(await roleOf(repo, BOB), "optional", "a mixed statement is the organizer's call");
});

test("preferences in chat are saved, confirmed in one line, and don't start a plan", async () => {
  const { repo, messenger, send } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(BOB, "@planner I don't do mornings");
  assert.equal(messenger.outbox.at(-1)!.content, "Saved for Bob: never mornings.");
  assert.equal(repo.plans.size, 0);

  await send(BOB, "@planner I prefer evenings");
  const bob = await repo.upsertUserByAddress(BOB);
  assert.deepEqual(await repo.getPreferences(bob.id), {
    preferredTimes: ["evening"],
    preferredDays: [],
    never: [{ days: [0, 1, 2, 3, 4, 5, 6], from: 5, to: 12 }],
  });
});

test("a never-time in chat is a hard filter on the next proposal, even mid-plan", async () => {
  const { repo, send } = setup();
  await send(BOB, "@planner nothing after 7pm");
  await send(ALICE, "@planner dinner next weekend");
  const starts = repo.slots.map((s) => localHour(new Date(s.start), "America/Los_Angeles"));
  assert.ok(starts.length > 0);
  assert.ok(starts.every((h) => h === 17), `dinner (2h) has to end by 7 PM: ${starts}`);
});

test("a one-off constraint with no plan open doesn't start one", async () => {
  const { repo, messenger, send } = setup();
  await send(BOB, "@planner I can't do this Saturday");
  assert.equal(repo.plans.size, 0);
  assert.equal(messenger.outbox.length, 1);
  assert.match(messenger.outbox[0].content, /^There's nothing scheduled right now\./);
  assert.equal(repo.preferences.size, 0, "never saved as a preference");
});

test("a one-off constraint during a plan is a 'no' on the time if it matches, which moves on", async () => {
  const { repo, messenger, send, plan } = setup();
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@planner dinner next weekend"); // Sat Nov 7 – Sun Nov 8
  const [first] = repo.slots;
  const day = (iso: string) => localParts(new Date(iso), "America/Los_Angeles").weekday;
  assert.equal(day(first.start), 6, "Saturday first");

  await send(CARA, "@planner I can't do next sunday");
  assert.match(messenger.outbox.at(-1)!.content, /The current time isn't then\./);
  assert.equal(repo.responses.length, 0);

  await send(CARA, "@planner I can't do next saturday");
  const cara = await repo.upsertUserByAddress(CARA);
  assert.deepEqual(
    repo.responses.filter((r) => r.userId === cara.id).map((r) => [r.slotId, r.vote]),
    [[first.id, "no"]],
  );
  assert.ok(messenger.outbox.some((o) => /^Got it, Cara: marked you as a no for the current time\./.test(o.content)));
  assert.equal(repo.preferences.size, 0, "plan-scoped only");
  assert.equal((await plan()).round, 2, "an essential no moves on right away");
});

test("a constraint that matches no current option says so and changes nothing", async () => {
  const { repo, messenger, send } = setup();
  await send(ALICE, "@planner dinner next weekend");
  await send(BOB, "@planner I'm busy tomorrow");
  assert.equal(repo.responses.length, 0);
  assert.match(messenger.outbox.at(-1)!.content, /The current time isn't then\./);
});
