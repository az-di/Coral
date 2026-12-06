import type { Attendance } from "../types.ts";
import type { ParsedRequest } from "../types.ts";
import { statedDuration } from "../plans/duration.ts";
import { localParts, startOfLocalDay, zonedTimeToUtc } from "../time.ts";

// Rule-based request parser. Handles the common phrasings well enough for a
// demo without an API key, and backs up Claude if a call fails.

interface ActivityDefaults {
  durationMinutes: number;
  preferredStartHour: number | null;
  preferredEndHour: number | null;
}

export const ACTIVITY_DEFAULTS: Record<string, ActivityDefaults> = {
  breakfast: { durationMinutes: 90, preferredStartHour: 8, preferredEndHour: 11 },
  coffee: { durationMinutes: 60, preferredStartHour: 8, preferredEndHour: 17 },
  brunch: { durationMinutes: 90, preferredStartHour: 10, preferredEndHour: 14 },
  lunch: { durationMinutes: 90, preferredStartHour: 11, preferredEndHour: 14 },
  dinner: { durationMinutes: 120, preferredStartHour: 17, preferredEndHour: 22 },
  drinks: { durationMinutes: 120, preferredStartHour: 18, preferredEndHour: 23 },
  movie: { durationMinutes: 150, preferredStartHour: 13, preferredEndHour: 23 },
  hike: { durationMinutes: 180, preferredStartHour: 8, preferredEndHour: 17 },
  game: { durationMinutes: 180, preferredStartHour: 17, preferredEndHour: 23 },
  call: { durationMinutes: 60, preferredStartHour: 9, preferredEndHour: 21 },
};

const ACTIVITY_ALIASES: [RegExp, string][] = [
  [/\bbreakfast\b/, "breakfast"],
  [/\b(coffee|boba|tea)\b/, "coffee"],
  [/\bbrunch\b/, "brunch"],
  [/\blunch\b/, "lunch"],
  [/\b(dinner|supper)\b/, "dinner"],
  [/\b(drinks?|beers?|bar|happy hour)\b/, "drinks"],
  [/\b(movie|film)\b/, "movie"],
  [/\b(hike|hiking)\b/, "hike"],
  [/\b(game night|games|board games)\b/, "game"],
  [/\b(call|zoom|facetime)\b/, "call"],
];

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/**
 * Day offset (from today, local) for a weekday name. With a plan window, the
 * day inside that window wins, so "Saturday" means the Saturday the plan is
 * about. Only when no day in the window matches does it fall back to the nearest.
 */
export function dayOffsetFor(
  weekday: number,
  next: boolean,
  now: Date,
  timezone: string,
  window?: { start: string; end: string },
): number {
  const today = localParts(now, timezone).weekday;
  const nearest = (weekday - today + 7) % 7 + (next ? 7 : 0);
  if (!window) return nearest;
  const [from, to] = [Date.parse(window.start), Date.parse(window.end)];
  // The same weekday, one week at a time, starting from the nearest.
  const candidates = [nearest - 7, nearest, nearest + 7, nearest + 14, nearest + 21].filter((o) => o >= 0);
  for (const offset of candidates) {
    const dayStart = startOfLocalDay(now, timezone, offset).getTime();
    const dayEnd = startOfLocalDay(now, timezone, offset + 1).getTime();
    if (dayStart < to && dayEnd > from) return offset;
  }
  return nearest;
}

