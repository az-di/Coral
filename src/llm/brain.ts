import type { RoleStatement } from "../plans/roles.ts";
import type { Attendance, MemberRole, ParsedRequest, PreferenceUpdate, Vote } from "../types.ts";

// The coordinator's interface to language: turning a request into structure,
// and structure into friendly text. Claude implements it; templates + rules
// are the always-available fallback.
//
// Times ("Sat, Nov 7, 7:00–9:00 PM") are formatted deterministically and passed
// in; the LLM may reword the prose around them but must keep them exactly.

export interface SlotView {
  optionNumber: number;
  label: string; // pre-formatted local time range
}

export type BotMessage =
  | { kind: "ack"; activity: string; windowLabel: string; unconnectedNames: string[]; optionalNames?: string[] }
  /** To the organizer, in the group: the guessed length, to confirm or correct before any time is proposed. */
  | { kind: "duration_check"; organizerName: string; activity: string; guessLabel: string; reactions?: boolean }
  /** The organizer's answer was taken: `changed` when they gave a new length. */
  | { kind: "duration_set"; activity: string; label: string; changed: boolean; replaced: boolean }
  /** Group: a member other than the organizer changed the length. */
  | { kind: "duration_changed_by"; name: string; organizerName: string; activity: string; label: string; previousLabel: string; replaced: boolean }
  /** Group: the length was changed a few minutes ago. */
  | { kind: "duration_cooldown" }
  /** The organizer @mentioned the bot while it waits on the length, but said no length. */
  | { kind: "duration_unclear"; activity: string; guessLabel: string }
  | { kind: "connect_calendar"; name: string | null; url: string; activity: string }
  /** The calendar link couldn't be delivered privately. Personal links are never posted to the group. */
  | { kind: "dm_failed"; names: string[] }
  /** The round's time, sent to each member privately. Reactions and replies to it are votes. */
  | {
      kind: "proposal";
      name: string | null;
      /** Null when this person is the organizer. */
      organizerName: string | null;
      activity: string;
      /** The chat the plan started in, like "#friends", when the network names it. */
      groupName: string | null;
      round: number;
      slotLabel: string;
      deadlineLabel: string;
      /** False on networks where emoji reactions don't reach the bot. */
      reactions?: boolean;
      /** "after_no": the last time didn't work for everyone. */
      reason: "confident" | "after_no" | "length_changed";
    }
  | { kind: "reminder"; name: string | null; activity: string; slotLabel: string; deadlineLabel: string; reactions?: boolean }
  | { kind: "locked"; activity: string; slotLabel: string; maybeNames: string[]; missingNames: string[] }
  | { kind: "timed_out"; name: string | null; activity: string; slotLabel: string | null }
  | { kind: "organizer_pick"; activity: string; options: (SlotView & { yes: number; maybe: number })[] }
  | { kind: "failed"; activity: string }
  | { kind: "parse_failed" }
  | { kind: "dm_help" }
  | { kind: "already_open"; activity: string }
  | { kind: "roles_set"; changes: { name: string; role: MemberRole }[] }
  /** One question covering every name the bot couldn't match. */
  | { kind: "role_question"; unknown: string[]; ambiguous: { name: string; options: string[] }[] }
  | { kind: "name_saved"; name: string; role: MemberRole | null; activity: string | null }
  | { kind: "organizer_only"; organizerName: string }
  /** `summary` is describeUpdate() of what was saved, e.g. "never mornings, prefers evenings". */
  | { kind: "preferences_saved"; name: string; summary: string }
  /** A one-off "I can't do Saturday": the options it turned into a "no" (maybe none). */
  | { kind: "constraint_noted"; name: string; optionNumbers: number[] }
  | { kind: "nothing_scheduled" }
  /** Group: members the bot couldn't DM, so they can't vote. */
  | { kind: "dm_unreachable"; names: string[] }
  /** Group: the organizer got the closest options by DM. */
  | { kind: "organizer_picking"; activity: string; organizerName: string }
  // DMs answering someone's vote.
  | { kind: "vote_noted"; activity: string; slotLabel: string; vote: Vote }
  | { kind: "vote_unclear"; activity: string; slotLabel: string; reactions?: boolean }
  /** A reaction or reply to a time from an earlier round. */
  | { kind: "vote_stale"; activity: string; slotLabel: string }
  /** About a plan that's already locked or closed. */
  | { kind: "vote_closed"; activity: string }
  /** They're voting in several plans and didn't say which. */
  | { kind: "vote_which"; activities: string[] }
  /** In a plan, but there's no time to vote on yet. */
  | { kind: "nothing_to_vote" }
  | { kind: "pick_invalid"; activity: string; optionCount: number }
  /** `capped`: the group has fewer people than the count asked for, so all of them are needed. */
  | { kind: "attendance_set"; activity: string; attendance: Attendance; capped: number | null }
  /** To a person still to answer: the organizer's nudge, restating the time. */
  | { kind: "nudge"; name: string | null; organizerName: string | null; activity: string; slotLabel: string; deadlineLabel: string; reactions?: boolean }
  /** Group: how many were reminded. Names stay out of the group. */
  | { kind: "nudged"; count: number }
  /** Group: nothing to nudge (everyone's answered, or the plan isn't voting). */
  | { kind: "nudge_none" }
  /** Group: the people still out have asked not to be reminded. */
  | { kind: "nudge_muted" }
  /** Group: a nudge went out too recently; the next one is allowed at `when`. */
  | { kind: "nudge_wait"; when: string }
  /** To the organizer: who is still to answer. */
  | { kind: "nudge_status"; activity: string; names: string[]; deadlineLabel: string }
  /** A DM that's only thanks: a short 👍, and no vote. */
  | { kind: "acknowledgement" }
  /** An organizer command sent in a private chat: those only work in the group. */
  | { kind: "group_command_in_dm" }
  /** To a person who asked to stop reminders. `organizerName` is null when they are the organizer. */
  | { kind: "nudge_stop_ack"; organizerName: string | null }
  /** To the organizer: someone turned off reminders for the plan. */
  | { kind: "nudge_muted_notice"; name: string }
  /** To a person who turned reminders back on. */
  | { kind: "nudge_unmute_ack" }
  /** To the organizer: someone turned reminders back on. */
  | { kind: "nudge_unmuted_notice"; name: string }
  /** Group: a non-organizer tried to nudge. */
  | { kind: "nudge_organizer_only"; organizerName: string; activity: string }
  /** A non-organizer tried to change who has to make it. */
  | { kind: "attendance_organizer_only"; organizerName: string }
  // The "is there a time that works better?" step. Exact copy, never rewritten.
  /** To an essential member who said no. */
  | { kind: "follow_up_ask" }
  /** To the member: the times they can't make are saved for the rest of the plan. */
  | { kind: "follow_up_constraint"; label: string }
  /** To the member: their suggested time went to the organizer. */
  | { kind: "follow_up_passed"; organizerName: string }
  /** To the member, who replied again while the organizer is still deciding. */
  | { kind: "follow_up_waiting"; organizerName: string }
  /** To the organizer: a member suggested a time. Reply yes or no. */
  | { kind: "follow_up_suggest"; activity: string; suggestedBy: string; label: string }
  /** To the organizer: the suggested time is in use for the next round. */
  | { kind: "follow_up_accepted"; activity: string; label: string }
  /** To the organizer: no answer about a suggested time, so the usual times go on. */
  | { kind: "follow_up_timeout"; activity: string; label: string };

