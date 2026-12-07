import { test } from "node:test";
import assert from "node:assert/strict";
import { localHour } from "../src/calendar/slots.ts";
import { MemoryRepo } from "../src/db/memory.ts";
import { TemplateBrain } from "../src/llm/index.ts";
import { classifyWithRules } from "../src/llm/classify.ts";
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

/** The follow-up question's wait (30 minutes). The default is 0: no question, the next round goes out at once. */
const FOLLOW_UP = 30 * 60_000;

function setup({ askDuration = false, followUpWaitMs = 0, brain = new TemplateBrain() }: { askDuration?: boolean; followUpWaitMs?: number; brain?: TemplateBrain } = {}) {
  const repo = new MemoryRepo();
  const messenger = new ConsoleMessenger();
  let now = new Date("2026-10-28T17:00:00Z"); // Wed 10:00 PDT
  const coordinator = new Coordinator({
    repo,
    messenger,
    brain,
    now: () => now,
    timezone: "America/Los_Angeles",
    calendarsEnabled: false, askDuration, followUpWaitMs,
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
/** The question sent to someone who said no: "is there a time that works better?" */
const followUpAsks = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "direct" && /works better for you/.test(o.content));

/** Lets the follow-up wait (30 min by default) run out, so the next round goes out. */
const letFollowUpLapse = async (ctx: { advance: (ms: number) => void; coordinator: Coordinator }) => {
  ctx.advance(31 * 60_000);
  await ctx.coordinator.tick();
};

test("happy path: request → one time, sent to each member privately → votes → locked", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner sometime next weekend");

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
  await send(ALICE, "@coral lunch tomorrow");
  const mine = proposals(messenger).find((o) => o.to === BOB)!;
  const before = messenger.outbox.length;

  await dm(BOB, "", { reaction: "like", reply_to: { message_handle: mine.messageHandle } });
  const votes = await repo.listResponses((await plan()).id);
  assert.deepEqual(votes.map((v) => [v.slotId, v.vote]), [[repo.slots[0].id, "yes"]]);
  assert.equal(messenger.outbox.length, before, "a reaction needs no confirmation");
});

test("votes in the group chat don't count; only private ones do", async () => {
  const { repo, send, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "no");
  assert.equal(repo.responses.length, 0);
  assert.equal((await plan()).round, 1);
});

test("a private reply that isn't a vote asks again", async () => {
  const { repo, messenger, send, dm } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "what's the address?");
  assert.equal(repo.responses.length, 0);
  assert.equal(messenger.outbox.at(-1)!.to, BOB);
  assert.match(messenger.outbox.at(-1)!.content, /^Sorry, I didn't catch that\. Reply 👍, 👎, or ❓ to the time, or say 'stop' to pause reminders\./);
});

test("a vote on a time from an earlier round is turned away with the current time", async () => {
  const ctx = setup();
  const { repo, messenger, send, dm, plan } = ctx;
  await send(ALICE, "@coral dinner next weekend");
  const old = proposals(messenger).find((o) => o.to === CARA)!;
  await dm(BOB, "no");
  await letFollowUpLapse(ctx);
  assert.equal((await plan()).round, 2);

  await dm(CARA, "", { reaction: "like", reply_to: { message_handle: old.messageHandle } });
  const round2 = new Set(repo.slots.filter((x) => x.round === 2).map((x) => x.id));
  assert.equal(repo.responses.filter((r) => round2.has(r.slotId)).length, 0);
  assert.match(messenger.outbox.at(-1)!.content, /^That time for dinner has been replaced. The latest is /);
});

test("an essential no moves on to round 2 with the next-best time", async () => {
  const ctx = setup();
  const { repo, messenger, send, dm, plan } = ctx;
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  await letFollowUpLapse(ctx);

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
  const ctx = setup();
  const { repo, messenger, send, dm, plan } = ctx;
  await send(ALICE, "@coral dinner tomorrow");
  await dm(BOB, "no");
  await letFollowUpLapse(ctx);
  assert.equal((await plan()).round, 2);
  await dm(BOB, "no");
  await letFollowUpLapse(ctx);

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
  await send(ALICE, "@coral dinner at 4pm tomorrow");
  assert.equal((await plan()).status, "proposed");
  assert.deepEqual(proposedTimes(messenger), ["Thu, Oct 29, 4:00–6:00 PM"]);
});

test("an explicit late time is proposed even past 11 PM", async () => {
  const { messenger, send } = setup();
  await send(ALICE, "@coral drinks at 11pm tomorrow");
  assert.deepEqual(proposedTimes(messenger), ["Thu, Oct 29, 11:00 PM–1:00 AM"]);
});

test("\"tomorrow\" follows the coordinator's clock as it moves", async () => {
  const { messenger, send, advance } = setup(); // Wed Oct 28
  advance(2 * 24 * 3_600_000); // Fri Oct 30
  await send(ALICE, "@coral drinks at 11pm tomorrow");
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
    parseInbound({ content: "@coral drinks at 11pm tomorrow", from_number: number(ALICE), group_id: GROUP_ID, participants: [number(ALICE), number(BOB)], message_handle: "real-1" }),
  );
  const tz = "America/Los_Angeles";
  const t = localParts(startOfLocalDay(new Date(), tz, 1), tz);
  const start = zonedTimeToUtc(t.year, t.month, t.day, 23, tz);
  assert.deepEqual(proposedTimes(messenger), [formatSlot(start, new Date(start.getTime() + 2 * 3_600_000), tz)]);
});

