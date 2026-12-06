import { test } from "node:test";
import assert from "node:assert/strict";
import { toInbound, type SpaceInfo } from "../src/messaging/providers/photon/index.ts";
import { MemoryRepo } from "../src/db/memory.ts";
import { TemplateBrain } from "../src/llm/index.ts";
import { ConsoleMessenger } from "../src/messaging/providers/console/index.ts";
import { parseVotes } from "../src/messaging/votes.ts";
import { Coordinator } from "../src/plans/coordinator.ts";

const group: SpaceInfo = { id: "any;+;chat123", isGroup: true, phone: "+15550009999" };
const dm: SpaceInfo = { id: "any;-;+15550000001", isGroup: false, phone: "+15550009999" };

test("text in a group maps to an inbound group message", () => {
  const msg = toInbound(
    group,
    { id: "m1", direction: "inbound", sender: { id: "+15550000001" }, content: { type: "text", text: " @coral dinner " } },
    ["+15550000001", "+15550000002"],
  );
  assert.deepEqual(msg, {
    messageHandle: "m1",
    from: "imessage:+15550000001",
    botAddress: "imessage:+15550009999",
    groupId: "imessage:any;+;chat123",
    participants: ["imessage:+15550000001", "imessage:+15550000002"],
    text: "@coral dinner",
    replyToHandle: null,
    reaction: null,
    isOutbound: false,
  });
});

test("a native tapback becomes a vote on the reacted-to bubble", () => {
  const msg = toInbound(group, {
    id: "m2",
    direction: "inbound",
    sender: { id: "+15550000002" },
    content: { type: "reaction", emoji: "👎", target: { id: "bot-option-1" } },
  });
  assert.deepEqual(parseVotes(msg), [
    { vote: "no", optionNumber: null, targetHandle: "bot-option-1", quotedText: null },
  ]);
});

test("question tapback is maybe; laugh is ignored", () => {
  const react = (emoji: string) =>
    parseVotes(
      toInbound(group, {
        id: emoji,
        direction: "inbound",
        sender: { id: "+1" },
        content: { type: "reaction", emoji, target: { id: "t" } },
      }),
    );
  assert.equal(react("❓")[0].vote, "maybe");
  assert.deepEqual(react("😂"), []);
});

test("a threaded reply unwraps to its text and remembers the target", () => {
  const msg = toInbound(group, {
    id: "m3",
    direction: "inbound",
    sender: { id: "+15550000003" },
    content: { type: "reply", target: { id: "bot-option-2" }, content: { type: "text", text: "yes" } },
  });
  assert.equal(msg.text, "yes");
  assert.equal(msg.replyToHandle, "bot-option-2");
});

test("DMs have no group id; outbound echoes are flagged", () => {
  const msg = toInbound(dm, { id: "m4", direction: "outbound", content: { type: "text", text: "hi" } });
  assert.equal(msg.groupId, null);
  assert.equal(msg.isOutbound, true);
  assert.equal(msg.from, "");
});

test("non-text content yields empty text (ignored downstream)", () => {
  const msg = toInbound(group, { id: "m5", direction: "inbound", sender: { id: "+1" }, content: { type: "attachment" } });
  assert.equal(msg.text, "");
  assert.equal(msg.reaction, null);
});

// Mirrors step 5 of docs/testing-photon.md so the guide stays accurate.
test("testing guide voting walkthrough: a no moves on, and the second lunch time locks", async () => {
  const repo = new MemoryRepo();
  const messenger = new ConsoleMessenger();
  let clock = new Date("2026-10-25T17:00:00Z");
  const coordinator = new Coordinator({
    repo,
    messenger,
    brain: new TemplateBrain(),
    now: () => clock,
    timezone: "America/Los_Angeles",
    calendarsEnabled: false, askDuration: false,
  });
  const ME = "+15550000001";
  const FRIEND = "+15550000002";
  let n = 0;
  const say = (from: string, text: string) =>
    coordinator.handleInbound(
      toInbound(group, { id: `w${++n}`, direction: "inbound", sender: { id: from }, content: { type: "text", text } }, [ME, FRIEND]),
    );
  // Votes happen in each person's own 1:1 chat with the bot.
  const dmWith = (phone: string): SpaceInfo => ({ id: `any;-;${phone}`, isGroup: false, phone: "+15550009999" });
  const sayPrivately = (from: string, text: string) =>
    coordinator.handleInbound(
      toInbound(dmWith(from), { id: `w${++n}`, direction: "inbound", sender: { id: from }, content: { type: "text", text } }),
    );
  const react = (from: string, emoji: string, target: string) =>
    coordinator.handleInbound(
      toInbound(dmWith(from), { id: `w${++n}`, direction: "inbound", sender: { id: from }, content: { type: "reaction", emoji, target: { id: target } } }),
    );
  const status = async () => (await repo.getPlan([...repo.plans.keys()][0]))!.status;

  await say(ME, "@coral lunch tomorrow");
  const proposals = () => messenger.outbox.filter((o) => o.kind === "direct" && /Please answer by/.test(o.content));
  assert.equal(proposals().length, 2, "one time at a time, sent to each of us privately");
  const mine = () => proposals().filter((o) => o.to === `imessage:${ME}`);

  await react(ME, "👎", mine()[0].messageHandle);
  // The essential no asks for a better time first; once that 30-minute wait runs out, the next lunch goes out.
  assert.equal(await status(), "asking");
  clock = new Date(clock.getTime() + 31 * 60_000);
  await coordinator.tick();
  assert.equal(mine().length, 2, "an essential no moves on to the other 90-minute lunch between 11 and 2");
  await sayPrivately(FRIEND, "maybe");
  assert.equal(await status(), "proposed");
  await sayPrivately(ME, "yes");
  assert.equal(await status(), "locked");
  const plan = await repo.getPlan([...repo.plans.keys()][0]);
  assert.equal(repo.slots.find((s) => s.id === plan!.lockedSlotId)!.round, 2);
});