/** What an @mention is, with the fields for that kind. */
export type Interpretation =
  /** "dinner next weekend", possibly with "Sam is optional" inline. */
  | { kind: "request"; request: ParsedRequest; roles: RoleStatement[]; attendance?: Attendance | null }
  /** "whoever's free", "need at least 3": how many people have to make it, for the open plan. */
  | { kind: "attendance"; attendance: Attendance }
  /** "Sam is optional" on its own. */
  | { kind: "roles"; roles: RoleStatement[] }
  /** "I don't do mornings": the sender's standing schedule. */
  | { kind: "preference"; update: PreferenceUpdate }
  /** "I can't do this Saturday": windows (UTC ISO) that don't work, for the open plan only. */
  | { kind: "constraint"; windows: { start: string; end: string }[] }
  | { kind: "other" };

/**
 * What a message to the bot is about, for anything the rules don't settle. A vote can carry
 * a constraint ("no, I can't do Saturdays") and a constraint can be a no on the current time.
 */
export type MessageKind =
  | "vote"
  | "acknowledgement"
  | "constraint"
  | "suggested_time"
  | "mute"
  | "unmute"
  | "duration_change"
  | "attendance_change"
  | "role_change"
  | "nudge"
  | "new_request"
  | "question"
  | "other";

export interface Classification {
  kind: MessageKind;
  vote?: Vote;
  /** Times the message says can't work (constraint, or a no with one), or the time suggested. UTC ISO. */
  windows?: { start: string; end: string }[];
  /** The length as written: "3 hours", "90 min", "longer". */
  durationText?: string;
  attendance?: Attendance;
}

export interface ClassifyContext {
  now: Date;
  timezone: string;
  /** The open plan's window: day names mean the day inside it. */
  window?: { start: string; end: string };
}

export interface Brain {
  /** Rules first, then (with an API key) one classification call. Null when neither understands. */
  classify(text: string, ctx: ClassifyContext): Promise<Classification | null>;
  /** One parse per @mention (the mention itself already stripped). */
  interpret(text: string, opts: { now: Date; timezone: string; window?: { start: string; end: string } }): Promise<Interpretation>;
  compose(message: BotMessage): Promise<string>;
}
