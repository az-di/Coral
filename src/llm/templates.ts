import { config } from "../config.ts";
import type { Attendance } from "../types.ts";
import type { BotMessage } from "./brain.ts";

// Deterministic copy for every bot message. Used directly when Claude isn't
// configured, and as the fallback when a Claude call fails.

const list = (names: string[], joiner = "and") =>
  names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} ${joiner} ${names.at(-1)}`;
const orList = (names: string[]) => list(names, "or");
const mention = () => `@${config.botName}`;
const howToVote = (reactions = true) => (reactions ? "👍 yes, 👎 no, ❓ maybe." : "Reply yes, no, or maybe.");

/** One line confirming who has to make it. */
function attendanceText(a: Attendance, activity: string): string {
  if (a.kind === "min") return `Got it: I'll lock ${activity} as soon as ${a.count} ${a.count === 1 ? "person can" : "people can"} make it.`;
  if (a.kind === "whoever") return `Got it: whoever can make ${activity}. Anyone who can't is out, and I'll go with the time the most people can make.`;
  return `Got it: everyone needs to be able to make ${activity}.`;
}

export function renderTemplate(m: BotMessage): string {
  switch (m.kind) {
    case "ack": {
      let text = `On it! Looking for ${m.activity} times ${m.windowLabel}. I'll message each of you privately with a time to vote on.`;
      if (m.optionalNames?.length) text += ` ${list(m.optionalNames)} ${m.optionalNames.length === 1 ? "is" : "are"} optional.`;
      if (m.unconnectedNames.length) {
        text += ` ${list(m.unconnectedNames)}, I sent you a link to connect your calendar, which makes this faster.`;
      }
      return text;
    }
    case "duration_check":
      return `${m.organizerName}, how long should ${m.activity} take? I'm guessing about ${m.guessLabel}. Reply ${m.reactions === false ? "" : "👍 or "}"sounds good" to keep that, or with a different length like "3 hours", and I'll find times.`;
    case "duration_set": {
      const confirm = m.changed ? `Got it, I'll plan ${m.label} for ${m.activity}.` : `Great, ${m.label} for ${m.activity} it is.`;
      return m.replaced ? `${confirm} Here's a new time, so please vote again.` : confirm;
    }
    case "duration_changed_by": {
      const back = `${m.organizerName}, reply "@${config.botName} make it ${m.previousLabel}" to change it back.`;
      const line = `${m.name} changed ${m.activity} to ${m.label}. ${back}`;
      return m.replaced ? `${line} Here's a new time, so please vote again.` : line;
    }
    case "duration_cooldown":
      return "The length was just changed, give it a few minutes.";
    case "duration_unclear":
      return `How long should ${m.activity} take? Reply with a length like "90 minutes" or "3 hours", or "sounds good" for about ${m.guessLabel}.`;
    case "connect_calendar":
      return `Hi${m.name ? ` ${m.name}` : ""}! Your group is planning ${m.activity}. Connect your calendar so I can skip times you're busy (I only see free/busy, never event details): ${m.url}`;
    case "dm_failed":
      return `I couldn't DM ${list(m.names)} a calendar link, so I'll plan without ${m.names.length === 1 ? "that calendar" : "those calendars"}. Everyone can still vote.`;
    case "proposal": {
      const what = m.activity;
      // From a group chat, the bot says so: the chat's name is where the message came from, not the place.
      const intro =
        m.reason === "length_changed"
          ? "Here's a new time, so please vote again."
          : m.reason === "after_no"
          ? `That time didn't work for everyone, so how about this for ${what} instead?`
          : m.groupName
            ? `Coral here (from ${m.groupName}): can you make ${what} at this time?`
            : m.organizerName
              ? `Hi${m.name ? ` ${m.name}` : ""}! ${m.organizerName} is planning ${what}. Can you make it?`
              : `Hi${m.name ? ` ${m.name}` : ""}! Here's a time for ${what}. Can you make it?`;
      return `${intro}

${m.slotLabel}

${howToVote(m.reactions)} Please answer by ${m.deadlineLabel}.`;
    }
    case "reminder":
      return `Hey${m.name ? ` ${m.name}` : ""}, can you make ${m.activity} on ${m.slotLabel}? ${howToVote(m.reactions)} Voting closes ${m.deadlineLabel}.`;
    case "locked": {
      let text = `🎉 Locked in: ${m.activity}, ${m.slotLabel}.`;
      if (m.maybeNames.length) text += ` ${list(m.maybeNames)} said maybe.`;
      if (m.missingNames.length) text += ` Didn't hear from ${list(m.missingNames)}.`;
      return text;
    }
    case "timed_out":
      return m.slotLabel
        ? `Your group went ahead and picked ${m.slotLabel} for ${m.activity}. Hope you can make it!`
        : `Your group is still finding a time for ${m.activity}. I'll keep you posted.`;
    case "organizer_pick": {
      const lines = m.options.map(
        (o) => `${o.optionNumber}. ${o.label} (${o.yes} yes${o.maybe ? `, ${o.maybe} maybe` : ""})`,
      );
      return `I couldn't find a time that works for everyone for ${m.activity}. Here are the closest options. Reply with a number to pick one:\n${lines.join("\n")}`;
    }
    case "failed":
      return `I couldn't find a time for ${m.activity}. Mention me again with a different window and I'll try again.`;
    case "parse_failed":
      return `I didn't quite get that. Try something like "${mention()} dinner sometime next weekend".`;
    case "dm_help":
      return `Hi! I plan things for group chats. Add me to your group and say something like "${mention()} dinner sometime next weekend".`;
    case "already_open":
      return `I'm still working on ${m.activity}. Let's finish that one first!`;
    case "roles_set": {
      const parts = (["optional", "essential"] as const).flatMap((role) => {
        const names = m.changes.filter((c) => c.role === role).map((c) => c.name);
        if (!names.length) return [];
        return [`${list(names)} ${names.length === 1 ? "is" : "are"} ${role === "optional" ? "optional" : "required"}`];
      });
      return `Got it: ${parts.join(", ")}.`;
    }
    case "role_question": {
      const parts: string[] = [];
      if (m.unknown.length) {
        parts.push(
          `I don't know who ${orList(m.unknown)} is yet. If that's you, reply "${mention()} I'm ${m.unknown.length === 1 ? m.unknown[0] : "<your name>"}".`,
        );
      }
      for (const a of m.ambiguous) {
        parts.push(`Which ${a.name} do you mean: ${orList(a.options)}? Reply "${mention()}" and their full name.`);
      }
      return parts.join(" ");
    }
    case "name_saved":
      return m.role && m.activity
        ? `Thanks, ${m.name}! You're ${m.role === "optional" ? "optional" : "required"} for ${m.activity}.`
        : `Nice to meet you, ${m.name}!`;
    case "preferences_saved":
      return `Saved for ${m.name}: ${m.summary}.`;
    case "constraint_noted":
      return m.optionNumbers.length
        ? `Got it, ${m.name}: marked you as a no for the current time.`
        : `Noted, ${m.name}. The current time isn't then.`;
    case "nothing_scheduled":
      return `There's nothing scheduled right now. Start a plan with "${mention()} dinner next weekend".`;
    case "dm_unreachable":
      return `I couldn't message ${list(m.names)} privately, so I'll plan without them. Check that I'm allowed to send you messages if you'd like to vote.`;
    case "organizer_picking":
      return `I couldn't find a time that works for everyone for ${m.activity}, so I sent ${m.organizerName} the closest options to pick from.`;
    case "vote_noted":
      return `Got it, you're a ${m.vote} for ${m.activity} on ${m.slotLabel}.`;
    case "vote_unclear":
      return `Sorry, I didn't catch that. Reply ${m.reactions === false ? "yes, no, or maybe" : "👍, 👎, or ❓"} to the time, or say 'stop' to pause reminders.`;
    case "vote_stale":
      return `That time for ${m.activity} has been replaced. The latest is ${m.slotLabel}. Can you make that one?`;
    case "vote_closed":
      return `Voting for ${m.activity} has already closed.`;
    case "vote_which":
      return `You're in a few plans right now (${list(m.activities)}). Reply to my message about the one you mean.`;
    case "nothing_to_vote":
      return "There's nothing for you to vote on yet. I'll message you when there's a time.";
    case "pick_invalid":
      return `For ${m.activity}, reply with a number from 1 to ${m.optionCount} to pick a time.`;
    case "organizer_only":
      return `Only ${m.organizerName}, who started this plan, can change who's required.`;
    case "attendance_set":
      return m.capped !== null && m.attendance.kind === "min"
        ? `There are only ${m.capped} people here, so I'll need all ${m.capped}.`
        : attendanceText(m.attendance, m.activity);
    case "nudge": {
      const who = m.organizerName ? `${m.organizerName} is` : "the group is";
      return `Hey${m.name ? ` ${m.name}` : ""}, ${who} hoping you can make ${m.activity} on ${m.slotLabel}. ${howToVote(m.reactions)} Voting closes ${m.deadlineLabel}.`;
    }
    case "acknowledgement":
      return "👍";
    case "group_command_in_dm":
      return "Send that in the group chat.";
    case "nudged":
      return m.count === 1
        ? "Reminded the person who hasn't answered yet."
        : `Reminded the ${m.count} people who haven't answered yet.`;
    case "nudge_none":
      return "Nobody needs a nudge right now.";
    case "nudge_muted":
      return "Everyone still out has asked not to be reminded, so there's nobody to nudge.";
    case "nudge_wait":
      return `I nudged people recently. I can nudge again ${m.when}.`;
    case "nudge_status":
      return `Still waiting on ${list(m.names)} for ${m.activity}. Voting closes ${m.deadlineLabel}.`;
    case "nudge_stop_ack":
      return m.organizerName
        ? `Got it, no more reminders for this plan. I'll let ${m.organizerName} know.`
        : "Got it, no more reminders for this plan.";
    case "nudge_unmute_ack":
      return "Okay, reminders are back on for this plan.";
    case "nudge_unmuted_notice":
      return `${m.name} turned reminders back on for this plan.`;
    case "nudge_muted_notice":
      return `${m.name} turned off reminders for this plan.`;
    case "nudge_organizer_only":
      return `Only ${m.organizerName} can nudge people for ${m.activity}.`;
    case "attendance_organizer_only":
      return `Only ${m.organizerName} can change how many people need to come.`;
    case "follow_up_ask":
      return "Got it. Is there a time that works better for you? Reply with a time, or tell me when you're busy.";
    case "follow_up_constraint":
      return `Thanks, I'll avoid times ${m.label} when I suggest the next one.`;
    case "follow_up_passed":
      return `Thanks! I've passed that along to ${m.organizerName} to decide.`;
    case "follow_up_waiting":
      return `I've already passed that along to ${m.organizerName}.`;
    case "follow_up_suggest":
      return `${m.suggestedBy} suggested ${m.label} instead, for ${m.activity}. Should I try for that time? Reply yes or no.`;
    case "follow_up_accepted":
      return `Okay, I'll look for ${m.activity} times ${m.label} next.`;
    case "follow_up_timeout":
      return `I didn't hear back about ${m.label}, so I'll keep to the usual times for ${m.activity}.`;
  }
}