export function parseRequestWithRules(
  text: string,
  { now, timezone, window }: { now: Date; timezone: string; window?: { start: string; end: string } },
): ParsedRequest | null {
  const t = text.toLowerCase();
  const activityKey = ACTIVITY_ALIASES.find(([re]) => re.test(t))?.[1];
  const defaults = activityKey
    ? ACTIVITY_DEFAULTS[activityKey]
    : { durationMinutes: 120, preferredStartHour: null, preferredEndHour: null };
  const activity = activityKey === "game" ? "game night" : (activityKey ?? "hangout");

  const today = localParts(now, timezone).weekday;
  const day = (offset: number) => startOfLocalDay(now, timezone, offset);
  const daysUntil = (weekday: number) => (weekday - today + 7) % 7;

  // Offset to the Saturday of the current/coming weekend (-1 on a Sunday).
  const comingSat = today === 0 ? -1 : daysUntil(6);
  let start: Date;
  let end: Date;
  let hasTimeWords = true;

  if (/\b(tonight|today)\b/.test(t)) {
    start = now;
    end = day(1);
  } else if (/\btomorrow\b/.test(t)) {
    start = day(1);
    end = day(2);
  } else if (/\bnext weekend\b/.test(t)) {
    // The weekend after the current/coming one. Claude handles regional nuance.
    start = day(comingSat + 7);
    end = day(comingSat + 9);
  } else if (/\bweekend\b/.test(t)) {
    start = comingSat <= 0 ? now : day(comingSat);
    end = day(comingSat + 2);
  } else if (/\bnext week\b/.test(t)) {
    const monOffset = daysUntil(1) || 7;
    start = day(monOffset);
    end = day(monOffset + 7);
  } else if (/\bthis week\b/.test(t)) {
    start = now;
    end = day(daysUntil(1) || 7);
  } else {
    const named = DAY_NAMES.findIndex((d) => new RegExp(`\\b${d}\\b`).test(t));
    if (named >= 0) {
      const offset = dayOffsetFor(named, new RegExp(`\\bnext ${DAY_NAMES[named]}\\b`).test(t), now, timezone, window);
      start = offset === 0 ? now : day(offset);
      end = day(offset + 1);
    } else {
      // No time words: look across the next week.
      hasTimeWords = false;
      start = now;
      end = day(8);
    }
  }

  // A request needs some hint of intent; "@coral hi" shouldn't start a plan.
  const hasIntent = /\b(hang|hangout|meet|get together|plan|sometime|catch up)\b/.test(t);
  if (!activityKey && !hasTimeWords && !hasIntent) return null;

  // Slots outside the preferred hours are never proposed, so an explicit ask
  // ("at 4pm", "in the morning") replaces the activity's usual hours.
  const stated = statedDuration(t);
  const durationMinutes = stated ?? defaults.durationMinutes;
  const asked = requestedHours(t, defaults, durationMinutes);
  // "Drinks at 11pm" runs past midnight: let the window cover the end of it.
  if (asked && asked.to > 24) end = new Date(end.getTime() + (asked.to - 24) * 3_600_000);
  return {
    activity,
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    durationMinutes,
    preferredStartHour: asked?.from ?? defaults.preferredStartHour,
    preferredEndHour: asked?.to ?? defaults.preferredEndHour,
    ...(asked && { timeRequested: true }),
    ...(stated !== null && { durationConfirmed: true }),
  };
}

const DAY_PARTS: [RegExp, { from: number; to: number }][] = [
  [/\bmorning\b/, { from: 8, to: 12 }],
  [/\bafternoon\b/, { from: 12, to: 17 }],
  [/\bevening\b/, { from: 17, to: 22 }],
];

// "at 4", "around 7:30", "4pm", "at 7ish". A bare number needs at/around so "dinner for 4" isn't a time.
const CLOCK_TIME = /\b(?:at|around)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:ish)?\b|\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/;

/** Local hours the request explicitly asks for, or null to use the activity's usual hours. */
function requestedHours(t: string, defaults: ActivityDefaults, durationMinutes: number): { from: number; to: number } | null {
  const duration = durationMinutes / 60;
  const m = CLOCK_TIME.exec(t);
  if (m) {
    const hour = Number(m[1] ?? m[4]);
    const minute = Number(m[2] ?? m[5] ?? 0);
    const meridiem = m[3] ?? m[6];
    if (hour >= 1 && hour <= 12 && minute < 60) {
      let h: number;
      if (meridiem) {
        h = (hour % 12) + (meridiem === "pm" ? 12 : 0);
      } else {
        // "dinner at 8" is 8 PM, "breakfast at 8" is 8 AM: take whichever starts in the activity's hours
        // (a long one may run past them: "dinner at 8 for 3 hours").
        const { preferredStartHour: from, preferredEndHour: to } = defaults;
        const fits = [hour % 12, (hour % 12) + 12].find((c) => from !== null && to !== null && c >= from && c < to);
        h = fits ?? (hour < 8 ? hour + 12 : hour);
      }
      // Snap to the half-hour grid slots are proposed on.
      const start = Math.floor((h + minute / 60) * 2) / 2;
      return { from: start, to: start + duration };
    }
  }
  return DAY_PARTS.find(([re]) => re.test(t))?.[1] ?? null;
}

// Words a request can be made of that the rules above fully understand.
const KNOWN_REQUEST_WORDS = new Set(
  [
    "breakfast coffee boba tea brunch lunch dinner supper drink drinks beer beers bar happy hour movie movies film",
    "hike hiking game games board call zoom facetime night",
    "today tonight tomorrow weekend week next this sometime morning afternoon evening",
    "lets let's let us we should could get grab go do have some a an the for on at around in plan hang hangout",
    "out meet up catch together please maybe am pm ish",
    "hour hours hr hrs minute minutes min mins",
    ...DAY_NAMES,
  ]
    .join(" ")
    .split(" "),
);

/**
 * True when every word of the request is one the rules understand ("dinner
 * next weekend", "drinks at 11pm tomorrow"), so their parse can be trusted
 * without asking Claude. "Dinner after the 15th" isn't.
 */
