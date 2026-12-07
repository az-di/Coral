import { EVERYONE, type Attendance, type CandidateSlot, type PlanMember, type Response, type Vote } from "../types.ts";

// Pure decision rules for the plan state machine. No I/O, so every policy in
// the product spec is unit-testable in isolation.
//
// Each round proposes one time. A "no" from a required member moves on to the
// next-best time, until a time locks or none are left:
//
//   collecting ──▶ proposed (round 1) ──▶ round 2 ──▶ … ──▶ (no times left) organizer_pick
//                       │                    │                              │
//                       └──────────────▶ locked ◀───────────────────────────┘
//   (no viable slots at all ──▶ failed)

export const MAX_REMINDERS = 3;
/** Nudges go out this long before the response deadline: a day, 3 hours, 30 minutes. */
export const NUDGE_BEFORE_MS = [24 * 60 * 60_000, 3 * 60 * 60_000, 30 * 60_000];
/** Nobody is messaged between these local hours (22:00 to 08:00). */
export const QUIET_FROM_HOUR = 22;
export const QUIET_TO_HOUR = 8;
/** A manual "nudge" from the organizer, at most this often. */
export const NUDGE_GAP_MS = 2 * 60 * 60_000;
export const COLLECTING_GRACE_MS = 10 * 60_000;
export const MAYBE_WEIGHT = 0.5;

const HOUR = 3_600_000;

/** Default response deadline: 24h, or halfway to the earliest proposed slot, whichever is sooner. */
export function computeDeadline(now: Date, earliestSlotStart: Date, overrideHours?: number): Date {
  if (overrideHours) return new Date(now.getTime() + overrideHours * HOUR);
  const halfway = now.getTime() + (earliestSlotStart.getTime() - now.getTime()) / 2;
  return new Date(Math.min(now.getTime() + 24 * HOUR, halfway));
}

const localHourFormats = new Map<string, Intl.DateTimeFormat>();
/** Whole local hour (0–23) of an instant in a timezone. */
function localHourOf(t: number, timezone: string): number {
  let fmt = localHourFormats.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hourCycle: "h23" });
    localHourFormats.set(timezone, fmt);
  }
  return Number(fmt.formatToParts(new Date(t)).find((p) => p.type === "hour")?.value ?? 0) % 24;
}

/** True during quiet hours (22:00 to 08:00 local): no nudges then. */
export function isQuiet(t: number, timezone: string): boolean {
  const h = localHourOf(t, timezone);
  return h >= QUIET_FROM_HOUR || h < QUIET_TO_HOUR;
}

/**
 * When a nudge scheduled for `dueAt` can actually go out. In quiet hours it moves
 * to the last allowed minute before they start, if that's after the round began.
 * Otherwise it waits for the first allowed minute after them, if that's before the
 * deadline. Null when neither works.
 */
export function quietAdjusted(dueAt: number, roundStart: number, deadline: number, timezone: string): number | null {
  if (!isQuiet(dueAt, timezone)) return dueAt;
  const MINUTE = 60_000;
  let before = dueAt;
  for (let i = 0; i < 24 * 60 && isQuiet(before, timezone); i++) before -= MINUTE;
  if (before > roundStart) return before;
  let after = dueAt;
  for (let i = 0; i < 24 * 60 && isQuiet(after, timezone); i++) after += MINUTE;
  return after < deadline ? after : null;
}

/**
 * The nudges a round can fit: those at least an hour after it began, so a short
 * round gets fewer rather than an instant repeat of its own proposal.
 */
export function nudgeOffsets(roundStartedAt: Date, deadline: Date): number[] {
  return NUDGE_BEFORE_MS.filter((o) => deadline.getTime() - o > roundStartedAt.getTime() + 60 * 60_000);
}

/**
 * A vote deadline outside quiet hours (22:00 to 08:00 local). It moves to the end of quiet
 * hours (08:00) when that's still before the proposed time, otherwise to their start (22:00).
 * If neither works, the deadline stays as it was.
 */
export function deadlineOutsideQuiet(deadline: Date, proposedStart: Date, now: Date, timezone: string): Date {
  if (!isQuiet(deadline.getTime(), timezone)) return deadline;
  const MINUTE = 60_000;
  let after = deadline.getTime();
  for (let i = 0; i < 24 * 60 && isQuiet(after, timezone); i++) after += MINUTE;
  if (after < proposedStart.getTime()) return new Date(after);
  let before = deadline.getTime();
  for (let i = 0; i < 24 * 60 && isQuiet(before, timezone); i++) before -= MINUTE;
  const start = before + MINUTE;
  return start > now.getTime() ? new Date(start) : deadline;
}

/**
 * Index of the nudge due now (0, 1 or 2), or null. Muted people get none. A nudge
 * that would land in quiet hours goes out at the last allowed time before them.
 */
