import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { MemoryRepo } from "../src/db/memory.ts";
import { TemplateBrain } from "../src/llm/index.ts";
import { MockChat, MockMessenger } from "../src/mock/chat.ts";
import { ConsoleMessenger } from "../src/messaging/providers/console/index.ts";
import { busyBlocks, MOCK_BOT, MOCK_GROUP_ID, MOCK_USERS } from "../src/mock/fixtures.ts";
import { createMockDemo } from "../src/mock/index.ts";
import { Coordinator } from "../src/plans/coordinator.ts";
import { createServer } from "../src/server.ts";

const TZ = "America/Los_Angeles";
const [MAYA, JORDAN, PRIYA, SAM, THEO, ALEX] = MOCK_USERS.map((u) => u.phone);

test("mock messenger delivers group messages and private threads to the mock chat", async () => {
  const chat = new MockChat(MOCK_BOT, () => new Date("2026-10-28T17:00:00Z"));
  let changes = 0;
  chat.onChange(() => changes++);
  const messenger = new MockMessenger(chat);

  const group = await messenger.sendGroup(MOCK_GROUP_ID, "On it!");
  const dm = await messenger.sendDirect(MAYA, "Can you make it?");
  assert.equal(group.groupId, MOCK_GROUP_ID);
  assert.equal(dm.groupId, null);
  assert.notEqual(group.messageHandle, dm.messageHandle);
  assert.deepEqual(
    chat.messages.map((m) => [m.from, m.text, m.sentAt]),
    [[MOCK_BOT, "On it!", "2026-10-28T17:00:00.000Z"]],
  );
  const reply = chat.directFrom(MAYA, "yes", dm.messageHandle);
  assert.deepEqual(
    chat.directs.map((d) => [d.with, d.from, d.to, d.text, d.replyTo]),
    [
      [MAYA, MOCK_BOT, MAYA, "Can you make it?", null],
      [MAYA, MAYA, MOCK_BOT, "yes", dm.messageHandle],
    ],
  );
  assert.notEqual(reply.handle, dm.messageHandle);

  assert.equal(chat.react(group.messageHandle!, JORDAN, "👍"), "group");
  assert.equal(chat.react(dm.messageHandle!, MAYA, "👎"), "direct");
  assert.equal(chat.react(dm.messageHandle!, JORDAN, "👍"), null, "someone else's private thread");
  assert.equal(chat.react("missing", JORDAN, "👍"), null);
  assert.deepEqual(chat.messages[0].reactions, { [JORDAN]: "👍" });
  assert.deepEqual(chat.directs[0].reactions, { [MAYA]: "👎" });
  assert.equal(changes, 5);
});

test("seeded free/busy expands weekly patterns in local time", () => {
  const maya = MOCK_USERS[0].busy;
  // Sat Oct 31 – Mon Nov 2 2026 (PDT → PST on Sunday).
  const blocks = busyBlocks(maya, new Date("2026-10-31T07:00:00Z"), new Date("2026-11-03T08:00:00Z"), TZ);
  assert.deepEqual(
    blocks.map((b) => [b.start.toISOString(), b.end.toISOString()]),
    [
      ["2026-10-31T17:00:00.000Z", "2026-10-31T20:00:00.000Z"], // Sat 10–1 PDT
      ["2026-11-02T01:00:00.000Z", "2026-11-02T03:00:00.000Z"], // Sun 5–7 PST
      ["2026-11-02T17:00:00.000Z", "2026-11-03T01:30:00.000Z"], // Mon 9–5:30 PST
    ],
  );
  // Only blocks overlapping the window come back.
  assert.deepEqual(busyBlocks(maya, new Date("2026-10-31T21:00:00Z"), new Date("2026-10-31T23:00:00Z"), TZ), []);
});