export function requestFullyUnderstood(text: string): boolean {
  const words = text.toLowerCase().replace(/[’]/g, "'").replace(/[.,!?;:]/g, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => KNOWN_REQUEST_WORDS.has(w) || /^\d{1,2}(:\d{2})?(am|pm)?(ish)?$/.test(w));
}

const ONE_OFF_NEGATIVE =
  /\b(can't|cant|cannot|won't|wont|bad|busy|out|unavailable|not free|not available|doesn't work|doesnt work|don't work|dont work|won't work|no good)\b/;
const ONE_OFF_PARTS: [RegExp, { from: number; to: number }][] = [
  [/\bmorning\b/, { from: 5, to: 12 }],
  [/\bafternoon\b/, { from: 12, to: 17 }],
  [/\bevening\b/, { from: 17, to: 21 }],
  [/\bnight\b/, { from: 17, to: 24 }],
];

/**
 * A constraint about specific dates, not a standing preference: "I can't do
 * this Saturday", "tomorrow morning is bad", "I'm out Friday night", "this
 * weekend doesn't work". Returns the windows that don't work, or null.
 */
export function parseConstraintWithRules(
  text: string,
  { now, timezone, window }: { now: Date; timezone: string; window?: { start: string; end: string } },
): { start: string; end: string }[] | null {
  const t = text.toLowerCase().replace(/[’]/g, "'");
  if (!ONE_OFF_NEGATIVE.test(t) || ACTIVITY_ALIASES.some(([re]) => re.test(t))) return null;

  return readConstraint(text, { now, timezone }).windows;
}

/**
 * Reads a one-off constraint. Each clause ("thursday evening", "and friday")
 * carries its own days and hours. `confident` is false when the message has
 * words the rules don't understand, or when a part of day covers only some of
 * the days ("thursday evening and friday"): Claude reads those.
 */
export function readConstraint(
  text: string,
  { now, timezone, window }: { now: Date; timezone: string; window?: { start: string; end: string } },
): { windows: { start: string; end: string }[]; confident: boolean } {
  const t = text.toLowerCase().replace(/[’]/g, "'");
  const none = { windows: [], confident: false };
  if (!ONE_OFF_NEGATIVE.test(t) || ACTIVITY_ALIASES.some(([re]) => re.test(t))) return none;

  const today = localParts(now, timezone).weekday;
  const daysUntil = (weekday: number) => (weekday - today + 7) % 7;
  const weekendBase = today === 0 ? -1 : daysUntil(6);
  const dayOffsets = (c: string): number[] => {
    const offsets: number[] = [];
    if (/\b(tonight|today)\b/.test(c)) offsets.push(0);
    if (/\btomorrow\b/.test(c)) offsets.push(1);
    if (/\bweekend\b/.test(c)) {
      const base = /\bnext weekend\b/.test(c) ? weekendBase + 7 : weekendBase;
      offsets.push(base, base + 1);
    }
    DAY_NAMES.forEach((d, i) => {
      // "Saturdays" (a standing "no" to the day) means the Saturday in question.
      if (new RegExp(`\\b${d}s?\\b`).test(c)) offsets.push(dayOffsetFor(i, new RegExp(`\\bnext ${d}\\b`).test(c), now, timezone, window));
    });
    return [...new Set(offsets)].filter((o) => o >= 0);
  };

  const clauses = t
    .split(/,|\band\b|\bor\b|&|\+/)
    .map((clause) => ({ clause, offsets: dayOffsets(clause), part: partOf(clause) }))
    .filter((c) => c.offsets.length > 0);
  if (clauses.length === 0) return none;

  // Wall-clock hours on that local date, so a DST switch doesn't shift the window.
  const at = (offset: number, hour: number) => {
    if (hour >= 24) return startOfLocalDay(now, timezone, offset + 1);
    const d = localParts(new Date(startOfLocalDay(now, timezone, offset).getTime() + 12 * 3_600_000), timezone);
    return zonedTimeToUtc(d.year, d.month, d.day, hour, timezone);
  };
  const windows = clauses.flatMap(({ offsets, part }) =>
    offsets.map((offset) => ({
      start: at(offset, (part ?? { from: 0 }).from).toISOString(),
      end: at(offset, (part ?? { to: 24 }).to).toISOString(),
    })),
  );

  const parted = clauses.filter((c) => c.part).length;
  const ambiguous = parted > 0 && parted < clauses.length;
  // A clock the parser couldn't read ("10-3pm" with no meridiem anywhere) leaves digits behind.
  const unreadClock = t.split(/,|\band\b|\bor\b|&|\+/).some((c) => /\d/.test(c) && partOf(c) === null && dayOffsets(c).length > 0);
  const words = t
    .replace(CLOCK_RANGE_WORDS, " ")
    .replace(AFTER_BEFORE_WORDS, " ")
    .replace(/[.,!?;:]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const understood = words.every((w) => CONSTRAINT_WORDS.has(w) || DAY_NAMES.includes(w.replace(/s$/, "")));
  return { windows, confident: understood && !ambiguous && !unreadClock };
}

const to24 = (hour: number, meridiem: string) => (hour % 12) + (meridiem === "pm" ? 12 : 0);
const minutesOf = (m: string | undefined) => (m ? Number(m) / 60 : 0);
const CLOCK_RANGE_WORDS = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|to|until|till)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/g;
const AFTER_BEFORE_WORDS = /\b(?:after|past|before)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/g;

/** The local hours one clause names: "3-5pm", "after 7", "before 10am", or a part of day. */
function partOf(clause: string): { from: number; to: number } | null {
  const range = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to|until|till)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/.exec(clause);
  if (range) {
    const to = to24(Number(range[4]), range[6]) + minutesOf(range[5]);
    const hour = Number(range[1]);
    let from = to24(hour, range[3] ?? range[6]) + minutesOf(range[2]);
    // "11-1pm" starts at 11am, not 11pm.
    if (from >= to && !range[3]) from = to24(hour, range[6] === "pm" ? "am" : "pm") + minutesOf(range[2]);
    return from < to ? { from, to } : null;
  }
  const bound = /\b(after|past|before)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(clause);
  if (bound) {
    const isAfter = bound[1] !== "before";
    const edge = to24(Number(bound[2]), bound[4] ?? (isAfter ? "pm" : "am")) + minutesOf(bound[3]);
    return isAfter ? { from: edge, to: 24 } : { from: 0, to: edge };
  }
  if (/\btonight\b/.test(clause)) return { from: 17, to: 24 };
  return ONE_OFF_PARTS.find(([re]) => re.test(clause))?.[1] ?? null;
}