test("there's no round limit: it keeps offering the next time until none are left, then the organizer picks", async () => {
  const ctx = setup();
  const { repo, messenger, send, dm, plan } = ctx;
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  for (let i = 0; i < 40 && (await plan()).status !== "organizer_pick"; i++) {
    if ((await plan()).status === "proposed") await dm(BOB, "no");
    else await letFollowUpLapse(ctx);
  }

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
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");

  const p = await plan();
  const reminders = () => reminderDms(messenger);
  // Round starts 10:00 PDT, deadline is 24h later. The day-before nudge doesn't fit, so: 3 hours
  // before (7 AM, in quiet hours, so moved to 9:59 PM the night before), then 30 minutes before.
  const H = 3_600_000;
  let elapsed = 0;
  const goTo = async (hours: number) => {
    advance(hours * H - elapsed);
    elapsed = hours * H;
    await coordinator.tick();
  };
  await goTo(11.5);
  assert.equal(reminders().length, 0);
  await goTo(12.1);
  assert.equal(reminders().length, 1, "the 3-hour nudge, moved out of quiet hours");
  await goTo(23);
  assert.equal(reminders().length, 1);
  await goTo(23.6);
  assert.equal(reminders().length, 2, "the 30-minute nudge");
  assert.ok(reminders().every((r) => r.to === CARA));

  await goTo(24.1);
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
  await send(ALICE, "@coral hi");
  assert.match(messenger.outbox.at(-1)!.content, /didn't quite get that/);
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral drinks friday");
  assert.match(messenger.outbox.at(-1)!.content, /still working on dinner/);
});

// ─── how long it takes ───

const groupSays = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "group").map((o) => o.content);
const slotMinutes = (s: { start: string; end: string }) => (Date.parse(s.end) - Date.parse(s.start)) / 60_000;

test("with no length in the request, the organizer is asked to confirm a guess before any time goes out", async () => {
  const { repo, messenger, send, plan } = setup({ askDuration: true });
  await send(ALICE, "@coral dinner next weekend");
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
    await send(ALICE, "@coral lunch tomorrow");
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
  await send(ALICE, "@coral dinner next weekend");
  await send(ALICE, "@coral hmm not sure");
  assert.match(groupSays(messenger).at(-1)!, /^How long should dinner take\? Reply with a length like "90 minutes"/);
  await send(ALICE, "@coral a bit longer");
  assert.equal((await plan()).request.durationMinutes, 180);
});

test("with no answer, the guess is used once the grace period ends", async () => {
  const { coordinator, messenger, send, plan, advance } = setup({ askDuration: true });
  await send(ALICE, "@coral dinner next weekend");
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
  await send(ALICE, "@coral a 4 hour hike saturday");
  assert.equal((await plan()).status, "proposed");
  assert.ok(!groupSays(messenger).some((t) => /how long should/.test(t)));
  assert.equal(slotMinutes(repo.slots[0]), 240);
});

test("a new length moves the end of an asked-for time with it", async () => {
  const { send, plan } = setup({ askDuration: true });
  await send(ALICE, "@coral dinner at 8 tomorrow");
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
  await send(ALICE, "@coral dinner next weekend");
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
  await send(ALICE, "@coral dinner next weekend");
  assert.equal((await plan()).status, "proposed");
});

test("organizer can mark people optional inline", () => {
  const { request, optionalPhones } = extractOptional("dinner next weekend optional: +15550000002, (555) 000-0003");
  assert.equal(request, "dinner next weekend");
  assert.deepEqual([...optionalPhones], ["+15550000002", "+15550000003"]);
});

test("someone who voted isn't reminded; someone who didn't is", async () => {
  const { messenger, coordinator, send, dm, plan, advance } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "maybe");

  const p = await plan();
  advance(12.1 * 3_600_000); // 10:00 PDT + 12h6m: the 3-hour nudge, moved out of quiet hours
  await coordinator.tick();
  assert.deepEqual(reminderDms(messenger).map((r) => r.to), [CARA]);
});

test("reminders respect the cap and skip people who already voted", async () => {
  const { repo, messenger, coordinator, send, dm, plan, advance } = setup();
  await send(ALICE, "@coral dinner next weekend");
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
  await send(ALICE, "@coral dinner next weekend, Cara is optional");
  assert.equal((await plan()).request.activity, "dinner", "the role clause isn't part of the request");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(await roleOf(repo, BOB), "essential");
  assert.match(messenger.outbox[0].content, /^On it! .* Cara is optional\./);
});

test("mid-plan role change by name settles the round when the rest already agreed", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  assert.equal((await plan()).status, "proposed");

  await send(BOB, "@coral Cara is optional");
  assert.match(messenger.outbox.at(-1)!.content, /Only …0001, who started this plan/);
  assert.equal(await roleOf(repo, CARA), "essential", "only the organizer can change roles");

  await send(ALICE, "@coral Bob and Cara are optional");
  assert.ok(messenger.outbox.some((o) => o.content === "Got it: Bob and Cara are optional."));
  assert.equal((await plan()).status, "locked", "Alice is the only required member and said yes");
});

