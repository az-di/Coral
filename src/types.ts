// Shared domain types. Field names mirror the Postgres columns in
// supabase/migrations/001_init.sql (snake_case there, camelCase here).

export type PlanStatus = "collecting" | "proposed" | "asking" | "organizer_pick" | "locked" | "failed";

/** Statuses where the plan is still in progress (at most one per group). */
export const OPEN_STATUSES: PlanStatus[] = ["collecting", "proposed", "asking", "organizer_pick"];

/**
 * How many people have to make it. `everyone` is the default. `min` locks once
 * `count` people say yes or maybe. `whoever` lets anyone who can't drop out.
 * Required (essential) people must be in under every mode.
 */
export type Attendance = { kind: "everyone" } | { kind: "min"; count: number } | { kind: "whoever" };

export const EVERYONE: Attendance = { kind: "everyone" };

/** A window of time, with optional local hours ("Thursday evening" → 17–21). */
export interface TimeWindow {
  start: string; // ISO
  end: string; // ISO
  from: number | null;
  to: number | null;
}

/** A time someone can't make. Plan-wide: it applies to every later round. */
export interface Constraint {
  userId: string;
  start: string; // ISO
  end: string; // ISO
}

/**
 * The "is there a time that works better?" step after an essential no. Only
 * exists while the plan is `asking`.
 */
export interface FollowUp {
  /** Essential members who said no, and were asked. */
  askedIds: string[];
  /** Those asked who haven't replied yet. The step moves on when this is empty. */
  pendingIds: string[];
  /** A time someone suggested, waiting on the organizer's yes or no. */
  suggestion: (TimeWindow & { suggestedBy: string }) | null;
  /** The organizer said yes: the next round is looked for in this window. */
  accepted: TimeWindow | null;
  /** Set when the suggestion came while a round was open: that round's deadline, to resume at if the organizer says no. */
  resumeDeadline: string | null;
}

export type Vote = "yes" | "no" | "maybe";

export type MemberRole = "essential" | "optional";

export interface User {
  id: string;
  address: string; // network-prefixed id, see messaging/address.ts
  name: string | null;
  timezone: string | null;
  createdAt: string;
}

export interface CalendarConnection {
  id: string;
  userId: string;
  provider: "google";
  refreshToken: string;
  accessToken: string | null;
  accessTokenExpiresAt: string | null;
  createdAt: string;
}

/** What the LLM (or the rule-based fallback) extracts from "dinner sometime next weekend". */
export interface ParsedRequest {
  activity: string;
  windowStart: string; // ISO
  windowEnd: string; // ISO
  durationMinutes: number;
  /** Preferred local hours, e.g. dinner → 17–22. Used for scoring, not filtering. */
  preferredStartHour: number | null;
  preferredEndHour: number | null;
  /** The request named a time ("drinks at 11pm"), so its hours skip the 8 AM–11 PM limit. */
  timeRequested?: boolean;
  /**
   * The request said how long ("a 3 hour hike"), or the organizer confirmed the
   * length. Until then `durationMinutes` is a guess the bot asks about.
   */
  durationConfirmed?: boolean;
}

export interface Plan {
  id: string;
  groupId: string; // network-prefixed group chat id
  /** The chat's display name, like "#friends", when the network has one. */
  groupName: string | null;
  organizerId: string;
  status: PlanStatus;
  round: number; // 1, 2, … one proposed time per round
  request: ParsedRequest;
  rawRequest: string;
  timezone: string;
  /** collecting: when to stop waiting for calendar connections; proposed: response deadline. */
  deadline: string | null;
  roundStartedAt: string | null;
  lockedSlotId: string | null;
  /** Role changes waiting on a name the bot couldn't match yet. */
  pendingRoles: PendingRole[];
  /** Times people said they can't make, kept for every round. */
  constraints: Constraint[];
  attendance: Attendance;
  /** When the organizer last sent a manual nudge ("@coral nudge"). */
  lastNudgedAt: string | null;
  /** When the length was last changed (by anyone). Changes by others wait out a short cooldown. */
  durationChangedAt: string | null;
  /** Only while `asking`. */
  followUp: FollowUp | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * "Sam is optional" where Sam was unknown (no candidates; applied when someone
 * says "@coral I'm Sam") or ambiguous (candidates; applied when the
 * organizer names one).
 */
export interface PendingRole {
  name: string;
  role: MemberRole;
  candidates: string[]; // user ids
}

export interface PlanMember {
  planId: string;
  userId: string;
  role: MemberRole;
  remindersSent: number;
  /** Asked not to get reminders for this plan ("stop"). Still counts, and still hears the outcome. */
  muted: boolean;
  /** Marked required or optional by name, or the organizer. Mode changes leave these alone. */
  roleExplicit: boolean;
  lastRemindedAt: string | null;
  /** Set when the deadline passes without a reply; they are notified of the outcome and no longer block quorum. */
  timedOut: boolean;
}

export interface CandidateSlot {
  id: string;
  planId: string;
  round: number;
  optionNumber: number; // 1-based, what people reply with
  start: string;
  end: string;
  score: number;
}

export interface Response {
  id: string;
  planId: string;
  slotId: string;
  userId: string;
  vote: Vote;
  createdAt: string;
}

/** A busy interval for one person. We never store or read event titles. */
export interface BusyBlock {
  start: Date;
  end: Date;
}

export type TimeOfDay = "morning" | "afternoon" | "evening" | "night";

/** A weekly window in local hours, e.g. every Friday 21–24. 0 = Sunday. */
export interface WeeklyBlock {
  days: number[];
  from: number;
  to: number;
}

/**
 * What someone told us about their schedule, in chat or on the connect page.
 * Preferred times and days only affect scoring; `never` is a hard filter,
 * treated like a busy block on their calendar.
 */
export interface Preferences {
  preferredTimes: TimeOfDay[];
  preferredDays: number[];
  never: WeeklyBlock[];
}

/** A change parsed from one message. Fields left out stay as they were. */
export interface PreferenceUpdate {
  preferredTimes?: TimeOfDay[];
  preferredDays?: number[];
  never?: WeeklyBlock[];
  /** "forget my preferences": start from empty before applying the rest. */
  clear?: boolean;
}
