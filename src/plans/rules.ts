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

export const MAX_REMINDERS = 2;
/** Reminders go out at these fractions of the way from round start to deadline. */
export const REMINDER_AT = [0.5, 0.85];
/** How long to wait for calendar connections before proposing anyway. */
export const COLLECTING_GRACE_MS = 10 * 60_000;
export const MAYBE_WEIGHT = 0.5;

const HOUR = 3_600_000;

/** Default response deadline: 24h, or halfway to the earliest proposed slot, whichever is sooner. */
export function computeDeadline(now: Date, earliestSlotStart: Date, overrideHours?: number): Date {
  if (overrideHours) return new Date(now.getTime() + overrideHours * HOUR);
  const halfway = now.getTime() + (earliestSlotStart.getTime() - now.getTime()) / 2;
  return new Date(Math.min(now.getTime() + 24 * HOUR, halfway));
}

/** Index of the reminder due now (0 or 1), or null. */
export function reminderDue(
  member: Pick<PlanMember, "remindersSent">,
  roundStartedAt: Date,
  deadline: Date,
  now: Date,
): number | null {
  if (member.remindersSent >= MAX_REMINDERS) return null;
  const span = deadline.getTime() - roundStartedAt.getTime();
  const dueAt = roundStartedAt.getTime() + span * REMINDER_AT[member.remindersSent];
  return now.getTime() >= dueAt && now < deadline ? member.remindersSent : null;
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