async function startMock() {
  const demo = await createMockDemo(MOCK_USERS, TZ);
  const { clock, chat, repo } = demo.server;
  clock.advance(Date.parse("2026-10-28T17:00:00Z") - Date.now()); // Wed 10:00 PDT
  const coordinator = new Coordinator({
    repo,
    messenger: demo.messenger,
    brain: new TemplateBrain(),
    timezone: TZ,
    ...demo.coordinatorDeps,
  });
  const server = createServer({ repo, coordinator, mock: demo.server }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { demo, clock, chat, repo, base, post, close };
}

/** Each member's private copy of the proposed time. */
const proposalsTo = (chat: MockChat, phone: string) =>
  chat.directs.filter((d) => d.to === phone && /Please answer by/.test(d.text));
/** The proposed times, in order, once each. */
const proposedTimes = (chat: MockChat) => [
  ...new Set(chat.directs.filter((d) => /Please answer by/.test(d.text)).map((d) => d.text.split("\n\n")[1])),
];

/** The webhook acknowledges first and processes in the background, so poll. */
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Starts a plan in the group, then answers the bot's "how long should it take?" with "sounds good". */
async function startPlan(mock: Awaited<ReturnType<typeof startMock>>, from: string, text: string) {
  await mock.post("/mock/api/send", { from, text });
  await until(() => mock.chat.messages.some((m) => m.from === MOCK_BOT && /how long should/.test(m.text)), "the length question");
  await mock.post("/mock/api/send", { from, text: "sounds good" });
}

test("mock chat runs a full plan through the real webhook path", async (t) => {
  const { chat, repo, clock, base, post, close } = await startMock();
  t.after(close);

  const page = await fetch(`${base}/mock`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Mock Group Chat<\/title>/);

  assert.equal((await post("/mock/api/send", { from: MAYA, text: "@coral dinner next weekend" })).status, 200);
  // The request didn't say how long, so Maya is asked to confirm a guess before any time goes out.
  await until(() => chat.messages.some((m) => /^Maya, how long should dinner take\? I'm guessing about 2 hours\./.test(m.text)), "the length question");
  const state = async () => (await (await fetch(`${base}/mock/api/state`)).json()) as any;
  assert.deepEqual([(await state()).plan.status, (await state()).plan.durationConfirmed], ["collecting", false]);
  assert.equal(chat.directs.length, 0);
  await post("/mock/api/send", { from: MAYA, text: "sounds good" });
  await until(() => chat.messages.some((m) => m.text === "Great, 2 hours for dinner it is."), "the confirmation");
  await until(() => MOCK_USERS.every((u) => proposalsTo(chat, u.phone).length === 1), "the first time, sent to everyone");
  // Priya is busy Saturday until 6, so the seeded calendars pick this first.
  assert.deepEqual(proposedTimes(chat), ["Sat, Nov 7, 6:00–8:00 PM"]);
  assert.ok(chat.messages.every((m) => !/Please answer by/.test(m.text)), "the time isn't posted to the group");

  // Tapback 👍 from three people in their own threads, and a swipe-reply "yes" from Sam. Theo stays silent.
  for (const from of [MAYA, JORDAN, PRIYA]) {
    const [mine] = proposalsTo(chat, from);
    assert.equal((await post("/mock/api/react", { from, target: mine.handle, emoji: "👍" })).status, 200);
    assert.deepEqual(mine.reactions, { [from]: "👍" });
  }
  const [sams] = proposalsTo(chat, SAM);
  assert.equal((await post("/mock/api/send", { from: SAM, text: "yes", replyTo: sams.handle, dm: true })).status, 200);
  await until(async () => (await repo.listResponses([...repo.plans.keys()][0])).length === 4, "4 votes");
  const samsReply = chat.directs.find((d) => d.from === SAM)!;
  assert.deepEqual([samsReply.with, samsReply.replyTo], [SAM, sams.handle]);
  await until(() => chat.directs.some((d) => d.to === SAM && /^Got it, you're a yes/.test(d.text)), "Sam's confirmation");

  // 12h in: halfway to the deadline, so only Theo gets a reminder.
  const sentBefore = chat.directs.length;
  const ff = await post("/mock/api/fast-forward", { hours: 12 });
  assert.equal(ff.body.plan.status, "proposed");
  const later = chat.directs.slice(sentBefore);
  assert.deepEqual(later.map((d) => d.to).sort(), [THEO, ALEX].sort());
  assert.match(later[0].text, /Voting closes/);
  assert.ok(Math.abs(Date.parse(ff.body.now) - Date.parse("2026-10-29T05:00:00Z")) < 5000);

  // Deadline: decide without Theo and tell him directly.
  const done = await post("/mock/api/fast-forward", { to: "deadline" });
  assert.equal(done.body.plan.status, "locked");
  assert.equal(done.body.plan.lockedLabel, "Sat, Nov 7, 6:00–8:00 PM");
  assert.match(chat.messages.at(-1)!.text, /Locked in: dinner, Sat, Nov 7, 6:00–8:00 PM\. Didn't hear from Theo and Alex\./);
  assert.deepEqual(chat.directs.slice(-2).map((d) => d.to).sort(), [THEO, ALEX].sort());
  assert.equal((await post("/mock/api/fast-forward", { to: "deadline" })).status, 409, "nothing left to wait for");

  const reset = await post("/mock/api/reset");
  assert.equal(reset.body.plan, null);
  assert.deepEqual([reset.body.messages, reset.body.directs], [[], []]);
  assert.equal([...repo.plans.values()].filter((p) => p.groupId === MOCK_GROUP_ID).length, 0);
  assert.deepEqual([repo.members, repo.slots, repo.responses, [...repo.proposalMessages]], [[], [], [], []]);
  assert.ok(Math.abs(clock.now().getTime() - Date.now()) < 1000, "clock is back to real time");
  assert.equal(repo.users.size, MOCK_USERS.length, "fake users are kept");

  // A fresh plan works after reset (handles stay unique for the deduper).
  clock.advance(Date.parse("2026-10-28T17:00:00Z") - Date.now());
  await post("/mock/api/send", { from: JORDAN, text: "@coral dinner for 2 hours next weekend" });
  await until(() => proposedTimes(chat).length === 1, "a new proposal, with no length question since the request said");
});

test("mock endpoints reject unknown senders and tapbacks", async (t) => {
  const { post, close } = await startMock();
  t.after(close);
  assert.equal((await post("/mock/api/send", { from: "+15559999999", text: "hi" })).status, 400);
  assert.equal((await post("/mock/api/send", { from: MAYA, text: "  " })).status, 400);
  assert.equal((await post("/mock/api/react", { from: MAYA, target: "nope", emoji: "👍" })).status, 400);
  assert.equal((await post("/mock/api/fast-forward", { hours: -1 })).status, 400);
});

test("/mock isn't served unless the mock provider is on", async (t) => {
  const repo = new MemoryRepo();
  const coordinator = new Coordinator({ repo, messenger: new ConsoleMessenger(), brain: new TemplateBrain() });
  const server = createServer({ repo, coordinator }).listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${base}/mock`)).status, 404);
  assert.equal((await fetch(`${base}/mock/api/reset`, { method: "POST" })).status, 404);
});

test("mock data: a no moves on to the next dinner time", async (t) => {
  const mock = await startMock();
  const { chat, post, close } = mock;
  t.after(close);

  await startPlan(mock, MAYA, "@coral dinner next weekend");
  await until(() => proposalsTo(chat, SAM).length === 1, "round 1");
  await post("/mock/api/react", { from: SAM, target: proposalsTo(chat, SAM)[0].handle, emoji: "👎" });
  // An essential no asks Sam for a better time first; the group hears nothing yet.
  await until(() => chat.directs.some((d) => d.to === SAM && /works better for you/.test(d.text)), "follow-up to Sam");
  assert.equal(proposalsTo(chat, THEO).length, 1, "no round 2 while the follow-up waits");
  // Fast-forward past the 30-minute wait: the next-best time goes out to everyone.
  await post("/mock/api/fast-forward", { hours: 1 });
  await until(() => MOCK_USERS.every((u) => proposalsTo(chat, u.phone).length === 2), "round 2, sent to everyone");
  assert.deepEqual(proposedTimes(chat), ["Sat, Nov 7, 6:00–8:00 PM", "Sat, Nov 7, 8:00–10:00 PM"]);
  assert.match(proposalsTo(chat, THEO)[1].text, /^That time didn't work for everyone, so how about this for dinner instead\?/);

  for (const from of [MAYA, JORDAN, PRIYA, SAM, THEO, ALEX]) {
    await post("/mock/api/react", { from, target: proposalsTo(chat, from)[1].handle, emoji: "👍" });
  }
  await until(() => /Locked in: dinner, Sat, Nov 7, 8:00–10:00 PM/.test(chat.messages.at(-1)!.text), "lock in round 2");
});

test("mock data: after every dinner time is turned down, the organizer picks", async (t) => {
  const mock = await startMock();
  const { chat, repo, post, close } = mock;
  t.after(close);

  await startPlan(mock, MAYA, "@coral dinner next weekend");
  for (let round = 1; round <= 3; round++) {
    await until(() => proposalsTo(chat, SAM).length === round, `round ${round}`);
    await post("/mock/api/send", { from: SAM, text: "no", dm: true });
    // Each essential no waits 30 minutes for a better time before the next round.
    await post("/mock/api/fast-forward", { hours: 1 });
  }
  await until(() => [...repo.plans.values()][0].status === "organizer_pick", "organizer pick");
  assert.deepEqual(
    proposedTimes(chat),
    ["Sat, Nov 7, 6:00–8:00 PM", "Sat, Nov 7, 8:00–10:00 PM", "Sun, Nov 8, 7:00–9:00 PM"],
    "one dinner time at a time, never off-hours",
  );
  await until(() => chat.directs.some((d) => d.to === MAYA && /closest options\. Reply with a number/.test(d.text)), "Maya's pick list");
  assert.match(chat.messages.at(-1)!.text, /I sent Maya the closest options/);

  await post("/mock/api/send", { from: MAYA, text: "2", dm: true });
  await until(() => [...repo.plans.values()][0].status === "locked", "locked by Maya's pick");
});

test("mock fast-forward moves what \"tomorrow\" means", async (t) => {
  const mock = await startMock(); // Wed Oct 28
  const { chat, post, close } = mock;
  t.after(close);
  await post("/mock/api/fast-forward", { hours: 24 }); // Thu Oct 29
  await startPlan(mock, MAYA, "@coral drinks at 11pm tomorrow");
  await until(() => proposedTimes(chat).length === 1, "a proposal");
  assert.deepEqual(proposedTimes(chat), ["Fri, Oct 30, 11:00 PM–1:00 AM"]);
});

test("mock: the organizer can mark a member optional by name", async (t) => {
  const mock = await startMock();
  const { chat, repo, close } = mock;
  t.after(close);
  await startPlan(mock, MAYA, "@coral dinner next weekend, Sam is optional");
  await until(() => proposedTimes(chat).length === 1, "a proposal");
  const sam = [...repo.users.values()].find((u) => u.address === SAM)!;
  assert.equal(repo.members.find((m) => m.userId === sam.id)!.role, "optional");
  assert.match(chat.messages.find((m) => m.from === MOCK_BOT)!.text, /Sam is optional\./);
});

test("mock: members carry a preferences link and summary, and chat preferences show up", async (t) => {
  const { chat, base, post, close } = await startMock();
  t.after(close);
  const state = async () => (await (await fetch(`${base}/mock/api/state`)).json()) as any;
  const theo = (await state()).users.find((u: any) => u.phone === THEO);
  assert.equal(theo.preferences, null);
  assert.equal((await fetch(`${base}${theo.prefsUrl}`)).status, 200);

  await post("/mock/api/send", { from: THEO, text: "@coral I don't do mornings" });
  await until(() => chat.messages.at(-1)?.text === "Saved for Theo: never mornings.", "confirmation");
  assert.equal((await state()).users.find((u: any) => u.phone === THEO).preferences, "never mornings");
});

test("mock: reset chat keeps preferences and names; reset everything clears them", async (t) => {
  const { chat, repo, post, close } = await startMock();
  t.after(close);
  await post("/mock/api/send", { from: THEO, text: "@coral I don't do mornings" });
  await post("/mock/api/send", { from: SAM, text: "@coral call me Sammy" });
  await until(() => repo.preferences.size === 1 && chat.messages.at(-1)?.text === "Nice to meet you, Sammy!", "saved");

  await post("/mock/api/reset");
  assert.equal(chat.messages.length, 0);
  assert.equal(repo.preferences.size, 1, "plain reset keeps preferences");

  const { body } = await post("/mock/api/reset", { everything: true });
  assert.equal(repo.preferences.size, 0);
  assert.equal([...repo.users.values()].find((u) => u.address === SAM)!.name, "Sam", "seeded name restored");
  assert.ok(body.users.every((u: any) => u.preferences === null));
});