export function reminderDue(
  member: Pick<PlanMember, "remindersSent"> & Partial<Pick<PlanMember, "muted">>,
  roundStartedAt: Date,
  deadline: Date,
  now: Date,
  timezone = "UTC",
): number | null {
  if (member.muted) return null;
  const offsets = nudgeOffsets(roundStartedAt, deadline);
  const k = member.remindersSent;
  if (k >= Math.min(MAX_REMINDERS, offsets.length)) return null;
  const due = quietAdjusted(deadline.getTime() - offsets[k], roundStartedAt.getTime(), deadline.getTime(), timezone);
  return due !== null && now.getTime() >= due && now < deadline ? k : null;
}

export interface SlotTally {
  slot: CandidateSlot;
  yes: number;
  no: number;
  maybe: number;
  /** yes + 0.5 × maybe: the ranking score. */
  score: number;
  essentialNo: boolean;
}

export function tally(
  slots: CandidateSlot[],
  responses: Response[],
  members: PlanMember[],
): SlotTally[] {
  const roles = new Map(members.map((m) => [m.userId, m.role]));
  return slots.map((slot) => {
    const votes = responses.filter((r) => r.slotId === slot.id);
    const count = (v: Vote) => votes.filter((r) => r.vote === v).length;
    const yes = count("yes");
    const maybe = count("maybe");
    return {
      slot,
      yes,
      no: count("no"),
      maybe,
      score: yes + MAYBE_WEIGHT * maybe,
      essentialNo: votes.some((r) => r.vote === "no" && (roles.get(r.userId) ?? "essential") === "essential"),
    };
  });
}

/** Best first: yes + ½ maybe, earliest on ties. */
const byScore = (a: SlotTally, b: SlotTally) =>
  b.score - a.score || Date.parse(a.slot.start) - Date.parse(b.slot.start);

/** A slot no essential member said no to, with at least one yes/maybe. */
const hasSupport = (t: SlotTally) => !t.essentialNo && t.yes + t.maybe > 0;

export type RoundOutcome =
  | { type: "wait" }
  | { type: "lock"; slotId: string }
  | { type: "next_round" };

/**
 * Decides what happens after a vote or a deadline.
 *
 * Who counts (quorum): under "everyone", the active essential members (everyone
 * active if there are none). Under "whoever", every member who hasn't said they're
 * out. Under "min", the essential members, and the time needs `count` yes/maybe.
 *
 * Before the deadline, a slot every quorum member said yes or maybe to locks at
 * once (under "min", only with enough yes/maybe). A slot is blocked when an
 * essential member said no, or, under "min", when the "no"s leave fewer than
 * `count` people who could still make it. If every slot is blocked, the round
 * moves on at once; otherwise we wait for the deadline.
 *
 * An option someone skipped is "no response", not a "no". At the deadline the
 * best supported slot (yes + ½ maybe, earliest on ties) locks; under "min" it
 * also needs `count` yes/maybe. There is no round limit: the next round finds the
 * next-best time, and the coordinator hands the organizer a choice once none are left.
 */
export function evaluateRound(input: {
  slots: CandidateSlot[];
  responses: Response[];
  members: PlanMember[];
  deadlinePassed: boolean;
  attendance?: Attendance;
}): RoundOutcome {
  const { slots, responses, members } = input;
  const attendance = input.attendance ?? EVERYONE;
  if (slots.length === 0) return { type: "next_round" };

  const active = members.filter((m) => !m.timedOut);
  const essential = active.filter((m) => m.role === "essential");
  // Required people are the essential ones (the organizer, and anyone marked required). Under
  // "everyone" that is all members; under "min" and "whoever" the rest are optional by default.
  // Under "whoever" the early lock waits for everyone still in; the deadline lock is the most-voted time.
  const quorum = attendance.kind === "whoever" ? active : essential.length ? essential : active;
  const voteOf = (userId: string, slotId: string) =>
    responses.find((r) => r.userId === userId && r.slotId === slotId)?.vote;

  const tallies = tally(slots, responses, members);

  const canMake = (userId: string, slotId: string) => {
    const v = voteOf(userId, slotId);
    return v === "yes" || v === "maybe";
  };
  const minCount = attendance.kind === "min" ? attendance.count : 0;
  const enough = (t: SlotTally) => t.yes + t.maybe >= minCount;
  const agreed = tallies
    .filter((t) => quorum.length > 0 && quorum.every((m) => canMake(m.userId, t.slot.id)) && enough(t))
    .sort(byScore);
  if (agreed.length) return { type: "lock", slotId: agreed[0].slot.id };

  const blocked = (t: SlotTally) =>
    t.essentialNo || (attendance.kind === "min" && active.length - t.no < minCount);
  if (!input.deadlinePassed && !tallies.every(blocked)) return { type: "wait" };

  const viable = tallies.filter((t) => hasSupport(t) && enough(t)).sort(byScore);
  if (viable.length) return { type: "lock", slotId: viable[0].slot.id };
  return { type: "next_round" };
}

/** Best partial options across all rounds, for the organizer to choose from. */
export function bestPartialOptions(
  slots: CandidateSlot[],
  responses: Response[],
  members: PlanMember[],
  limit = 3,
): SlotTally[] {
  return tally(slots, responses, members)
    .sort((a, b) => b.score - a.score || a.no - b.no || Date.parse(a.slot.start) - Date.parse(b.slot.start))
    .slice(0, limit);
}
