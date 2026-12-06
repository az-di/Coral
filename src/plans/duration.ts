// How long a plan should take. A request that doesn't say ("dinner next
// weekend") gets the activity's usual length as a guess, and the organizer is
// asked to confirm or correct it before any time is proposed.

const MIN_MINUTES = 15;
const MAX_MINUTES = 12 * 60;

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const NUM = `(\\d+(?:\\.\\d+)?|${Object.keys(NUMBER_WORDS).join("|")})`;
const HOURS = `(?:hours?|hrs?|h)`;
const MINUTES = `(?:minutes?|mins?|m)`;

const toNumber = (s: string) => NUMBER_WORDS[s] ?? Number(s);
const clamp = (n: number) => Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(n / 15) * 15));

/**
 * A length the text states with a unit: "3 hours", "a 2-hour hike", "90 min",
 * "an hour and a half", "2-3 hours" (the longer end, so there's room), "1h30".
 * Bare numbers don't count here: "dinner for 4" is people, not hours.
 */
export function statedDuration(text: string): number | null {
  const t = text.toLowerCase().replace(/[’]/g, "'");
  if (/\bhalf an? hour\b/.test(t)) return 30;
  let m = new RegExp(`\\b${NUM}\\s*(?:-|to|or)\\s*${NUM}\\s*-?\\s*(${HOURS}|${MINUTES})\\b`).exec(t);
  if (m) return clamp(toNumber(m[2]) * (/^h/.test(m[3]) ? 60 : 1));
  m = new RegExp(`\\b${NUM}\\s*-?\\s*${HOURS}\\s*(?:and\\s+)?(?:(a half)|(\\d+)\\s*${MINUTES})?\\b`).exec(t);
  if (m) return clamp(toNumber(m[1]) * 60 + (m[2] ? 30 : m[3] ? Number(m[3]) : 0));
  m = /\b(\d+)\s*and a half\s*hours?\b/.exec(t);
  if (m) return clamp(Number(m[1]) * 60 + 30);
  m = /\b(\d+)h(\d{2})\b/.exec(t);
  if (m) return clamp(Number(m[1]) * 60 + Number(m[2]));
  m = new RegExp(`\\b(\\d+)\\s*-?\\s*${MINUTES}\\b`).exec(t);
  if (m) return clamp(Number(m[1]));
  return null;
}

const CONFIRM = /^(?:y|yes|yep|yeah|yup|sure|ok|okay|k|sounds good|sounds great|perfect|great|good|fine|works|that works|that's fine|that's good|correct|right|exactly|👍)(?:[\s!.,]|$)/;

export type DurationReply = { kind: "keep" } | { kind: "set"; minutes: number };

/**
 * The organizer's answer to "how long should it take?": keep the guess
 * ("sounds good"), a new length ("3 hours", "3", "90"), or a nudge ("longer").
 * Null when the message isn't about the length.
 */
export function parseDurationReply(text: string, current: number): DurationReply | null {
  const t = text.toLowerCase().replace(/[’]/g, "'").trim();
  const stated = statedDuration(t);
  if (stated !== null) return { kind: "set", minutes: stated };
  // A bare number answers the question directly: hours up to 12, minutes from 15.
  const bare = /^(?:about|around|maybe|like|~)?\s*(\d+(?:\.\d+)?)\s*(?:ish)?[!.]?$/.exec(t);
  if (bare) {
    const n = Number(bare[1]);
    if (n > 0 && n <= 12) return { kind: "set", minutes: clamp(n * 60) };
    if (n >= MIN_MINUTES && n <= MAX_MINUTES) return { kind: "set", minutes: clamp(n) };
    return null;
  }
  if (/\b(longer|more time)\b/.test(t)) return { kind: "set", minutes: clamp(current + 60) };
  if (/\b(shorter|less time|quicker)\b/.test(t)) return { kind: "set", minutes: clamp(Math.max(30, current - 30)) };
  if (CONFIRM.test(t)) return { kind: "keep" };
  return null;
}

/** "45 minutes", "90 minutes", "1 hour", "2.5 hours", "2 hours 15 minutes". */
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (m === 0) return `${h} hour${h === 1 ? "" : "s"}`;
  if (minutes < 120) return `${minutes} minutes`;
  if (m === 30) return `${h}.5 hours`;
  return `${h} hours ${m} minutes`;
}