// Words a one-off constraint can be made of that the reader fully understands.
const CONSTRAINT_WORDS = new Set(
  [
    "can't cant cannot can won't wont not no free busy out unavailable available bad work works working",
    "doesn't doesnt don't dont do does i i'm im i'll ill i am it it's its this that that's thats next the a an",
    "on at in for from to until till through and or both only also just sorry really be being is isn't isnt",
    "tonight today tomorrow weekend morning afternoon evening night any time times",
    ...DAY_NAMES,
  ]
    .join(" ")
    .split(" "),
);

// Attendance: how many people have to make it. Checked before a request is read,
// so "dinner next weekend, need at least 3" still plans dinner.
const WORD_COUNTS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const COUNT = "(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)";
const countOf = (s: string) => WORD_COUNTS[s] ?? Number(s);
const WHOEVER_PHRASES = [
  /\bwhoever(?:'s| is| are)? (?:free|can (?:make|come)(?: it)?)\b/,
  /\bno worries if (?:not )?everyone(?: can)?(?: (?:make|come))?\b/,
  /\b(?:doesn'?t|does not|don'?t|do not) (?:have to|need to) (?:be|have) everyone\b/,
  /\bnot everyone (?:has to|have to|needs to|need to) (?:make|come|be)\b/,
];
const MIN_PHRASES = [
  new RegExp(`\\b(?:needs? )?(?:at least|minimum of|min\\.?) ${COUNT}\\b(?: (?:people|ppl|of us|folks|friends))?`),
  new RegExp(`\\bneeds? ${COUNT} (?:people|ppl|of us|folks|friends)\\b`),
  new RegExp(`\\bas long as ${COUNT} (?:people|ppl|of us|folks|friends)? ?(?:can|are able to|make it|come)\\b`),
];
const EVERYONE_PHRASES = [/\beveryone (?:has to|needs to|must|should) (?:make|come|be)\b/];

/** Who has to make it, from a message: "whoever's free", "need at least 3". Null when it doesn't say. */
export function parseAttendanceWithRules(text: string): Attendance | null {
  const t = text.toLowerCase().replace(/[’]/g, "'");
  if (WHOEVER_PHRASES.some((re) => re.test(t))) return { kind: "whoever" };
  for (const re of MIN_PHRASES) {
    const m = re.exec(t);
    if (m) return { kind: "min", count: Math.max(1, countOf(m[1])) };
  }
  if (EVERYONE_PHRASES.some((re) => re.test(t))) return { kind: "everyone" };
  return null;
}

/** The message without its attendance phrase, so the rest can be read as a request. */
export function stripAttendance(text: string): string {
  let out = text;
  for (const re of [...WHOEVER_PHRASES, ...MIN_PHRASES, ...EVERYONE_PHRASES]) {
    out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), " ");
  }
  return out.replace(/\s+/g, " ").trim();
}
