import { isAcknowledgement, isMuteRequest, isUnmuteRequest, wholeVote, DURATION_CHANGE, LEADING_NO, normalizeMessage } from "../messaging/intent.ts";
import type { Classification, ClassifyContext } from "./brain.ts";
import { parseAttendanceWithRules, readConstraint, stripAttendance } from "./rules.ts";

/**
 * The rules' reading of a message, with no API call. Null when nothing matches confidently,
 * so the message goes on to the classifier.
 */
export function classifyWithRules(text: string, ctx: ClassifyContext): Classification | null {
  if (isMuteRequest(text)) return { kind: "mute" };
  if (isUnmuteRequest(text)) return { kind: "unmute" };
  const t = normalizeMessage(text);
  if (isAcknowledgement(t)) return { kind: "acknowledgement" };
  const vote = wholeVote(t);
  if (vote) return { kind: "vote", vote };
  const change = DURATION_CHANGE.exec(t);
  if (change) return { kind: "duration_change", durationText: t.slice(change[0].length) };
  const attendance = parseAttendanceWithRules(t);
  if (attendance && !stripAttendance(t).replace(/[\s,.!?]/g, "")) return { kind: "attendance_change", attendance };
  const constraint = readConstraint(t, ctx);
  if (constraint.windows.length && constraint.confident) {
    return LEADING_NO.test(t) ? { kind: "vote", vote: "no", windows: constraint.windows } : { kind: "constraint", windows: constraint.windows };
  }
  return null;
}
