import type { Vote } from "../types.ts";

// How people actually write to the bot. Every rule here reads the whole message, after
// normalizing it (case, skin tones, stray punctuation) and peeling off filler words like
// "can you" or "pls". Anything that doesn't match goes on to the classifier (Claude) when
// there is one. Safety: a mute only happens when the whole message asks Coral to stop.

/** Lowercase, no skin-tone modifiers or variation selectors, single spaces, no trailing punctuation. */
export function normalizeMessage(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/️/g, "")
    .replace(/[’]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.!?]+$/, "")
    .trim();
}

const LEADING_FILLERS = /^(?:(?:hey|hi|hello|yo|ok|okay|so|um|uh)[ ,]+|(?:@?coral)[ ,:]+|(?:can|could|would|will) you[ ,]+|you can[ ,]+|please[ ,]+|pls[ ,]+|plz[ ,]+|just[ ,]+)+/;
const TRAILING_FILLERS = /(?:[ ,]+(?:please|pls|plz|thanks|thank you|thx|ty|now|coral))+$/;

/** The message with greetings and politeness words taken off the ends. */
export function coreOf(text: string): string {
  let core = normalizeMessage(text);
  core = core.replace(LEADING_FILLERS, "").replace(TRAILING_FILLERS, "").replace(/[\s,.!?]+$/, "");
  return core;
}

const MUTE_PATTERNS: RegExp[] = [
  /^stop$/,
  /^stop it$/,
  /^stop (?:bugging|messaging|texting|pinging|nagging|reminding|nudging|spamming|pestering|pinging|harassing) me$/,
  /^stop reminders?$/,
  /^stop (?:the )?(?:reminders?|nudges?|messages?|texts?|pings?)$/,
  /^(?:no|no more|enough|no more of)( more)? (?:reminders?|nudges?|messages?|texts?|pings?|notifications?)$/,
  /^enough( already| reminders?)?$/,
  /^leave me alone$/,
  /^(?:unsubscribe|mute)(?: me| reminders?)?$/,
  /^(?:knock|cut) it out$/,
  /^back off$/,
  /^don'?t (?:remind|nudge|text|message|ping|bug|spam) me$/,
  /^i'?ll (?:answer|reply|vote|respond|get back to you) when i (?:answer|reply|vote|respond|can|want|do|get a chance)$/,
  /^i'?ll (?:answer|reply|vote|respond) (?:when|once) i (?:can|want|answer|do)$/,
];

/** Asks Coral to stop messaging about this plan. The whole message has to be such a request. */
export function isMuteRequest(text: string): boolean {
  const core = coreOf(text);
  return MUTE_PATTERNS.some((re) => re.test(core));
}

const UNMUTE_PATTERNS: RegExp[] = [
  /^(?:start|turn|switch) (?:the )?reminders? (?:back )?on$/,
  /^(?:turn|switch) (?:them |it )?back on$/,
  /^reminders? back on$/,
  /^(?:unmute|resume)(?: me| reminders?)?$/,
  /^remind me again$/,
  /^(?:you can|go ahead and) (?:remind|nudge|ping) me again$/,
];

/** Asks Coral to start reminders again for this plan. */
export function isUnmuteRequest(text: string): boolean {
  const core = coreOf(text);
  return UNMUTE_PATTERNS.some((re) => re.test(core));
}

const YES_WORDS = /^(?:y|ya|yes|yea|yeah|yep|yup|yes please|sure|sure thing|ok|okay|k|down|i'?m down|im down|i'?m in|im in|count me in|works|works for me|that works|sounds good|good|fine|lgtm|for sure|i can|i can make it|i'?ll be there|👍|✅)$/;
const NO_WORDS = /^(?:n|no|nope|nah|no thanks|no thank you|can'?t|cant|can'?t make it|cant make it|can'?t make|cant make|cannot make it|can'?t do it|cant do it|doesn'?t work|doesnt work|not for me|count me out|i'?m out|im out|not this time|pass|sorry,? no|👎|❌)$/;
const MAYBE_WORDS = /^(?:maybe|maybe later|possibly|not sure|unsure|idk|idk maybe|i don'?t know|i dont know|depends|prob|probably|might|🤷|❓|\?)$/;

/** A whole message that is just a vote word: "yes", "down", "count me out", "👍🏽", "idk maybe". */
export function wholeVote(text: string): Vote | null {
  // Greetings in front are fine ("hey yes"), but "thx" after a word is an acknowledgement, not a vote ("k thx").
  const core = normalizeMessage(text).replace(LEADING_FILLERS, "").replace(/[\s,]+$/, "");
  if (YES_WORDS.test(core)) return "yes";
  if (NO_WORDS.test(core)) return "no";
  if (MAYBE_WORDS.test(core)) return "maybe";
  return null;
}

/** Vote for a single word (used when a message is a list of votes: "1 yes 2 no"). */
export function wordVote(word: string): Vote | null {
  return wholeVote(word);
}

const ACK_WORDS = new Set(["k", "kk", "kkk", "ok", "okay", "cool", "thx", "thanks", "thank", "you", "ty", "tysm", "thnx", "tyvm", "u", "great", "nice", "perfect", "sweet", "awesome", "got", "it", "bet"]);
const THANKS_WORDS = new Set(["thx", "thanks", "thank", "ty", "tysm", "thnx", "tyvm"]);

/** Thanks, not an answer: "k thx", "kk thanks", "ty", "thx!". No vote; a short 👍 at most. */
export function isAcknowledgement(text: string): boolean {
  const tokens = normalizeMessage(text).replace(/[,!.]/g, " ").split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => ACK_WORDS.has(t)) && tokens.some((t) => THANKS_WORDS.has(t));
}

/** "make it 3 hours", "let's do 3 hrs", "change it to 90 min", "make it longer". Captures what follows. */
export const DURATION_CHANGE = /^(?:make it|change (?:it )?to|let'?s make it|let'?s do|switch (?:it )?to|go with|make that)\s+/;

/** "@coral nudge", "remind everyone", "ping the people who haven't answered": the organizer asks the room to answer. */
export const NUDGE_COMMAND = /^(?:nudge|remind|ping)(?: (?:everyone|everybody|people|them|the group|the room|those who haven'?t answered|who hasn'?t answered|the ones who haven'?t answered))?[\s.!]*$/;

/** "Sam can't Friday" style: the message starts with a plain "no" word, then says more. */
export const LEADING_NO = /^(?:no|nope|nah)\b[ ,.!]*(?=\S)/;