test("an unknown name is asked about once, then applied when that person introduces themselves", async () => {
  const { repo, messenger, send } = setup();
  await send(ALICE, "@coral dinner next weekend, Sam is optional");
  const questions = () => messenger.outbox.filter((o) => /I don't know who Sam is yet/.test(o.content));
  assert.equal(questions().length, 1);
  assert.match(questions()[0].content, /reply "@coral I'm Sam"/);

  await send(ALICE, "@coral Sam is optional");
  assert.equal(questions().length, 1, "doesn't ask again");

  await send(CARA, "@coral I'm Sam");
  assert.equal((await repo.upsertUserByAddress(CARA)).name, "Sam");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(messenger.outbox.at(-1)!.content, "Thanks, Sam! You're optional for dinner.");
});

test("an ambiguous name gets one question; the organizer answers with the full name", async () => {
  const { repo, messenger, send, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Sam Lee" });
  await repo.upsertUserByAddress(CARA, { name: "Sam Patel" });
  await send(ALICE, "@coral dinner next weekend");
  await send(ALICE, "@coral sam is optional");
  assert.match(messenger.outbox.at(-1)!.content, /^Which Sam do you mean: Sam Lee or Sam Patel\?/);
  assert.equal(await roleOf(repo, BOB), "essential");

  await send(ALICE, "@coral Sam Patel");
  assert.equal(messenger.outbox.at(-1)!.content, "Got it: Sam Patel is optional.");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(await roleOf(repo, BOB), "essential");
  assert.deepEqual((await plan()).pendingRoles, []);
});

test("introducing yourself outside a plan just saves the name", async () => {
  const { repo, messenger, send } = setup();
  await send(BOB, "@coral my name is bob");
  assert.equal((await repo.upsertUserByAddress(BOB)).name, "Bob");
  assert.equal(messenger.outbox.at(-1)!.content, "Nice to meet you, Bob!");
  assert.equal(repo.plans.size, 0);
});

test("any member can make themselves optional, but not required and not someone else", async () => {
  const { repo, messenger, send } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, Bob is optional");

  await send(CARA, "@coral I'm optional");
  assert.equal(await roleOf(repo, CARA), "optional");
  assert.equal(messenger.outbox.at(-1)!.content, "Got it: Cara is optional.");

  await send(BOB, "@coral I'm required");
  assert.equal(await roleOf(repo, BOB), "optional", "can't override the organizer");
  assert.match(messenger.outbox.at(-1)!.content, /^Only …0001/);

  await send(CARA, "@coral I'm optional and Bob is required");
  assert.equal(await roleOf(repo, BOB), "optional", "a mixed statement is the organizer's call");
});

test("preferences in chat are saved, confirmed in one line, and don't start a plan", async () => {
  const { repo, messenger, send } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(BOB, "@coral I don't do mornings");
  assert.equal(messenger.outbox.at(-1)!.content, "Saved for Bob: never mornings.");
  assert.equal(repo.plans.size, 0);

  await send(BOB, "@coral I prefer evenings");
  const bob = await repo.upsertUserByAddress(BOB);
  assert.deepEqual(await repo.getPreferences(bob.id), {
    preferredTimes: ["evening"],
    preferredDays: [],
    never: [{ days: [0, 1, 2, 3, 4, 5, 6], from: 5, to: 12 }],
  });
});

test("a never-time in chat is a hard filter on the next proposal, even mid-plan", async () => {
  const { repo, send } = setup();
  await send(BOB, "@coral nothing after 7pm");
  await send(ALICE, "@coral dinner next weekend");
  const starts = repo.slots.map((s) => localHour(new Date(s.start), "America/Los_Angeles"));
  assert.ok(starts.length > 0);
  assert.ok(starts.every((h) => h === 17), `dinner (2h) has to end by 7 PM: ${starts}`);
});

test("a one-off constraint with no plan open doesn't start one", async () => {
  const { repo, messenger, send } = setup();
  await send(BOB, "@coral I can't do this Saturday");
  assert.equal(repo.plans.size, 0);
  assert.equal(messenger.outbox.length, 1);
  assert.match(messenger.outbox[0].content, /^There's nothing scheduled right now\./);
  assert.equal(repo.preferences.size, 0, "never saved as a preference");
});

test("a one-off constraint during a plan is a 'no' on the time if it matches, which moves on", async () => {
  const ctx = setup();
  const { repo, messenger, send, plan } = ctx;
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend"); // Sat Nov 7 – Sun Nov 8
  const [first] = repo.slots;
  const day = (iso: string) => localParts(new Date(iso), "America/Los_Angeles").weekday;
  assert.equal(day(first.start), 6, "Saturday first");

  await send(CARA, "@coral I can't do next friday");
  assert.match(messenger.outbox.at(-1)!.content, /The current time isn't then\./);
  assert.equal(repo.responses.length, 0);

  await send(CARA, "@coral I can't do next saturday");
  const cara = await repo.upsertUserByAddress(CARA);
  assert.deepEqual(
    repo.responses.filter((r) => r.userId === cara.id).map((r) => [r.slotId, r.vote]),
    [[first.id, "no"]],
  );
  assert.ok(messenger.outbox.some((o) => /^Got it, Cara: marked you as a no for the current time\./.test(o.content)));
  assert.equal(repo.preferences.size, 0, "plan-scoped only");
  // A constraint is saved for the plan, and its "no" moves on at once: no "works better?" DM.
  assert.equal(followUpAsks(messenger).length, 0, "no follow-up question for a group constraint");
  assert.equal((await plan()).status, "proposed");
  assert.equal((await plan()).round, 2);
});

test("a constraint that matches no current option says so and changes nothing", async () => {
  const { repo, messenger, send } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral I'm busy tomorrow");
  assert.equal(repo.responses.length, 0);
  assert.match(messenger.outbox.at(-1)!.content, /The current time isn't then\./);
});

// ─── the follow-up after an essential "no" ───

const weekdayOf = (iso: string) => localParts(new Date(iso), "America/Los_Angeles").weekday;
const groupMessageCount = (m: ConsoleMessenger) => m.outbox.filter((o) => o.kind === "group").length;

test("follow-up: a constraint reply is saved for the plan, and the next time avoids it", async () => {
  const { repo, messenger, send, dm, plan } = setup({ followUpWaitMs: FOLLOW_UP });
  await send(ALICE, "@coral dinner next weekend");
  assert.equal(weekdayOf(repo.slots[0].start), 6, "Saturday first");
  const groupBefore = groupMessageCount(messenger);

  await dm(BOB, "no");
  assert.equal((await plan()).status, "asking");
  assert.equal(followUpAsks(messenger).length, 1, "Bob is asked for a better time, privately");
  await dm(BOB, "I can't do Saturday");

  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(p.round, 2);
  const bob = await repo.upsertUserByAddress(BOB);
  assert.deepEqual(p.constraints.map((c) => c.userId), [bob.id], "saved for the rest of the plan");
  assert.equal(weekdayOf(repo.slots.find((s) => s.round === 2)!.start), 0, "round 2 is Sunday, not Saturday");
  assert.equal(groupMessageCount(messenger), groupBefore, "the group hears nothing until the next round");
});

test("follow-up: a suggested time goes to the organizer, and the next round uses it only if they say yes", async () => {
  const { repo, messenger, send, dm, plan } = setup({ followUpWaitMs: FOLLOW_UP });
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  const groupBefore = groupMessageCount(messenger);

  await dm(BOB, "Sunday evening works better");
  assert.equal(groupMessageCount(messenger), groupBefore, "still nothing for the group");
  const toOrganizer = messenger.outbox.filter((o) => o.kind === "direct" && o.to === ALICE && /suggested .* instead/.test(o.content));
  assert.equal(toOrganizer.length, 1, "the organizer decides");
  assert.match(toOrganizer[0].content, /suggested Sun, Nov 8, 5 PM–10 PM instead, for dinner\. Should I try for that time\?/);
  assert.equal((await plan()).status, "asking", "waiting on the organizer");

  await dm(ALICE, "yes");
  const p = await plan();
  assert.equal(p.round, 2);
  const round2 = repo.slots.find((s) => s.round === 2)!;
  assert.equal(weekdayOf(round2.start), 0, "round 2 is on Sunday");
  const hour = localHour(new Date(round2.start), "America/Los_Angeles");
  assert.ok(hour >= 17 && hour + 2 <= 22, `round 2 is in the suggested evening: ${hour}`);
});

test("follow-up: if the organizer says no to a suggestion, the usual next time goes out", async () => {
  const { repo, send, dm, plan } = setup({ followUpWaitMs: FOLLOW_UP });
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  await dm(BOB, "Sunday evening works better");
  await dm(ALICE, "no");

  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(p.round, 2);
  assert.equal(repo.slots.filter((s) => s.round === 2).length, 1);
});

test("follow-up: no reply in time moves on, and the organizer hears about an unanswered suggestion", async () => {
  const ctx = setup({ followUpWaitMs: FOLLOW_UP });
  const { messenger, send, dm, plan, advance, coordinator } = ctx;
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  await dm(BOB, "Sunday evening works better");

  advance(29 * 60_000);
  await coordinator.tick();
  assert.equal((await plan()).status, "asking", "still inside the 30-minute wait");

  advance(2 * 60_000);
  await coordinator.tick();
  assert.equal((await plan()).round, 2, "the wait ran out, so round 2 went out");
  assert.ok(
    messenger.outbox.some((o) => o.to === ALICE && /^I didn't hear back about Sun, Nov 8, 5 PM–10 PM, so I'll keep to the usual times for dinner\./.test(o.content)),
    "the organizer is told the suggestion wasn't answered",
  );
});

test("follow-up: a reply with nothing usable ('no idea') moves on right away", async () => {
  const { send, dm, plan, messenger } = setup({ followUpWaitMs: FOLLOW_UP });
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  await dm(BOB, "no idea");

  assert.equal((await plan()).round, 2, "no wait once there's nothing to wait for");
  assert.equal((await plan()).status, "proposed");
  assert.equal(followUpAsks(messenger).length, 1);
});

test("follow-up: with several no voters, the step waits until each has replied; one unhelpful reply only finishes that person", async () => {
  const { send, dm, plan, messenger, repo } = setup({ followUpWaitMs: FOLLOW_UP });
  await send(ALICE, "@coral dinner next weekend");
  await dm(CARA, "no");
  assert.equal((await plan()).status, "asking");
  await dm(BOB, "no"); // during the wait: Bob is asked too
  assert.equal(followUpAsks(messenger).length, 2, "both no voters are asked");

  await dm(CARA, "no idea");
  assert.equal((await plan()).status, "asking", "Cara's reply doesn't end it while Bob is still to answer");

  await dm(BOB, "I can't do Saturday");
  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(p.round, 2);
  assert.equal(repo.slots.find((s) => s.round === 2) !== undefined, true);
});

// ─── attendance modes, end to end ───

test("attendance: min N locks as soon as N people can make it, with the required people in", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, need at least 2, Cara is optional");

  assert.deepEqual((await plan()).attendance, { kind: "min", count: 2 });
  assert.ok(
    messenger.outbox.some((o) => o.kind === "group" && /lock dinner as soon as 2 people can make it/.test(o.content)),
    "the mode is confirmed in one line in the group",
  );
  await dm(ALICE, "yes");
  assert.equal((await plan()).status, "proposed");
  await dm(BOB, "yes");
  assert.equal((await plan()).status, "locked", "locked with Cara, who is optional, still silent");
});

test("attendance: min N still needs the required people", async () => {
  const { send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend, need at least 2");
  await dm(BOB, "yes");
  await dm(CARA, "yes");
  assert.equal((await plan()).status, "proposed", "the organizer is required and hasn't said yes");
  await dm(ALICE, "yes");
  assert.equal((await plan()).status, "locked");
});

test("attendance: min N, an optional no that keeps N reachable doesn't trigger a follow-up", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, need at least 2, Cara is optional");
  await dm(CARA, "no");
  assert.equal((await plan()).status, "proposed");
  assert.equal(followUpAsks(messenger).length, 0);
});

test("attendance: min N, an optional no that drops the time below N asks for a better time", async () => {
  const { repo, messenger, send, dm, plan } = setup({ followUpWaitMs: FOLLOW_UP });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, need at least 3, Cara is optional");
  await dm(CARA, "no");
  assert.equal((await plan()).status, "asking");
  assert.equal(followUpAsks(messenger).length, 1, "Cara is asked, since her no drops the time below 3");
});

test("attendance: whoever, an optional no is out, with no follow-up and no new round", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, whoever's free, Cara is optional");
  await dm(CARA, "no");

  assert.equal((await plan()).status, "proposed");
  assert.equal((await plan()).round, 1, "no new round");
  assert.equal(followUpAsks(messenger).length, 0, "no follow-up");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  assert.equal((await plan()).status, "locked", "the people still in decide");
});

test("attendance: whoever, a required person's no still gets the follow-up", async () => {
  const { repo, messenger, send, dm, plan } = setup({ followUpWaitMs: FOLLOW_UP });
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(ALICE, "@coral dinner next weekend, whoever's free, Bob is required");
  await dm(BOB, "no");
  assert.equal((await plan()).status, "asking");
  assert.equal(followUpAsks(messenger).length, 1);
});

test("attendance: whoever, at the deadline the time with the most yes and maybe locks", async () => {
  const ctx = setup();
  const { repo, send, dm, plan, advance, coordinator } = ctx;
  await send(ALICE, "@coral dinner next weekend, whoever's free");
  await dm(ALICE, "yes");
  await dm(BOB, "maybe");
  // Cara never answers: at the deadline she's out and the time locks with the people who said yes or maybe.
  const p = await plan();
  advance(Date.parse(p.deadline!) - Date.parse(p.roundStartedAt!) + 1000);
  await coordinator.tick();
  assert.equal((await plan()).status, "locked");
  assert.equal(repo.slots.find((s) => s.id === (repo.plans.get(p.id)!.lockedSlotId))!.round, 1);
});

test("attendance: only the organizer can change it mid-plan, and the change is confirmed in the group", async () => {
  const { repo, messenger, send, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral whoever's free");
  assert.deepEqual((await plan()).attendance, { kind: "everyone" });
  assert.ok(messenger.outbox.some((o) => /^Only …0001 can change how many people need to come\./.test(o.content)), "turned away, in the group");

  await send(ALICE, "@coral whoever's free");
  assert.deepEqual((await plan()).attendance, { kind: "whoever" });
  assert.match(messenger.outbox.at(-1)!.content, /^Got it: whoever can make dinner\./);
  assert.equal(repo.plans.size, 1);
});

test("attendance: a count above the group size is capped, and the confirmation says so", async () => {
  const { messenger, send, plan } = setup(); // three people: Alice, Bob, Cara
  await send(ALICE, "@coral dinner next weekend, need at least 5");
  assert.deepEqual((await plan()).attendance, { kind: "min", count: 3 });
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^There are only 3 people here, so I'll need all 3\./.test(o.content)));
});

// ─── nudges ───

test("nudges: 'stop' in a DM mutes reminders for that plan; the person still counts and hears the outcome", async () => {
  const { repo, messenger, send, dm, plan, advance, coordinator } = setup();
  await send(ALICE, "@coral dinner next weekend");
  const cara = await repo.upsertUserByAddress(CARA);
  await dm(CARA, "stop");
  assert.ok(messenger.outbox.some((o) => o.to === CARA && /^Got it, no more reminders for this plan\. I'll let …0001 know\./.test(o.content)));
  assert.ok(messenger.outbox.some((o) => o.to === ALICE && /^…0003 turned off reminders for this plan\.$/.test(o.content)), "the organizer is told");
  const p = await plan();
  assert.equal(repo.members.find((m) => m.planId === p.id && m.userId === cara.id)!.muted, true);

  advance(12.1 * 3_600_000); // when a reminder would have gone out
  await coordinator.tick();
  assert.equal(reminderDms(messenger).filter((r) => r.to === CARA).length, 0, "no reminders to Cara");
  assert.equal((await plan()).status, "proposed", "she still counts toward the outcome");
});

test("nudges: @coral nudge DMs the people still to answer, tells the group who, and the organizer who's still out", async () => {
  const { messenger, send, dm } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  await send(ALICE, "@coral nudge");

  const nudged = messenger.outbox.filter((o) => o.kind === "direct" && /hoping you can make dinner/.test(o.content));
  assert.deepEqual(nudged.map((o) => o.to), [CARA], "only Cara is still to answer");
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^Reminded the person who hasn't answered yet\./.test(o.content)));
  assert.ok(!messenger.outbox.some((o) => o.kind === "group" && /…0003/.test(o.content)), "the group isn't told who");
  assert.ok(
    messenger.outbox.some((o) => o.to === ALICE && /^Still waiting on …0003 for dinner\. Voting closes /.test(o.content)),
    "the organizer gets who's still out",
  );
});

test("nudges: only the organizer can nudge, and a second nudge waits two hours", async () => {
  const ctx = setup();
  const { messenger, send, dm, advance, coordinator } = ctx;
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await send(BOB, "@coral nudge");
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^Only …0001 can nudge people for dinner\./.test(o.content)));

  await send(ALICE, "@coral nudge");
  await send(ALICE, "@coral nudge");
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^I nudged people recently\. I can nudge again /.test(o.content)));
  advance(2 * 3_600_000 + 1000);
  await coordinator.tick();
  await send(ALICE, "@coral nudge");
  assert.equal(messenger.outbox.filter((o) => o.kind === "group" && /^I nudged people recently/.test(o.content)).length, 1, "after two hours, it goes again");
});

test("nudges: someone who asked to stop isn't nudged; with only them left, the group is told", async () => {
  const { messenger, send, dm } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  await dm(CARA, "stop");
  await send(ALICE, "@coral nudge");
  assert.equal(messenger.outbox.filter((o) => o.kind === "direct" && /hoping you can make dinner/.test(o.content)).length, 0);
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^Everyone still out has asked not to be reminded/.test(o.content)));
});

