import { parsePreferencesWithRules } from "../plans/preferences.ts";
import { extractRoles } from "../plans/roles.ts";
import type { Interpretation } from "./brain.ts";
import { parseAttendanceWithRules, parseRequestWithRules, readConstraint, requestFullyUnderstood, stripAttendance } from "./rules.ts";

/**
 * The rule-based reading of an @mention, and whether it's confident enough
 * to skip Claude. Order matters: a standing preference ("no mornings") before
 * a one-off ("not this Saturday"), and role statements are pulled out before
 * the rest is read as a request. "Whoever's free" or "need at least 3" is taken
 * out first, so it can sit alongside a request or stand alone.
 */
export function interpretWithRules(
  text: string,
  opts: { now: Date; timezone: string; window?: { start: string; end: string } },
): { result: Interpretation; confident: boolean } {
  const update = parsePreferencesWithRules(text);
  if (update) return { result: { kind: "preference", update }, confident: true };

  const constraint = readConstraint(text, opts);
  if (constraint.windows.length) return { result: { kind: "constraint", windows: constraint.windows }, confident: constraint.confident };

  const attendance = parseAttendanceWithRules(text);
  const body = attendance ? stripAttendance(text) : text;
  const { request: rest, statements: roles } = extractRoles(body);
  if (roles.length && !rest.replace(/[\s.,!?]/g, "")) return { result: { kind: "roles", roles }, confident: true };

  const request = parseRequestWithRules(rest, opts);
  if (request) {
    return { result: { kind: "request", request, roles, attendance }, confident: requestFullyUnderstood(rest) };
  }
  if (attendance && roles.length === 0) return { result: { kind: "attendance", attendance }, confident: true };
  return { result: roles.length ? { kind: "roles", roles } : { kind: "other" }, confident: false };
}