test("nudges: with everyone's answer in the time locks, so a nudge has nothing to act on", async () => {
  const { messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  await dm(CARA, "yes");
  assert.equal((await plan()).status, "locked");
  await send(ALICE, "@coral nudge");
  assert.match(messenger.outbox.at(-1)!.content, /^There's nothing scheduled right now\./);
  assert.equal(messenger.outbox.filter((o) => o.kind === "direct" && /hoping you can make/.test(o.content)).length, 0);
});

// ─── stop detection: only a whole stop message mutes ───

test("stop: only a message that is just a stop request mutes (\"stop\", \"stop reminders\", \"no more reminders\")", async () => {
  for (const text of ["stop", "stop reminders", "no more reminders"]) {
    const { repo, send, dm, plan } = setup();
    await repo.upsertUserByAddress(CARA, { name: "Cara" });
    await send(ALICE, "@coral dinner next weekend");
    await dm(CARA, text);
    const cara = await repo.upsertUserByAddress(CARA);
    const p = await plan();
    assert.equal(repo.members.find((m) => m.planId === p.id && m.userId === cara.id)!.muted, true, `"${text}" mutes`);
  }
});

test("stop: \"I can't stop by Saturday\" doesn't mute anyone", async () => {
  const { repo, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(CARA, "I can't stop by Saturday");
  const cara = await repo.upsertUserByAddress(CARA);
  const p = await plan();
  assert.equal(repo.members.find((m) => m.planId === p.id && m.userId === cara.id)!.muted, false);
});

test("stop: \"stop, Friday works\" doesn't mute, and counts as a yes for a Friday time", async () => {
  const { repo, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner friday");
  const [friday] = repo.slots;
  await dm(BOB, "stop, Friday works");
  const bob = await repo.upsertUserByAddress(BOB);
  const p = await plan();
  assert.equal(repo.members.find((m) => m.planId === p.id && m.userId === bob.id)!.muted, false, "not muted");
  assert.ok(repo.responses.some((r) => r.userId === bob.id && r.slotId === friday.id && r.vote === "yes"), "counted as a yes");
});

test("stop: the organizer muting themselves gets no DM about it", async () => {
  const { messenger, send, dm, repo } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "stop");
  const ackToAlice = messenger.outbox.filter((o) => o.to === ALICE && o.kind === "direct");
  assert.ok(ackToAlice.some((o) => o.content === "Got it, no more reminders for this plan."));
  assert.ok(!ackToAlice.some((o) => /turned off reminders/.test(o.content)), "no notice to herself");
  const alice = await repo.upsertUserByAddress(ALICE);
  assert.equal(repo.members.find((m) => m.userId === alice.id)!.muted, true);
});

// ─── whoever: the early lock waits for everyone in; the deadline decides ───

test("whoever: the organizer's yes doesn't lock the time early; the plan stays open until the deadline", async () => {
  const { repo, send, dm, plan, advance, coordinator } = setup();
  await send(ALICE, "@coral dinner next weekend, whoever's free");
  await dm(ALICE, "yes");
  assert.equal((await plan()).status, "proposed", "Bob and Cara are still in");

  const p = await plan();
  advance(Date.parse(p.deadline!) - Date.parse(p.roundStartedAt!) + 1000);
  await coordinator.tick();
  const done = await plan();
  assert.equal(done.status, "locked", "the deadline locks the most-voted time");
  assert.equal(repo.slots.find((s) => s.id === done.lockedSlotId)!.round, 1);
});

test("whoever: once everyone still in has said yes, it locks early", async () => {
  const { send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend, whoever's free");
  await dm(ALICE, "yes");
  await dm(BOB, "yes");
  await dm(CARA, "yes");
  assert.equal((await plan()).status, "locked");
});

// ─── explicit requirements survive a mode change ───

test("attendance: a mode change keeps people who were named required, and changes the default for everyone else", async () => {
  const { repo, send, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await repo.upsertUserByAddress(CARA, { name: "Cara" });
  await send(ALICE, "@coral dinner next weekend, Bob is required");
  const p = await plan();
  const roleOf = async (address: string) => {
    const u = await repo.upsertUserByAddress(address);
    return repo.members.find((m) => m.planId === p.id && m.userId === u.id)!.role;
  };
  assert.equal(await roleOf(BOB), "essential");
  assert.equal(await roleOf(CARA), "essential", "Cara is required by default under everyone");

  await send(ALICE, "@coral whoever's free");
  assert.equal(await roleOf(BOB), "essential", "Bob was named, so he stays required");
  assert.equal(await roleOf(CARA), "optional", "Cara gets the whoever default: a headcount");

  await send(ALICE, "@coral everyone has to make it");
  assert.equal(await roleOf(BOB), "essential");
  assert.equal(await roleOf(CARA), "essential", "back to everyone: Cara is required again");
});

// ─── default lengths, and the organizer's override ───

test("durations: an activity's default length is used, and nobody is asked how long", async () => {
  const cases: [string, number][] = [["@coral dinner next weekend", 120], ["@coral lunch tomorrow", 90], ["@coral breakfast tomorrow", 90], ["@coral coffee tomorrow", 60], ["@coral drinks tomorrow", 120], ["@coral movie tomorrow", 150], ["@coral game night tomorrow", 180], ["@coral let's get together tomorrow", 120]];
  for (const [text, minutes] of cases) {
    const { repo, messenger, send, plan } = setup();
    await send(ALICE, text);
    assert.equal((await plan()).request.durationMinutes, minutes, text);
    assert.ok(!messenger.outbox.some((o) => /how long should/.test(o.content)), `no length question for ${text}`);
  }
});

test("durations: the organizer can change the length mid-plan, and the group hears it", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(ALICE, "@coral make it 3 hours");
  assert.equal((await plan()).request.durationMinutes, 180);
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && /^Got it, I'll plan 3 hours for dinner\./.test(o.content)));
  assert.equal((await plan()).round, 2, "the time already out is replaced by one at the new length");
  assert.equal(repo.slots.find((s) => s.round === 2)!.end, new Date(Date.parse(repo.slots.find((s) => s.round === 2)!.start) + 3 * 3_600_000).toISOString());
});

test("durations: a member other than the organizer can change the length, and the group hears who", async () => {
  const { repo, messenger, send, plan } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral make it 3 hours");
  assert.equal((await plan()).durationChangedAt === null, false);
  assert.equal((await plan()).request.durationMinutes, 180);
  assert.ok(
    messenger.outbox.some((o) => o.kind === "group" && o.content.startsWith('Bob changed dinner to 3 hours. …0001, reply "@coral make it 2 hours" to change it back.')),
    "announced in the group, with the way back",
  );
});

test("durations: the organizer's change is confirmed, and a replaced time says to vote again", async () => {
  const { repo, messenger, send, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(ALICE, "@coral make it 3 hours");
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && o.content === "Got it, I'll plan 3 hours for dinner. Here's a new time, so please vote again."));
  const p = await plan();
  assert.equal(p.round, 2);
  const newTime = messenger.outbox.filter((o) => o.kind === "direct" && o.to === CARA && /Here's a new time, so please vote again./.test(o.content));
  assert.equal(newTime.length, 1, "everyone gets the new time with the note");
});

test("durations: votes on the replaced time no longer count", async () => {
  const { repo, send, dm, plan, messenger } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "yes"); // on round 1's time
  await send(ALICE, "@coral make it 3 hours");
  const p = await plan();
  const round2 = new Set(repo.slots.filter((s) => s.round === 2).map((s) => s.id));
  assert.equal(repo.responses.filter((r) => round2.has(r.slotId)).length, 0, "nothing carries over");
  assert.equal(p.status, "proposed");
  // A reply to the old time gets the stale-time message, not a vote.
  const old = proposals(messenger).find((o) => o.to === CARA && o.content.includes("Sat, Nov"))!;
  await dm(CARA, "yes", { reply_to: { message_handle: old.messageHandle } });
  assert.equal(repo.responses.filter((r) => round2.has(r.slotId)).length, 0);
});

test("durations: a change by anyone but the organizer waits out a 10-minute cooldown; the organizer is exempt", async () => {
  const { repo, messenger, send, plan, advance, coordinator } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral make it 3 hours");
  await send(CARA, "@coral make it 1 hour");
  assert.equal((await plan()).request.durationMinutes, 180, "Cara's change waited");
  assert.ok(messenger.outbox.some((o) => o.kind === "group" && o.content === "The length was just changed, give it a few minutes."));

  await send(ALICE, "@coral make it 2 hours");
  assert.equal((await plan()).request.durationMinutes, 120, "the organizer isn't held up");

  advance(11 * 60_000);
  await coordinator.tick();
  await send(CARA, "@coral make it 90 minutes");
  assert.equal((await plan()).request.durationMinutes, 90, "after the cooldown, anyone can change it");
});

// ─── no follow-up question by default; constraints and suggestions still count ───

test("default: a required member's no starts the next round straight away, with no 'works better?' question", async () => {
  const { messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "no");
  assert.equal((await plan()).round, 2, "the next round went out at once");
  assert.equal((await plan()).status, "proposed");
  assert.equal(followUpAsks(messenger).length, 0, "nobody was asked whether a better time works");
});

test("no and a constraint in one message: the no ends the round, and the constraint is avoided in the next one", async () => {
  const { repo, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  assert.equal(weekdayOf(repo.slots[0].start), 6, "Saturday first");
  await dm(BOB, "no, I can't do Saturdays");
  assert.equal((await plan()).round, 2, "the no ended round 1");
  assert.equal(weekdayOf(repo.slots.find((s) => s.round === 2)!.start), 0, "round 2 is Sunday: Saturday is avoided");
  const bob = await repo.upsertUserByAddress(BOB);
  assert.deepEqual((await plan()).constraints.map((c) => c.userId), [bob.id], "the constraint is saved for the plan");
});

test("a suggested time volunteered while a round is open goes to the organizer; yes moves the next round to it", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "next Sunday evening works better");
  assert.equal((await plan()).status, "asking", "waiting on the organizer");
  assert.ok(
    messenger.outbox.some((o) => o.to === ALICE && /suggested Sun, Nov 8, 5 PM–10 PM instead, for dinner\. Should I try for that time\?/.test(o.content)),
    "the organizer decides",
  );
  await dm(ALICE, "yes");
  assert.equal((await plan()).round, 2);
  assert.equal(weekdayOf(repo.slots.find((s) => s.round === 2)!.start), 0, "round 2 is on the suggested Sunday");
});

test("a suggested time the organizer says no to: the round goes on as it was", async () => {
  const { repo, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  const first = repo.slots[0];
  await dm(BOB, "next Sunday evening works better");
  await dm(ALICE, "no");
  const p = await plan();
  assert.equal(p.status, "proposed");
  assert.equal(p.round, 1, "still round 1");
  assert.equal(p.deadline !== null, true, "its deadline is back");
  assert.equal(repo.slots.filter((s) => s.round === 1).length, 1);
  assert.equal(repo.slots[0].id, first.id);
});

test("a group \"I can't do Saturdays\" during a plan is about that plan, not a standing preference", async () => {
  const { repo, send, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral I can't do Saturdays");
  const bob = await repo.upsertUserByAddress(BOB);
  assert.equal(repo.preferences.size, 0, "not saved as a standing preference");
  assert.deepEqual((await plan()).constraints.map((c) => c.userId), [bob.id], "saved for this plan");
});

// ─── messages in natural phrasing reach the right handler ───

test("a casual DM stop mutes reminders, and a casual DM turn-back-on unmutes them", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  const cara = await repo.upsertUserByAddress(CARA);
  await dm(CARA, "can you stop bugging me");
  const planId = (await plan()).id;
  assert.equal(repo.members.find((m) => m.userId === cara.id && m.planId === planId)!.muted, true);
  assert.ok(messenger.outbox.some((o) => o.to === CARA && /^Got it, no more reminders for this plan\./.test(o.content)));
  await dm(CARA, "turn reminders back on");
    assert.equal(repo.members.find((m) => m.userId === cara.id && m.planId === planId)!.muted, false);
  assert.ok(messenger.outbox.some((o) => o.to === CARA && o.content === "Okay, reminders are back on for this plan."));
});

test("a thanks-only DM is not a vote, and gets a 👍 at most", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(CARA, "k thx");
  const cara = await repo.upsertUserByAddress(CARA);
  assert.equal(repo.responses.filter((r) => r.userId === cara.id).length, 0);
  assert.equal(messenger.outbox.at(-1)!.content, "👍");
  assert.equal((await plan()).status, "proposed");
});

test("a group mention asking Coral to stop mutes the sender in the open plan", async () => {
  const { repo, send, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await send(CARA, "@coral can you stop bugging me");
  const cara = await repo.upsertUserByAddress(CARA);
  const planId = (await plan()).id;
  assert.equal(repo.members.find((m) => m.userId === cara.id && m.planId === planId)!.muted, true);
});

test("a message the classifier reads as a vote is recorded as one", async () => {
  // Stands in for the model: it reads a phrasing the rules don't know as a yes.
  const brain = new TemplateBrain();
  brain.classify = async (text, ctx) => (text === "heh say less" ? { kind: "vote", vote: "yes" } : classifyWithRules(text, ctx));
  const { repo, send, dm, plan } = setup({ brain });
  await send(ALICE, "@coral dinner next weekend");
  await dm(BOB, "heh say less");
  const bob = await repo.upsertUserByAddress(BOB);
  assert.ok(repo.responses.some((r) => r.userId === bob.id && r.vote === "yes"), "recorded as a yes");
  assert.equal((await plan()).status, "proposed");
});

// ─── organizer commands, cooldown, coffee, quiet-hour deadlines ───

test("organizer commands sent privately get 'Send that in the group chat.' and change nothing", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  const groupBefore = groupMessageCount(messenger);
  await dm(ALICE, "@coral nudge");
  assert.equal(messenger.outbox.at(-1)!.content, "Send that in the group chat.");
  assert.equal(messenger.outbox.filter((o) => /hoping you can make/.test(o.content)).length, 0, "no nudge went out");

  await dm(ALICE, "@coral need at least 3");
  assert.equal(messenger.outbox.at(-1)!.content, "Send that in the group chat.");
  assert.deepEqual((await plan()).attendance, { kind: "everyone" }, "not applied");
  await dm(ALICE, "make it 3 hours");
  assert.equal(messenger.outbox.at(-1)!.content, "Send that in the group chat.");
  assert.equal((await plan()).request.durationMinutes, 120);
  assert.equal(groupMessageCount(messenger), groupBefore, "the group heard nothing from the private chat");
});

test("the same command in the group applies once, after a private attempt", async () => {
  const { repo, messenger, send, dm, plan } = setup();
  await send(ALICE, "@coral dinner next weekend");
  await dm(ALICE, "@coral need at least 3");
  await send(ALICE, "@coral need at least 3");
  assert.deepEqual((await plan()).attendance, { kind: "min", count: 3 });
  const confirmations = messenger.outbox.filter((o) => o.kind === "group" && /lock dinner as soon as 3 people can make it/.test(o.content));
  assert.equal(confirmations.length, 1, "confirmed once in the group");
});

test("a duration change by a member waits out a 5-minute cooldown", async () => {
  const { repo, send, plan, advance, coordinator } = setup();
  await repo.upsertUserByAddress(BOB, { name: "Bob" });
  await send(ALICE, "@coral dinner next weekend");
  await send(BOB, "@coral make it 3 hours");
  advance(4 * 60_000);
  await coordinator.tick();
  await send(CARA, "@coral make it 1 hour");
  assert.equal((await plan()).request.durationMinutes, 180, "still inside the cooldown");
  advance(2 * 60_000);
  await send(CARA, "@coral make it 1 hour");
  assert.equal((await plan()).request.durationMinutes, 60, "six minutes on, the change goes through");
});

test("coffee starts at 9 AM by default", async () => {
  const { send, plan } = setup();
  await send(ALICE, "@coral coffee tomorrow");
  assert.equal((await plan()).request.preferredStartHour, 9);
});

test("a vote deadline that falls in quiet hours moves to 8 AM", async () => {
  const { send, plan, advance } = setup();
  advance(19 * 3_600_000); // Thu Oct 29, 5:00 AM Pacific
  await send(ALICE, "@coral dinner next weekend");
  // 24 hours after the proposal is 5:00 AM Fri Oct 30: quiet. Moved to 8:00 AM Pacific, 15:00 UTC.
  assert.equal((await plan()).deadline, "2026-10-30T15:00:00.000Z");
});
