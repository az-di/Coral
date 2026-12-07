import { loadAvailability } from "../calendar/availability.ts";
import { connectUrl } from "../calendar/links.ts";
import { scoreSlots } from "../calendar/slots.ts";
import { config, hasGoogle } from "../config.ts";
import type { Repo } from "../db/repo.ts";
import type { Brain, BotMessage } from "../llm/index.ts";
import { localPart } from "../messaging/address.ts";
import type { Capabilities, InboundMessage, Messenger } from "../messaging/types.ts";
import { isMentioned, stripMention } from "../messaging/mentions.ts";
import { parseVotes, type ParsedVote } from "../messaging/votes.ts";
import { formatDeadline, formatSlot } from "../time.ts";
import type {
  CandidateSlot,
  MemberRole,
  ParsedRequest,
  Plan,
  PlanMember,
  PreferenceUpdate,
  Attendance,
  Preferences,
  Response,
  TimeWindow,
  User,
  Vote,
} from "../types.ts";
import { EVERYONE } from "../types.ts";
import { parseAttendanceWithRules, readConstraint, stripAttendance } from "../llm/rules.ts";
import { DURATION_CHANGE, isMuteRequest, isUnmuteRequest, NUDGE_COMMAND, normalizeMessage } from "../messaging/intent.ts";
import { formatDuration, parseDurationReply } from "./duration.ts";
import { KeyedLock } from "./lock.ts";
import { mergePreferences, describeUpdate } from "./preferences.ts";
import { isSelf, parseNameIntro, resolveName, type RoleStatement } from "./roles.ts";
import {
  bestPartialOptions,
  COLLECTING_GRACE_MS,
  computeDeadline,
  deadlineOutsideQuiet,
  evaluateRound,
  NUDGE_GAP_MS,
  reminderDue,
} from "./rules.ts";

export interface CoordinatorDeps {
  repo: Repo;
  messenger: Messenger;
  brain: Brain;
  now?: () => Date;
  timezone?: string;
  /** Whether calendars can be connected (Google configured). */
  calendarsEnabled?: boolean;
  /** Free/busy lookup. Defaults to connected calendars; the /mock demo swaps in seeded data. */
  loadAvailability?: typeof loadAvailability;
  /** What the network behind a group chat can do. Defaults to emoji votes in the group. */
  capabilities?: (groupId: string) => Capabilities | undefined;
  /**
   * When a request doesn't say how long, ask the organizer to confirm the guessed
   * length before proposing (default true). Tests about other things turn it off.
   */
  askDuration?: boolean;
  /**
   * After an essential "no", how long to wait for a better time before moving on
   * (default from FOLLOW_UP_WAIT_MINUTES, 30). 0 moves on at once.
   */
  followUpWaitMs?: number;
}

const DEFAULT_CAPABILITIES: Capabilities = { reactions: true };

/**
 * The central coordinator. Each member's "agent" is their profile and
 * calendar on the server; this class negotiates for all of them, which is
 * more reliable, debuggable, and private than agent-to-agent chatter.
 */
export class Coordinator {
  private repo: Repo;
  private messenger: Messenger;
  private brain: Brain;
  private now: () => Date;
  private timezone: string;
  private calendarsEnabled: boolean;
  private loadAvailability: typeof loadAvailability;
  private capabilitiesOf: (groupId: string) => Capabilities;
  private askDuration: boolean;
  private followUpWaitMs: number;
  private lock = new KeyedLock();

  constructor(deps: CoordinatorDeps) {
    this.repo = deps.repo;
    this.messenger = deps.messenger;
    this.brain = deps.brain;
    this.now = deps.now ?? (() => new Date());
    this.timezone = deps.timezone ?? config.defaultTimezone;
    this.calendarsEnabled = deps.calendarsEnabled ?? hasGoogle();
    this.loadAvailability = deps.loadAvailability ?? loadAvailability;
    this.capabilitiesOf = (groupId) => deps.capabilities?.(groupId) ?? DEFAULT_CAPABILITIES;
    // Activities have a default length, so the organizer isn't asked. "@coral make it 3 hours" changes it.
    this.askDuration = deps.askDuration ?? false;
    this.followUpWaitMs = deps.followUpWaitMs ?? config.followUpWaitMinutes * 60_000;
  }

  // ───────────────────────────── inbound ─────────────────────────────

  async handleInbound(msg: InboundMessage): Promise<void> {
    if (msg.isOutbound || !msg.from) return;
    if (!msg.groupId) {
      // Plans start in group chats, but each person votes in their own DM with the bot.
      await this.handleDirect(msg);
      return;
    }
    const groupId = msg.groupId;
    await this.lock.run(groupId, async () => {
      const sender = await this.repo.upsertUserByAddress(msg.from);
      const open = await this.repo.getOpenPlanForGroup(groupId);

      // The organizer's answer to "how long should it take?", with or without an @mention.
      if (open && this.awaitingDuration(open) && sender.id === open.organizerId && (await this.handleDurationAnswer(open, msg))) return;

      if (!msg.reaction && isMentioned(msg.text)) {
        const text = stripMention(msg.text);
        const name = parseNameIntro(text);
        if (name) {
          await this.saveName(groupId, sender, name, open);
          return;
        }
        const change = DURATION_CHANGE.exec(text);
        if (change && open && (await this.isMember(open, sender))) {
          const set = parseDurationReply(text.slice(change[0].length), open.request.durationMinutes);
          if (set?.kind === "set") {
            await this.changeDuration(open, sender, set.minutes);
            return;
          }
        }
        if (NUDGE_COMMAND.test(text)) {
          if (open) await this.handleNudge(open, sender);
          else await this.say(groupId, { kind: "nothing_scheduled" });
          return;
        }
        const { request: withoutPhones, optionalPhones } = extractOptional(text);
        // While a plan is open, "I can't do Saturdays" is about that plan's Saturday, not a standing preference.
        const scoped = open ? readConstraint(withoutPhones, { now: this.now(), timezone: this.timezone, window: planWindow(open) }) : null;
        const meaning = scoped?.windows.length
          ? ({ kind: "constraint", windows: scoped.windows } as const)
          : await this.brain.interpret(withoutPhones, { now: this.now(), timezone: this.timezone, window: open ? planWindow(open) : undefined });
        switch (meaning.kind) {
          case "preference":
            await this.savePreferences(groupId, sender, meaning.update);
            break;
          case "constraint":
            if (open) await this.applyConstraint(open, sender, meaning.windows);
            else await this.say(groupId, { kind: "nothing_scheduled" });
            break;
          case "request":
            if (open) {
              if (meaning.attendance) await this.applyAttendance(open, sender, meaning.attendance);
              if (meaning.roles.length || !meaning.attendance) await this.handleOpenMention(open, sender, text, meaning.roles);
            } else {
              await this.startPlan(msg, sender, meaning.request, meaning.roles, optionalPhones, meaning.attendance ?? EVERYONE);
            }
            break;
          case "attendance":
            if (open) await this.applyAttendance(open, sender, meaning.attendance);
            else await this.say(groupId, { kind: "nothing_scheduled" });
            break;
          case "roles":
          case "other":
            if (meaning.kind === "other" && (await this.handleClassifiedMention(open, sender, text, groupId))) break;
            // A bare name can answer "Which Sam do you mean?", so "other" goes to the open plan too.
            if (open) await this.handleOpenMention(open, sender, text, meaning.kind === "roles" ? meaning.roles : []);
            else await this.say(groupId, { kind: "parse_failed" });
            break;
        }
        return;
      }
      // Votes come by DM, so other group chatter is ignored. The organizer can still
      // pick in the group, which is where the options go if their DM failed.
      if (open?.status === "organizer_pick" && !msg.reaction) await this.handleOrganizerPick(open, sender, msg.text, false);
    });
  }

  // ───────────────────────────── DMs ─────────────────────────────────

  /**
   * A DM to the bot: a vote on the time it sent, or the organizer's pick. A reply
   * or reaction to one of the bot's DMs says exactly which plan and time it's about;
   * otherwise it's the one plan waiting on this person.
   */
  private async handleDirect(msg: InboundMessage): Promise<void> {
    const sender = await this.repo.upsertUserByAddress(msg.from);
    // Organizer commands are group actions: in a private chat they get pointed at the group.
    if (await this.isOrganizerCommand(msg, sender)) {
      await this.sayDirect(sender.address, { kind: "group_command_in_dm" });
      return;
    }
    const target = msg.reaction?.targetHandle ?? msg.replyToHandle;
    const linked = target ? await this.repo.getProposalMessage(target) : null;

    let plan: Plan | null = null;
    if (linked) {
      plan = await this.repo.getPlan(linked.planId);
    } else {
      const waiting = await this.plansWaitingOn(sender);
      if (waiting.length > 1) {
        if (!msg.reaction) await this.sayDirect(sender.address, { kind: "vote_which", activities: waiting.map(planLabel) });
        return;
      }
      plan = waiting[0] ?? null;
      if (!plan) {
        if (msg.reaction || !msg.text) return;
        // In a plan that's still waiting on calendars, or not in one at all.
        const inOne = (await this.openPlansFor(sender)).length > 0;
        await this.sayDirect(sender.address, { kind: inOne ? "nothing_to_vote" : "dm_help" });
        return;
      }
    }
    if (!plan) return;

    const planId = plan.id;
    await this.lock.run(plan.groupId, async () => {
      const current = await this.repo.getPlan(planId); // re-read inside the lock
      if (!current) return;
      if (current.status === "organizer_pick" && current.organizerId === sender.id && !msg.reaction) {
        await this.handleOrganizerPick(current, sender, msg.text, true);
        return;
      }
      if (current.status === "asking") {
        await this.handleFollowUp(current, sender, msg);
        return;
      }
      if (current.status !== "proposed") {
        await this.sayDirect(sender.address, { kind: "vote_closed", activity: planLabel(current) });
        return;
      }
      const slots = await this.repo.listSlots(current.id, current.round);
      if (linked && !slots.some((s) => s.id === linked.slotId)) {
        // A reaction or reply to a time from an earlier round.
        await this.sayDirect(sender.address, {
          kind: "vote_stale",
          activity: planLabel(current),
          slotLabel: this.slotLabel(slots[0], current),
        });
        return;
      }
      await this.handleVotes(current, sender, msg, slots);
    });
  }

  /**
   * "@coral nudge", "@coral need at least 3", "make it 3 hours" from the organizer of an open
   * plan, in a private chat. Those only work in the group, so this is answered there, not applied.
   */
  private async isOrganizerCommand(msg: InboundMessage, sender: User): Promise<boolean> {
    const text = msg.text.trim();
    if (!text) return false;
    const bare = normalizeMessage(stripMention(text));
    const command =
      isMentioned(text) ||
      NUDGE_COMMAND.test(bare) ||
      DURATION_CHANGE.test(bare) ||
      (parseAttendanceWithRules(text) !== null && stripAttendance(text).replace(/[\s,.!?]/g, "") === "");
    if (!command) return false;
    return (await this.openPlansFor(sender)).some((p) => p.organizerId === sender.id);
  }

  /** Open plans this person is in. */
  private async openPlansFor(user: User): Promise<Plan[]> {
    const plans: Plan[] = [];
    for (const plan of await this.repo.listOpenPlans()) {
      if ((await this.repo.listMembers(plan.id)).some((m) => m.userId === user.id)) plans.push(plan);
    }
    return plans;
  }

  /** Plans where a DM from this person means something now: a time to vote on, or a pick to make. */
  private async plansWaitingOn(user: User): Promise<Plan[]> {
    return (await this.openPlansFor(user)).filter(
      (p) =>
        p.status === "proposed" ||
        (p.status === "organizer_pick" && p.organizerId === user.id) ||
        // Asked for a better time, or the organizer deciding on a suggestion.
        // Every DM in a waiting plan goes to the follow-up handler, which decides what each sender can do.
        p.status === "asking",
    );
  }

  private async startPlan(
    msg: InboundMessage,
    organizer: User,
    request: ParsedRequest,
    statements: RoleStatement[],
    optionalPhones: Set<string>,
    attendance: Attendance,
  ): Promise<void> {
    const groupId = msg.groupId!;

    const addresses = new Set([msg.from, ...msg.participants]);
    if (msg.botAddress) addresses.delete(msg.botAddress);

    const plan = await this.repo.createPlan({
      groupId,
      groupName: msg.groupName ?? null,
      organizerId: organizer.id,
      status: "collecting",
      round: 1,
      request,
      rawRequest: msg.text,
      timezone: this.timezone,
      deadline: null,
      roundStartedAt: null,
      lockedSlotId: null,
      pendingRoles: [],
      constraints: [],
      followUp: null,
      attendance: clampAttendance(attendance, addresses.size),
      lastNudgedAt: null,
      durationChangedAt: null,
    });

    const unconnected: User[] = [];
    for (const address of addresses) {
      let user = await this.repo.upsertUserByAddress(address);
      // A name from the network fills a gap, but never replaces one the person told us.
      const networkName = msg.names?.[address];
      if (!user.name && networkName) user = await this.repo.upsertUserByAddress(address, { name: networkName });
      const headcountOnly = attendance.kind !== "everyone" && address !== msg.from;
      const named = address === msg.from || optionalPhones.has(localPart(address));
      const role: MemberRole = optionalPhones.has(localPart(address)) || headcountOnly ? "optional" : "essential";
      await this.repo.addMember(plan.id, user.id, role);
      if (named) await this.repo.updateMember(plan.id, user.id, { roleExplicit: true });
      if (this.calendarsEnabled && !(await this.repo.getCalendarConnection(user.id))) unconnected.push(user);
    }
    const roles = await this.applyRoles(plan, statements, organizer);
    // Under min or whoever, the attendance line says who has to come; listing headcounts as "optional" would read as a warning.
    const optional = plan.attendance.kind !== "everyone" ? [] : (await this.repo.listMembers(plan.id)).filter((m) => m.role === "optional");
    const optionalNames = (await Promise.all(optional.map((m) => this.repo.getUser(m.userId)))).flatMap((u) =>
      u ? [displayName(u)] : [],
    );

    await this.say(groupId, {
      kind: "ack",
      activity: request.activity,
      windowLabel: windowLabel(request.windowStart, request.windowEnd, this.timezone),
      unconnectedNames: unconnected.map(displayName),
      optionalNames,
    });
    if (plan.attendance.kind !== "everyone") {
      await this.say(groupId, {
        kind: "attendance_set",
        activity: request.activity,
        attendance: plan.attendance,
        capped: cappedAt(attendance, addresses.size),
      });
    }
    if (roles.question) await this.say(groupId, roles.question);

    // No length in the request: guess the activity's usual one and check it with the organizer.
    const askDuration = this.askDuration && !request.durationConfirmed;
    if (askDuration) {
      await this.say(groupId, {
        kind: "duration_check",
        organizerName: displayName(organizer),
        activity: request.activity,
        guessLabel: formatDuration(request.durationMinutes),
        reactions: this.capabilitiesOf(groupId).reactions,
      });
    }

    if (unconnected.length === 0 && !askDuration) {
      await this.proposeRound(plan, "confident");
      return;
    }
    // Give people a few minutes to connect calendars (and the organizer to answer);
    // the scheduler proposes with the guessed length if they don't.
    const unreachable: string[] = [];
    for (const user of unconnected) {
      const sent = await this.sayDirect(user.address, {
        kind: "connect_calendar",
        name: user.name,
        url: connectUrl(user.id),
        activity: request.activity,
      });
      if (!sent) unreachable.push(displayName(user));
    }
    if (unreachable.length) await this.say(groupId, { kind: "dm_failed", names: unreachable });
    await this.repo.updatePlan(plan.id, {
      deadline: new Date(this.now().getTime() + COLLECTING_GRACE_MS).toISOString(),
    });
  }

  // ──────────────────────────── duration ─────────────────────────────

  /** The bot asked the organizer how long it should take, and no time has gone out yet. */
  private awaitingDuration(plan: Plan): boolean {
    return this.askDuration && plan.status === "collecting" && !plan.request.durationConfirmed;
  }

  /**
   * The organizer's reply to the length question: "sounds good" or 👍 keeps the
   * guess, "3 hours" / "3" / "longer" changes it. Returns false when the message
   * isn't about the length, so it's handled as usual.
   */
  private async handleDurationAnswer(plan: Plan, msg: InboundMessage): Promise<boolean> {
    const current = plan.request.durationMinutes;
    if (msg.reaction) {
      const vote = parseVotes(msg)[0]?.vote;
      if (vote === "yes") {
        await this.applyDuration(plan, current);
        return true;
      }
      if (vote === "no") {
        await this.say(plan.groupId, { kind: "duration_unclear", activity: plan.request.activity, guessLabel: formatDuration(current) });
        return true;
      }
      return false;
    }
    const text = isMentioned(msg.text) ? stripMention(msg.text) : msg.text;
    const reply = parseDurationReply(text, current);
    if (!reply) return false;
    await this.applyDuration(plan, reply.kind === "set" ? reply.minutes : current);
    return true;
  }

  /** Saves the confirmed length, and proposes now unless calendars are still being connected. */
  private async applyDuration(plan: Plan, minutes: number): Promise<void> {
    const old = plan.request.durationMinutes;
    const request: ParsedRequest = { ...plan.request, durationMinutes: minutes, durationConfirmed: true };
    // "Dinner at 8" covered 8 until the guessed end; move the end with the new length.
    const { preferredStartHour: from, preferredEndHour: to } = request;
    if (request.timeRequested && from !== null && to !== null && Math.abs((to - from) * 60 - old) < 1) {
      request.preferredEndHour = from + minutes / 60;
    }
    await this.repo.updatePlan(plan.id, { request });
    await this.say(plan.groupId, {
      kind: "duration_set",
      activity: request.activity,
      label: formatDuration(minutes),
      changed: minutes !== old,
      replaced: false,
    });
    if (await this.calendarsSettled(plan)) await this.proposeRound({ ...plan, request }, "confident");
  }

  /** Nobody in the plan still has a calendar to connect. */
  private async calendarsSettled(plan: Plan): Promise<boolean> {
    if (!this.calendarsEnabled) return true;
    for (const m of await this.repo.listMembers(plan.id)) {
      if (!(await this.repo.getCalendarConnection(m.userId))) return false;
    }
    return true;
  }

  // ───────────────────────────── roles ───────────────────────────────

  /**
   * Applies "Sam is optional"-style statements to plan members by name. Names
   * that don't match exactly one member are kept as pending and asked about
   * once, in a single question.
   */
  private async applyRoles(plan: Plan, statements: RoleStatement[], sender: User) {
    const changes: { name: string; role: MemberRole }[] = [];
    if (statements.length === 0) return { changes, question: null };
    const members = await this.repo.listMembers(plan.id);
    const people = (await Promise.all(members.map((m) => this.repo.getUser(m.userId)))).flatMap((u) => (u ? [u] : []));
    let pending = [...plan.pendingRoles];
    const unknown: string[] = [];
    const ambiguous: { name: string; options: string[] }[] = [];

    for (const { names, role } of statements) {
      for (const name of names) {
        const found = isSelf(name) ? { kind: "match" as const, user: sender } : resolveName(name, people);
        if (found.kind === "match") {
          // Someone added to the chat after the plan started isn't a member yet.
          if (isSelf(name)) await this.repo.addMember(plan.id, sender.id, role);
          await this.repo.updateMember(plan.id, found.user.id, { role, roleExplicit: true });
          changes.push({ name: displayName(found.user), role });
          pending = pending.filter((p) => !p.candidates.includes(found.user.id) && !sameName(p.name, name));
          continue;
        }
        const asked = pending.find((p) => sameName(p.name, name));
        if (asked) {
          asked.role = role; // already asked once; just keep the latest wish
          continue;
        }
        const options = found.kind === "ambiguous" ? found.options : [];
        pending.push({ name, role, candidates: options.map((u) => u.id) });
        if (options.length) ambiguous.push({ name: titleCase(name), options: options.map(displayName) });
        else unknown.push(titleCase(name));
      }
    }
    await this.repo.updatePlan(plan.id, { pendingRoles: pending });
    const question: BotMessage | null =
      unknown.length || ambiguous.length ? { kind: "role_question", unknown, ambiguous } : null;
    return { changes, question };
  }

  /** An @mention while a plan is open: a role change from the organizer, or a polite "busy". */
  private async handleOpenMention(plan: Plan, sender: User, text: string, parsed: RoleStatement[]): Promise<void> {
    let statements = parsed;
    // A bare name ("@coral Sam Patel") answers "Which Sam do you mean?"
    if (statements.length === 0 && sender.id === plan.organizerId) {
      const answer = await this.answerAmbiguous(plan, text);
      if (answer) statements = [answer];
    }
    if (statements.length === 0) {
      // Still waiting on the length: say again what's needed rather than "busy".
      if (sender.id === plan.organizerId && this.awaitingDuration(plan)) {
        await this.say(plan.groupId, {
          kind: "duration_unclear",
          activity: plan.request.activity,
          guessLabel: formatDuration(plan.request.durationMinutes),
        });
        return;
      }
      await this.say(plan.groupId, { kind: "already_open", activity: plan.request.activity });
      return;
    }
    // Anyone can make themselves optional; everything else is the organizer's call.
    const selfOptional = statements.every((s) => s.role === "optional" && s.names.every(isSelf));
    if (sender.id !== plan.organizerId && !selfOptional) {
      const organizer = await this.repo.getUser(plan.organizerId);
      await this.say(plan.groupId, { kind: "organizer_only", organizerName: organizer ? displayName(organizer) : "the organizer" });
      return;
    }
    const { changes, question } = await this.applyRoles(plan, statements, sender);
    if (changes.length) await this.say(plan.groupId, { kind: "roles_set", changes });
    if (question) await this.say(plan.groupId, question);
    // Fewer required people can settle the current round.
    if (changes.length && plan.status === "proposed") await this.advance(plan, false);
  }

  private async answerAmbiguous(plan: Plan, text: string): Promise<RoleStatement | null> {
    for (const p of plan.pendingRoles.filter((p) => p.candidates.length > 1)) {
      const options = (await Promise.all(p.candidates.map((id) => this.repo.getUser(id)))).flatMap((u) => (u ? [u] : []));
      if (resolveName(text, options).kind === "match") return { names: [text], role: p.role };
    }
    return null;
  }

  /** "@coral I'm Sam": remember the name, and apply a role that was waiting on it. */
  private async saveName(groupId: string, sender: User, name: string, open: Plan | null): Promise<void> {
    const user = await this.repo.upsertUserByAddress(sender.address, { name });
    const isMember = open !== null && (await this.repo.listMembers(open.id)).some((m) => m.userId === user.id);
    const waiting = isMember
      ? open.pendingRoles.find((p) => p.candidates.length === 0 && resolveName(p.name, [user]).kind === "match")
      : undefined;
    if (!open || !waiting) {
      await this.say(groupId, { kind: "name_saved", name, role: null, activity: null });
      return;
    }
    await this.repo.updateMember(open.id, user.id, { role: waiting.role, roleExplicit: true });
    await this.repo.updatePlan(open.id, { pendingRoles: open.pendingRoles.filter((p) => p !== waiting) });
    await this.say(groupId, { kind: "name_saved", name, role: waiting.role, activity: open.request.activity });
    if (open.status === "proposed") await this.advance(open, false);
  }

  // ─────────────────────────── preferences ───────────────────────────

  /** "@coral I don't do mornings": merge into what they saved before and confirm in one line. */
  private async savePreferences(groupId: string, sender: User, update: PreferenceUpdate): Promise<void> {
    const merged = mergePreferences(await this.repo.getPreferences(sender.id), update);
    await this.repo.savePreferences(sender.id, merged);
    await this.say(groupId, { kind: "preferences_saved", name: displayName(sender), summary: describeUpdate(update) });
  }

  /**
   * "I can't do this Saturday" while a plan is open: a "no" from the sender on
   * every current option in those windows. Plan-scoped only, never saved.
   */
  private async applyConstraint(plan: Plan, sender: User, windows: { start: string; end: string }[]): Promise<void> {
    const slots = plan.status === "proposed" ? await this.repo.listSlots(plan.id, plan.round) : [];
    const hit = slots.filter((s) => windows.some((w) => s.start < w.end && w.start < s.end));
    if (hit.length) {
      const member = (await this.repo.listMembers(plan.id)).find((m) => m.userId === sender.id);
      if (!member) await this.repo.addMember(plan.id, sender.id, "optional");
      else if (member.timedOut) await this.repo.updateMember(plan.id, sender.id, { timedOut: false });
      for (const slot of hit) await this.repo.recordVote(plan.id, slot.id, sender.id, "no");
      const optionalMember = (await this.repo.listMembers(plan.id)).find((m) => m.userId === sender.id);
      if (plan.attendance.kind === "whoever" && optionalMember?.role === "optional") {
        await this.repo.updateMember(plan.id, sender.id, { timedOut: true });
      }
    }
    // Kept for every later round, not just this one. Only members' constraints count.
    await this.saveConstraints(plan.id, sender, windows);
    await this.say(plan.groupId, {
      kind: "constraint_noted",
      name: displayName(sender),
      optionNumbers: hit.map((s) => s.optionNumber),
    });
    // Saved above. A constraint's "no" moves on at once; it doesn't ask for a better time.
    if (hit.length) await this.advance(plan, false, false);
  }

  // ───────────────────────────── rounds ──────────────────────────────

  /**
   * Picks and DMs the next time. `accepted` is a suggested time the organizer said
   * yes to: the search tries that window first, then the plan's usual one.
   */
  private async proposeRound(
    plan: Plan,
    reason: "confident" | "after_no" | "length_changed",
    accepted: TimeWindow | null = null,
  ): Promise<void> {
    const now = this.now();
    const members = await this.repo.listMembers(plan.id);
    const roles = new Map(members.map((m) => [m.userId, m.role]));
    // Calendars are read over the plan's window and the accepted one, so both are covered.
    const span = [
      [plan.request.windowStart, plan.request.windowEnd],
      ...(accepted ? [[accepted.start, accepted.end]] : []),
    ];
    const availability = await this.loadAvailability(
      this.repo,
      members.map((m) => m.userId),
      new Date(Math.min(...span.map(([s]) => Date.parse(s)))),
      new Date(Math.max(...span.map(([, e]) => Date.parse(e)))),
    );
    // Times people said they can't make count as busy for the rest of the plan.
    for (const c of plan.constraints) {
      const busy = availability.get(c.userId) ?? [];
      availability.set(c.userId, [...busy, { start: new Date(c.start), end: new Date(c.end) }]);
    }

    // Never offer a time twice: each round moves on to the next-best one.
    const previous = await this.repo.listSlots(plan.id);
    const preferences = new Map<string, Preferences>();
    for (const m of members) {
      const prefs = await this.repo.getPreferences(m.userId);
      if (prefs) preferences.set(m.userId, prefs);
    }
    const rank = (request: ParsedRequest) =>
      scoreSlots({
        request,
        timezone: plan.timezone,
        availability,
        roles,
        exclude: previous.map((s) => ({ start: new Date(s.start), end: new Date(s.end) })),
        notBefore: now,
        preferences,
      });
    const narrowed = accepted ? rank(withWindow(plan.request, accepted)) : [];
    const ranked = narrowed.length ? narrowed : rank(plan.request);

    if (ranked.length === 0) {
      if (previous.length) await this.startOrganizerPick(plan);
      else await this.fail(plan);
      return;
    }

    // One time per round: the best one not offered before.
    const best = ranked[0];
    // Never inside quiet hours: the deadline moves to 8 AM, or 10 PM, so people can answer.
    const deadline = deadlineOutsideQuiet(computeDeadline(now, best.start), best.start, now, plan.timezone);

    const slots = await this.repo.addSlots([
      {
        planId: plan.id,
        round: plan.round,
        optionNumber: 1,
        start: best.start.toISOString(),
        end: best.end.toISOString(),
        score: best.score,
      },
    ]);
    await this.repo.updatePlan(plan.id, {
      status: "proposed",
      deadline: deadline.toISOString(),
      roundStartedAt: now.toISOString(),
    });
    for (const m of members) await this.repo.updateMember(plan.id, m.userId, { remindersSent: 0 });

    await this.sendTime(plan, slots[0], members, deadline, reason);
  }

  /**
   * DMs the round's time to every member, each in their own conversation with the
   * bot. Each DM is linked to the time, so a reaction or reply to it is a vote on it.
   * Someone who can't be DMed can't vote, so they stop holding up the plan.
   */
  private async sendTime(
    plan: Plan,
    slot: CandidateSlot,
    members: PlanMember[],
    deadline: Date,
    reason: "confident" | "after_no" | "length_changed",
  ): Promise<void> {
    const organizer = await this.repo.getUser(plan.organizerId);
    const unreachable: string[] = [];
    for (const m of members) {
      const user = await this.repo.getUser(m.userId);
      if (!user) continue;
      const sent = await this.sayDirect(user.address, {
        kind: "proposal",
        name: user.name,
        organizerName: user.id === plan.organizerId || !organizer ? null : displayName(organizer),
        activity: plan.request.activity,
        groupName: plan.groupName,
        round: plan.round,
        slotLabel: this.slotLabel(slot, plan),
        deadlineLabel: formatDeadline(deadline, plan.timezone),
        reactions: this.capabilitiesOf(plan.groupId).reactions,
        reason,
      });
      if (sent?.messageHandle) await this.repo.linkProposalMessage(sent.messageHandle, plan.id, slot.id);
      if (sent) continue;
      unreachable.push(displayName(user));
      if (!m.timedOut) await this.repo.updateMember(plan.id, m.userId, { timedOut: true });
    }
    // Said once, when it first happens; later rounds just keep skipping them.
    if (unreachable.length && plan.round === 1) await this.say(plan.groupId, { kind: "dm_unreachable", names: unreachable });
  }

  private async handleVotes(plan: Plan, voter: User, msg: InboundMessage, slots: CandidateSlot[]): Promise<void> {
    if (!msg.reaction && isMuteRequest(msg.text)) {
      await this.muteReminders(plan, voter);
      return;
    }
    const votes = parseVotes(msg);
    let member = (await this.repo.listMembers(plan.id)).find((m) => m.userId === voter.id);
    // Someone added to the chat after the plan started still gets a say, without blocking quorum.
    member ??= await this.repo.addMember(plan.id, voter.id, "optional");

    let recorded: { vote: Vote; slot: CandidateSlot } | null = null;
    for (const vote of votes) {
      for (const slot of await this.resolveSlots(vote, slots, msg)) {
        await this.repo.recordVote(plan.id, slot.id, voter.id, vote.vote);
        recorded = { vote: vote.vote, slot };
      }
    }
    if (!recorded && !msg.reaction && (await this.readDmAsVote(plan, voter, msg, slots))) return;
    if (!recorded) {
      // A reaction that isn't a vote (a laugh) needs no answer; unclear text does.
      if (!msg.reaction && (await this.handleClassifiedDm(plan, voter, msg, slots))) return;
      if (!msg.reaction) {
        await this.sayDirect(voter.address, {
          kind: "vote_unclear",
          activity: plan.request.activity,
          slotLabel: this.slotLabel(slots[0], plan),
          reactions: this.capabilitiesOf(plan.groupId).reactions,
        });
      }
      return;
    }
    if (member.timedOut) await this.repo.updateMember(plan.id, voter.id, { timedOut: false });
    // "whoever can make it": an optional person who says no is out, with no follow-up and no new round.
    if (recorded.vote === "no" && plan.attendance.kind === "whoever" && member.role === "optional") {
      await this.repo.updateMember(plan.id, voter.id, { timedOut: true });
    }
    // A reaction shows on the message itself; a typed answer gets a short confirmation.
    if (!msg.reaction) {
      await this.sayDirect(voter.address, {
        kind: "vote_noted",
        activity: plan.request.activity,
        slotLabel: this.slotLabel(recorded.slot, plan),
        vote: recorded.vote,
      });
    }
    await this.advance(plan, false);
  }

  private async resolveSlots(vote: ParsedVote, slots: CandidateSlot[], msg: InboundMessage) {
    if (vote.allOptions) return slots;
    if (vote.targetHandle) {
      const linked = await this.repo.getProposalMessage(vote.targetHandle);
      const slot = linked && slots.find((s) => s.id === linked.slotId);
      if (slot) return [slot];
    }
    if (vote.optionNumber !== null) return slots.filter((s) => s.optionNumber === vote.optionNumber);
    if (msg.replyToHandle) {
      const linked = await this.repo.getProposalMessage(msg.replyToHandle);
      const slot = linked && slots.find((s) => s.id === linked.slotId);
      if (slot) return [slot];
    }
    // There's one time per round, so a bare "yes" is about it.
    return slots.length === 1 ? slots : [];
  }

  /** Re-evaluates the current round and acts on the outcome. */
  private async advance(plan: Plan, deadlinePassed: boolean, askFollowUp = true): Promise<void> {
    const [slots, responses, members] = await Promise.all([
      this.repo.listSlots(plan.id, plan.round),
      this.repo.listResponses(plan.id),
      this.repo.listMembers(plan.id),
    ]);
    const outcome = evaluateRound({ slots, responses, members, deadlinePassed, attendance: plan.attendance });

    switch (outcome.type) {
      case "wait":
        return;
      case "lock":
        await this.lockIn(plan, outcome.slotId);
        return;
      case "next_round": {
        // An essential "no" first gets a chance to suggest a better time (not at a deadline).
        const asked = deadlinePassed || !askFollowUp ? [] : essentialNos(slots, responses, members, plan.attendance);
        if (asked.length && this.followUpWaitMs > 0) {
          await this.startFollowUp(plan, asked);
          return;
        }
        // The next-best time, or the organizer's choice once none are left.
        await this.endFollowUp(plan, null);
        return;
      }
    }
  }

  private async lockIn(plan: Plan, slotId: string): Promise<void> {
    const slot = (await this.repo.listSlots(plan.id)).find((s) => s.id === slotId)!;
    const [responses, members] = await Promise.all([
      this.repo.listResponses(plan.id),
      this.repo.listMembers(plan.id),
    ]);
    await this.repo.updatePlan(plan.id, { status: "locked", lockedSlotId: slotId, deadline: null });

    const slotVotes = responses.filter((r) => r.slotId === slotId);
    const names = async (ids: string[]) =>
      (await Promise.all(ids.map((id) => this.repo.getUser(id)))).flatMap((u) => (u ? [displayName(u)] : []));
    const maybeIds = slotVotes.filter((r) => r.vote === "maybe").map((r) => r.userId);
    // "Didn't hear from" means no vote on any option that round, not just this one.
    const roundSlotIds = new Set((await this.repo.listSlots(plan.id, slot.round)).map((s) => s.id));
    const missing = members.filter((m) => !responses.some((r) => r.userId === m.userId && roundSlotIds.has(r.slotId)));

    const label = this.slotLabel(slot, plan);
    await this.say(plan.groupId, {
      kind: "locked",
      activity: plan.request.activity,
      slotLabel: label,
      maybeNames: await names(maybeIds),
      missingNames: await names(missing.map((m) => m.userId)),
    });
    // People we decided without get a direct heads-up.
    await this.notifyTimedOut(plan, members, label);
  }

  private async startOrganizerPick(plan: Plan): Promise<void> {
    const [slots, responses, members] = await Promise.all([
      this.repo.listSlots(plan.id),
      this.repo.listResponses(plan.id),
      this.repo.listMembers(plan.id),
    ]);
    const options = bestPartialOptions(slots, responses, members);
    if (options.length === 0) {
      await this.fail(plan);
      return;
    }
    await this.repo.updatePlan(plan.id, { status: "organizer_pick", deadline: null });
    const pick: BotMessage = {
      kind: "organizer_pick",
      activity: plan.request.activity,
      options: options.map((t, i) => ({
        optionNumber: i + 1,
        label: this.slotLabel(t.slot, plan),
        yes: t.yes,
        maybe: t.maybe,
      })),
    };
    // The organizer chooses in their DM. If that fails, the options go to the group.
    const organizer = await this.repo.getUser(plan.organizerId);
    if (organizer && (await this.sayDirect(organizer.address, pick))) {
      await this.say(plan.groupId, { kind: "organizer_picking", activity: plan.request.activity, organizerName: displayName(organizer) });
    } else {
      await this.say(plan.groupId, pick);
    }
  }

  /** The organizer's number, in their DM or (as a fallback) the group. */
  private async handleOrganizerPick(plan: Plan, sender: User, text: string, inDm: boolean): Promise<void> {
    if (sender.id !== plan.organizerId) return;
    const [slots, responses, members] = await Promise.all([
      this.repo.listSlots(plan.id),
      this.repo.listResponses(plan.id),
      this.repo.listMembers(plan.id),
    ]);
    const options = bestPartialOptions(slots, responses, members);
    const choice = /^\s*(\d)\s*$/.exec(text);
    const picked = choice ? options[Number(choice[1]) - 1] : undefined;
    if (picked) await this.lockIn(plan, picked.slot.id);
    // In the group, other chatter is just chatter; in a DM, the organizer is told what to send.
    else if (inDm) await this.sayDirect(sender.address, { kind: "pick_invalid", activity: plan.request.activity, optionCount: options.length });
  }

  // ─────────────────────────── follow-up ───────────────────────────

  /**
   * After an essential "no", ask the people who said no for a better time before
   * moving on. The group hears nothing until the next round goes out.
   */
  private async startFollowUp(plan: Plan, askedIds: string[]): Promise<void> {
    const deadline = new Date(this.now().getTime() + this.followUpWaitMs);
    await this.repo.updatePlan(plan.id, {
      status: "asking",
      deadline: deadline.toISOString(),
      followUp: { askedIds, pendingIds: askedIds, suggestion: null, accepted: null, resumeDeadline: null },
    });
    for (const id of askedIds) {
      const user = await this.repo.getUser(id);
      if (user) await this.sayDirect(user.address, { kind: "follow_up_ask" });
    }
  }

  /**
   * A reply to "is there a better time?": a constraint is saved for the plan, a
   * suggested time goes to the organizer to decide, anything else moves on. Also
   * the organizer's yes or no on a suggestion.
   */
  private async handleFollowUp(plan: Plan, sender: User, msg: InboundMessage): Promise<void> {
    const follow = plan.followUp;
    if (!follow) return;
    const organizer = await this.repo.getUser(plan.organizerId);
    const organizerName = organizer ? displayName(organizer) : "the organizer";

    if (sender.id === plan.organizerId && follow.suggestion) {
      const answer = parseVotes(msg)[0]?.vote;
      if (answer === "yes") {
        const window = follow.suggestion;
        if (organizer) {
          await this.sayDirect(organizer.address, {
            kind: "follow_up_accepted",
            activity: plan.request.activity,
            label: this.describeWindow(window, plan.timezone),
          });
        }
        await this.endFollowUp(plan, window);
      } else if (answer === "no") {
        await (follow.resumeDeadline ? this.resumeRound(plan) : this.endFollowUp(plan, null));
      }
      return;
    }

    if (follow.resumeDeadline && sender.id !== plan.organizerId) {
      // The round is still open while the organizer decides, so votes still count.
      await this.handleVotes(plan, sender, msg, await this.repo.listSlots(plan.id, plan.round));
      return;
    }
    if (!follow.askedIds.includes(sender.id)) {
      // Another essential member who says no while we wait gets the same question.
      const member = (await this.repo.listMembers(plan.id)).find((m) => m.userId === sender.id);
      const [slot] = await this.repo.listSlots(plan.id, plan.round);
      if (member?.role === "essential" && slot && parseVotes(msg)[0]?.vote === "no") {
        await this.repo.recordVote(plan.id, slot.id, sender.id, "no");
        await this.repo.updatePlan(plan.id, {
          followUp: {
            ...follow,
            askedIds: [...follow.askedIds, sender.id],
            pendingIds: [...follow.pendingIds, sender.id],
          },
        });
        await this.sayDirect(sender.address, { kind: "follow_up_ask" });
        return;
      }
      await this.sayDirect(sender.address, { kind: "nothing_to_vote" });
      return;
    }
    if (msg.reaction || !msg.text.trim()) return;
    if (!follow.pendingIds.includes(sender.id)) {
      // Already answered: a suggestion may still be with the organizer.
      await this.sayDirect(
        sender.address,
        follow.suggestion ? { kind: "follow_up_waiting", organizerName } : { kind: "nothing_to_vote" },
      );
      return;
    }
    if (follow.suggestion) {
      await this.sayDirect(sender.address, { kind: "follow_up_waiting", organizerName });
      await this.finishReply(plan.id, sender.id);
      return;
    }

    const meaning = await this.brain.interpret(msg.text, {
      now: this.now(),
      timezone: this.timezone,
      window: planWindow(plan),
    });
    if (meaning.kind === "constraint") {
      await this.saveConstraints(plan.id, sender, meaning.windows);
      await this.sayDirect(sender.address, {
        kind: "follow_up_constraint",
        label: windowsLabel(meaning.windows, plan.timezone),
      });
      await this.finishReply(plan.id, sender.id);
      return;
    }
    if (meaning.kind === "request") {
      const r = meaning.request;
      const suggestion = {
        start: r.windowStart,
        end: r.windowEnd,
        from: r.timeRequested ? r.preferredStartHour : null,
        to: r.timeRequested ? r.preferredEndHour : null,
        suggestedBy: displayName(sender),
      };
      // The organizer decides, even outside the plan's window. If they can't be reached, the usual times go on.
      const told = organizer
        ? await this.sayDirect(organizer.address, {
            kind: "follow_up_suggest",
            activity: plan.request.activity,
            suggestedBy: suggestion.suggestedBy,
            label: this.describeWindow(suggestion, plan.timezone),
          })
        : null;
      if (!told) {
        await this.finishReply(plan.id, sender.id);
        return;
      }
      await this.repo.updatePlan(plan.id, { followUp: { ...follow, suggestion } });
      await this.finishReply(plan.id, sender.id);
      await this.sayDirect(sender.address, { kind: "follow_up_passed", organizerName });
      return;
    }
    // Nothing usable ("no idea", "whatever"): only this person's part is finished.
    await this.finishReply(plan.id, sender.id);
  }

  /**
   * Marks one person's reply done. The step moves on once everyone asked has
   * replied and no suggestion is waiting on the organizer.
   */
  private async finishReply(planId: string, userId: string): Promise<void> {
    const plan = await this.repo.getPlan(planId);
    if (!plan?.followUp) return;
    const follow = { ...plan.followUp, pendingIds: plan.followUp.pendingIds.filter((id) => id !== userId) };
    if (follow.pendingIds.length === 0 && !follow.suggestion) {
      await this.endFollowUp(plan, null);
      return;
    }
    await this.repo.updatePlan(planId, { followUp: follow });
  }

  /**
   * "@coral whoever's free" or "need at least 3", while a plan is open. The organizer's
   * call, confirmed in one line. A lower bar can lock the current time now.
   */
  private async applyAttendance(plan: Plan, sender: User, attendance: Attendance): Promise<void> {
    if (sender.id !== plan.organizerId) {
      const organizer = await this.repo.getUser(plan.organizerId);
      await this.say(plan.groupId, { kind: "attendance_organizer_only", organizerName: organizer ? displayName(organizer) : "the organizer" });
      return;
    }
    const members = await this.repo.listMembers(plan.id);
    const set = clampAttendance(attendance, members.length);
    // Everyone nobody named gets the mode's default: required under "everyone", a headcount otherwise.
    for (const m of members) {
      if (m.userId === plan.organizerId || m.roleExplicit) continue;
      const role: MemberRole = set.kind === "everyone" ? "essential" : "optional";
      if (m.role !== role) await this.repo.updateMember(plan.id, m.userId, { role });
    }
    await this.repo.updatePlan(plan.id, { attendance: set });
    await this.say(plan.groupId, {
      kind: "attendance_set",
      activity: plan.request.activity,
      attendance: set,
      capped: cappedAt(attendance, members.length),
    });
    if (plan.status === "proposed") await this.advance({ ...plan, attendance: set }, false);
  }

  /** Whether this person is in the plan (so may change its length). */
  private async isMember(plan: Plan, user: User): Promise<boolean> {
    return (await this.repo.listMembers(plan.id)).some((m) => m.userId === user.id);
  }

  /** "I'm back" in a DM: reminders for this plan are on again. */
  private async unmuteReminders(plan: Plan, voter: User): Promise<void> {
    const member = (await this.repo.listMembers(plan.id)).find((m) => m.userId === voter.id);
    if (!member) {
      await this.sayDirect(voter.address, { kind: "nothing_to_vote" });
      return;
    }
    await this.repo.updateMember(plan.id, voter.id, { muted: false });
    await this.sayDirect(voter.address, { kind: "nudge_unmute_ack" });
    const organizer = await this.repo.getUser(plan.organizerId);
    if (voter.id !== plan.organizerId && organizer) {
      await this.sayDirect(organizer.address, { kind: "nudge_unmuted_notice", name: displayName(voter) });
    }
  }

  /**
   * A DM the rules couldn't read as a vote or a suggestion: the classifier (rules, then one
   * Claude call with a key) decides what it is. Returns false when it still isn't clear.
   */
  private async handleClassifiedDm(plan: Plan, voter: User, msg: InboundMessage, slots: CandidateSlot[]): Promise<boolean> {
    const c = await this.brain.classify(msg.text, { now: this.now(), timezone: this.timezone, window: planWindow(plan) });
    if (!c) return false;
    const slot = slots[0];
    switch (c.kind) {
      case "acknowledgement":
        await this.sayDirect(voter.address, { kind: "acknowledgement" });
        return true;
      case "mute":
        await this.muteReminders(plan, voter);
        return true;
      case "unmute":
        await this.unmuteReminders(plan, voter);
        return true;
      case "vote": {
        if (!c.vote || !slot) return false;
        await this.repo.recordVote(plan.id, slot.id, voter.id, c.vote);
        if (c.windows?.length) await this.saveConstraints(plan.id, voter, c.windows);
        await this.sayDirect(voter.address, { kind: "vote_noted", activity: plan.request.activity, slotLabel: this.slotLabel(slot, plan), vote: c.vote });
        await this.advance(plan, false, !c.windows?.length);
        return true;
      }
      case "constraint":
        if (!c.windows?.length) return false;
        await this.saveConstraints(plan.id, voter, c.windows);
        await this.sayDirect(voter.address, { kind: "follow_up_constraint", label: windowsLabel(c.windows, plan.timezone) });
        return true;
      case "suggested_time": {
        const w = c.windows?.[0];
        if (!w) return false;
        return this.suggestWhileOpen(plan, voter, { start: w.start, end: w.end, from: null, to: null });
      }
      case "duration_change": {
        const set = c.durationText ? parseDurationReply(c.durationText, plan.request.durationMinutes) : null;
        if (set?.kind !== "set") return false;
        await this.changeDuration(plan, voter, set.minutes);
        return true;
      }
      case "attendance_change":
        if (!c.attendance) return false;
        await this.applyAttendance(plan, voter, c.attendance);
        return true;
      default:
        return false;
    }
  }

  /**
   * A group mention the rules didn't read as a request: mute, unmute, a length or
   * attendance change, a constraint, or a nudge, from anyone in the open plan.
   */
  private async handleClassifiedMention(open: Plan | null, sender: User, text: string, groupId: string): Promise<boolean> {
    const c = await this.brain.classify(text, { now: this.now(), timezone: this.timezone, window: open ? planWindow(open) : undefined });
    if (!c) return false;
    const planKinds = ["mute", "unmute", "duration_change", "attendance_change", "constraint", "nudge"];
    if (!planKinds.includes(c.kind)) return false;
    if (!open) {
      await this.say(groupId, { kind: "nothing_scheduled" });
      return true;
    }
    if (c.kind === "attendance_change" && c.attendance) {
      await this.applyAttendance(open, sender, c.attendance);
      return true;
    }
    if (c.kind === "nudge") {
      await this.handleNudge(open, sender);
      return true;
    }
    if (!(await this.isMember(open, sender))) return false;
    if (c.kind === "mute") await this.muteReminders(open, sender);
    else if (c.kind === "unmute") await this.unmuteReminders(open, sender);
    else if (c.kind === "constraint" && c.windows?.length) await this.applyConstraint(open, sender, c.windows);
    else if (c.kind === "duration_change" && c.durationText) {
      const set = parseDurationReply(c.durationText, open.request.durationMinutes);
      if (set?.kind !== "set") return false;
      await this.changeDuration(open, sender, set.minutes);
    } else return false;
    return true;
  }

  /**
   * "stop" in a DM: no more reminders for this plan. The person still counts and
   * hears the outcome. The organizer hears about it, unless they're the one who muted.
   */
  private async muteReminders(plan: Plan, voter: User): Promise<void> {
    const member = (await this.repo.listMembers(plan.id)).find((m) => m.userId === voter.id);
    if (!member) {
      await this.sayDirect(voter.address, { kind: "nothing_to_vote" });
      return;
    }
    await this.repo.updateMember(plan.id, voter.id, { muted: true });
    const organizer = await this.repo.getUser(plan.organizerId);
    const isOrganizer = voter.id === plan.organizerId;
    await this.sayDirect(voter.address, {
      kind: "nudge_stop_ack",
      organizerName: !isOrganizer && organizer ? displayName(organizer) : null,
    });
    if (!isOrganizer && organizer) {
      await this.sayDirect(organizer.address, { kind: "nudge_muted_notice", name: displayName(voter) });
    }
  }

  /**
   * A DM that isn't a plain vote, with "stop" optionally in front ("stop, Friday works").
   * - A time that works and overlaps this round's time is a yes.
   * - A "can't" is a constraint: saved for the plan. With a "no" (or a "no" at the start, as in
   *   "no, I can't do Saturdays"), it's also a no on this round, which ends it.
   * - A time that doesn't overlap this round is a suggestion: the organizer decides yes or no,
   *   and the round stays open while they do.
   * Returns false for anything else.
   */
  private async readDmAsVote(plan: Plan, voter: User, msg: InboundMessage, slots: CandidateSlot[]): Promise<boolean> {
    const slot = slots[0];
    if (!slot) return false;
    const text = msg.text.replace(/^stop[,.!]?\s+/i, "").trim();
    // Inside a plan, "I can't do Saturdays" is about this plan's Saturday, not a standing preference.
    const scoped = readConstraint(text, { now: this.now(), timezone: this.timezone, window: planWindow(plan) });
    const meaning = scoped.windows.length
      ? ({ kind: "constraint", windows: scoped.windows } as const)
      : await this.brain.interpret(text, { now: this.now(), timezone: this.timezone, window: planWindow(plan) });
    const overlaps = (start: string, end: string) => Date.parse(start) < Date.parse(slot.end) && Date.parse(slot.start) < Date.parse(end);
    const saysNo = /^\s*(no|nope|nah)\b/i.test(text);

    if (meaning.kind === "request" && overlaps(meaning.request.windowStart, meaning.request.windowEnd)) {
      if (!/\b(works|good|fine|yes|sounds good|i'm in|im in|down)\b/i.test(text)) return false;
      await this.repo.recordVote(plan.id, slot.id, voter.id, "yes");
      await this.sayDirect(voter.address, { kind: "vote_noted", activity: plan.request.activity, slotLabel: this.slotLabel(slot, plan), vote: "yes" });
      await this.advance(plan, false);
      return true;
    }
    if (meaning.kind === "request") {
      return this.suggestWhileOpen(plan, voter, {
        start: meaning.request.windowStart,
        end: meaning.request.windowEnd,
        from: meaning.request.timeRequested ? meaning.request.preferredStartHour : null,
        to: meaning.request.timeRequested ? meaning.request.preferredEndHour : null,
      });
    }
    if (meaning.kind === "constraint") {
      await this.saveConstraints(plan.id, voter, meaning.windows);
      const hit = meaning.windows.some((w) => overlaps(w.start, w.end));
      if (!hit && !saysNo) {
        await this.sayDirect(voter.address, { kind: "follow_up_constraint", label: windowsLabel(meaning.windows, plan.timezone) });
        return true;
      }
      await this.repo.recordVote(plan.id, slot.id, voter.id, "no");
      await this.sayDirect(voter.address, { kind: "vote_noted", activity: plan.request.activity, slotLabel: this.slotLabel(slot, plan), vote: "no" });
      await this.advance(plan, false, false);
      return true;
    }
    return false;
  }

  /**
   * A time someone volunteers while the round is open. The organizer decides. Meanwhile the
   * round's time stays open for votes; a yes from the organizer moves to the suggested time,
   * a no (or no answer) goes back to the round as it was.
   */
  private async suggestWhileOpen(plan: Plan, voter: User, window: { start: string; end: string; from: number | null; to: number | null }): Promise<boolean> {
    const suggestion = { ...window, suggestedBy: displayName(voter) };
    const organizer = await this.repo.getUser(plan.organizerId);
    const told = organizer
      ? await this.sayDirect(organizer.address, {
          kind: "follow_up_suggest",
          activity: plan.request.activity,
          suggestedBy: suggestion.suggestedBy,
          label: this.describeWindow(suggestion, plan.timezone),
        })
      : null;
    if (!told) return false;
    await this.repo.updatePlan(plan.id, {
      status: "asking",
      deadline: new Date(this.now().getTime() + SUGGESTION_WAIT_MS).toISOString(),
      followUp: { askedIds: [], pendingIds: [], suggestion, accepted: null, resumeDeadline: plan.deadline },
    });
    await this.sayDirect(voter.address, { kind: "follow_up_passed", organizerName: organizer ? displayName(organizer) : "the organizer" });
    return true;
  }

  /** Back to the open round, with its original deadline (after a suggestion came to nothing). */
  private async resumeRound(plan: Plan): Promise<void> {
    await this.repo.updatePlan(plan.id, {
      status: "proposed",
      deadline: plan.followUp?.resumeDeadline ?? null,
      followUp: null,
    });
  }

  /**
   * "@coral nudge" from the organizer: a DM to each person still to answer this round
   * (not the ones who asked to stop). The group hears who was nudged; the organizer
   * gets who's still out. At most once every NUDGE_GAP_MS.
   */
  private async handleNudge(plan: Plan, sender: User): Promise<void> {
    if (sender.id !== plan.organizerId) {
      const organizer = await this.repo.getUser(plan.organizerId);
      await this.say(plan.groupId, {
        kind: "nudge_organizer_only",
        organizerName: organizer ? displayName(organizer) : "the organizer",
        activity: plan.request.activity,
      });
      return;
    }
    if (plan.status !== "proposed" || !plan.deadline) {
      await this.say(plan.groupId, { kind: "nudge_none" });
      return;
    }
    const now = this.now();
    if (plan.lastNudgedAt && now.getTime() - Date.parse(plan.lastNudgedAt) < NUDGE_GAP_MS) {
      const next = new Date(Date.parse(plan.lastNudgedAt) + NUDGE_GAP_MS);
      await this.say(plan.groupId, { kind: "nudge_wait", when: formatDeadline(next, plan.timezone) });
      return;
    }
    const [slots, responses, members] = await Promise.all([
      this.repo.listSlots(plan.id, plan.round),
      this.repo.listResponses(plan.id),
      this.repo.listMembers(plan.id),
    ]);
    const answered = (userId: string) => responses.some((r) => r.userId === userId && slots.some((s) => s.id === r.slotId));
    const waiting = members.filter((m) => !m.timedOut && !answered(m.userId));
    if (waiting.length === 0) {
      await this.say(plan.groupId, { kind: "nudge_none" });
      return;
    }
    const deadlineLabel = formatDeadline(new Date(plan.deadline), plan.timezone);
    const nudgeable = waiting.filter((m) => !m.muted);
    for (const m of nudgeable) {
      const user = await this.repo.getUser(m.userId);
      if (!user) continue;
      const organizer = await this.repo.getUser(plan.organizerId);
      const sent = await this.sayDirect(user.address, {
        kind: "nudge",
        name: user.name,
        organizerName: organizer ? displayName(organizer) : null,
        activity: plan.request.activity,
        slotLabel: this.slotLabel(slots[0], plan),
        deadlineLabel,
        reactions: this.capabilitiesOf(plan.groupId).reactions,
      });
      if (sent?.messageHandle) await this.repo.linkProposalMessage(sent.messageHandle, plan.id, slots[0].id);
    }
    await this.repo.updatePlan(plan.id, { lastNudgedAt: now.toISOString() });

    const people = async (list: PlanMember[]) =>
      (await Promise.all(list.map((m) => this.repo.getUser(m.userId)))).flatMap((u) => (u ? [u] : []));
    const nudgedNames = (await people(nudgeable)).map(displayName);
    if (nudgedNames.length) await this.say(plan.groupId, { kind: "nudged", count: nudgedNames.length });
    else await this.say(plan.groupId, { kind: "nudge_muted" });

    const organizer = await this.repo.getUser(plan.organizerId);
    if (organizer) {
      const names = (await people(waiting)).map((u) => {
        const muted = waiting.find((m) => m.userId === u.id)?.muted;
        return displayName(u) + (muted ? " (asked not to be reminded)" : "");
      });
      await this.sayDirect(organizer.address, { kind: "nudge_status", activity: plan.request.activity, names, deadlineLabel });
    }
  }

  /**
   * "@coral make it 3 hours": anyone in the plan can change the length. The group
   * hears it. A time already out is replaced, with a note to vote again. Changes by
   * anyone but the organizer wait out a short cooldown.
   */
  private async changeDuration(plan: Plan, sender: User, minutes: number): Promise<void> {
    const now = this.now();
    const isOrganizer = sender.id === plan.organizerId;
    const last = plan.durationChangedAt ? Date.parse(plan.durationChangedAt) : null;
    if (!isOrganizer && last !== null && now.getTime() - last < config.durationChangeCooldownMinutes * 60_000) {
      await this.say(plan.groupId, { kind: "duration_cooldown" });
      return;
    }
    const old = plan.request.durationMinutes;
    const changed = minutes !== old;
    const request: ParsedRequest = { ...plan.request, durationMinutes: minutes, durationConfirmed: true };
    const replaced = changed && plan.status === "proposed";
    await this.repo.updatePlan(plan.id, { request, durationChangedAt: now.toISOString() });
    if (isOrganizer) {
      await this.say(plan.groupId, { kind: "duration_set", activity: plan.request.activity, label: formatDuration(minutes), changed, replaced });
    } else {
      const organizer = await this.repo.getUser(plan.organizerId);
      await this.say(plan.groupId, {
        kind: "duration_changed_by",
        name: displayName(sender),
        organizerName: organizer ? displayName(organizer) : "the organizer",
        activity: plan.request.activity,
        label: formatDuration(minutes),
        previousLabel: formatDuration(old),
        replaced,
      });
    }
    if (replaced) {
      // The new length needs a new time. Old votes are no longer counted: they were for a time
      // that's been replaced, and replies to it get "that time has been replaced".
      const fresh = await this.repo.getPlan(plan.id);
      if (fresh) await this.endFollowUp(fresh, null, "length_changed");
    }
  }

  /** Saves a member's "can't make" windows for the plan. Only members' constraints count. */
  private async saveConstraints(planId: string, user: User, windows: { start: string; end: string }[]): Promise<void> {
    const plan = await this.repo.getPlan(planId);
    if (!plan || !(await this.repo.listMembers(planId)).some((m) => m.userId === user.id)) return;
    const added = windows.map((w) => ({ userId: user.id, start: w.start, end: w.end }));
    await this.repo.updatePlan(planId, { constraints: [...plan.constraints, ...added] });
  }

  /** Leaves the follow-up step and proposes the next round, with the accepted window if there is one. */
  private async endFollowUp(plan: Plan, accepted: TimeWindow | null, reason: "after_no" | "length_changed" = "after_no"): Promise<void> {
    const next = await this.repo.updatePlan(plan.id, {
      round: plan.round + 1,
      status: "proposed",
      deadline: null,
      followUp: null,
    });
    await this.proposeRound(next, reason, accepted);
  }

  /** "on Thu, Dec 10, 5 PM–9 PM": a suggested window in the plan's timezone. */
  private describeWindow(window: TimeWindow, timezone: string): string {
    // "Thu, Dec 10, 5 PM–9 PM": the suggestion reads "suggested Thu, Dec 10 instead".
    const day = windowLabel(window.start, window.end, timezone).replace(/^on /, "");
    return window.from !== null && window.to !== null ? `${day}, ${clock(window.from)}–${clock(window.to)}` : day;
  }

  private async fail(plan: Plan): Promise<void> {
    await this.repo.updatePlan(plan.id, { status: "failed", deadline: null });
    await this.say(plan.groupId, { kind: "failed", activity: plan.request.activity });
  }

  // ──────────────────────────── scheduler ────────────────────────────

  /** Called periodically: grace periods, reminders, and deadlines. */
  async tick(): Promise<void> {
    for (const plan of await this.repo.listOpenPlans()) {
      try {
        await this.lock.run(plan.groupId, () => this.tickPlan(plan.id));
      } catch (err) {
        console.error(`[scheduler] plan ${plan.id} failed:`, err);
      }
    }
  }

  private async tickPlan(planId: string): Promise<void> {
    const plan = await this.repo.getPlan(planId); // re-read inside the lock
    if (!plan || !plan.deadline) return;
    const now = this.now();
    const deadline = new Date(plan.deadline);

    if (plan.status === "collecting") {
      if (now >= deadline) await this.proposeRound(plan, "confident");
      return;
    }
    if (plan.status === "asking") {
      if (now < deadline) return;
      // Nobody answered in time: a suggestion still waiting on the organizer is dropped.
      const pending = plan.followUp?.suggestion;
      const organizer = await this.repo.getUser(plan.organizerId);
      if (pending && organizer) {
        await this.sayDirect(organizer.address, {
          kind: "follow_up_timeout",
          activity: plan.request.activity,
          label: this.describeWindow(pending, plan.timezone),
        });
      }
      await (plan.followUp?.resumeDeadline ? this.resumeRound(plan) : this.endFollowUp(plan, null));
      return;
    }
    if (plan.status !== "proposed") return;

    const [members, slots, responses] = await Promise.all([
      this.repo.listMembers(plan.id),
      this.repo.listSlots(plan.id, plan.round),
      this.repo.listResponses(plan.id),
    ]);
    // Anyone who hasn't voted on this round's time.
    const pending = members.filter(
      (m) => !m.timedOut && !slots.some((s) => responses.some((r) => r.slotId === s.id && r.userId === m.userId)),
    );

    if (now >= deadline) {
      // Decide without the people who didn't answer.
      for (const m of pending) await this.repo.updateMember(plan.id, m.userId, { timedOut: true });
      await this.advance(plan, true);
      return;
    }

    const roundStartedAt = new Date(plan.roundStartedAt ?? plan.updatedAt);
    for (const m of pending) {
      const user = await this.repo.getUser(m.userId);
      if (!user) continue;
      // Quiet hours are the person's own, so their timezone is used when they have one.
      if (reminderDue(m, roundStartedAt, deadline, now, user.timezone ?? plan.timezone) === null) continue;
      // Restates the time, and is linked to it like the original, so reacting to it votes.
      const sent = await this.sayDirect(user.address, {
        kind: "reminder",
        name: user.name,
        activity: plan.request.activity,
        slotLabel: this.slotLabel(slots[0], plan),
        deadlineLabel: formatDeadline(deadline, plan.timezone),
        reactions: this.capabilitiesOf(plan.groupId).reactions,
      });
      if (sent?.messageHandle) await this.repo.linkProposalMessage(sent.messageHandle, plan.id, slots[0].id);
      await this.repo.updateMember(plan.id, m.userId, {
        remindersSent: m.remindersSent + 1,
        lastRemindedAt: now.toISOString(),
      });
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async notifyTimedOut(plan: Plan, members: PlanMember[], slotLabel: string | null) {
    for (const m of members.filter((m) => m.timedOut)) {
      const user = await this.repo.getUser(m.userId);
      if (user) {
        await this.sayDirect(user.address, {
          kind: "timed_out",
          name: user.name,
          activity: plan.request.activity,
          slotLabel,
        });
      }
    }
  }

  private slotLabel(slot: CandidateSlot, plan: Plan) {
    return formatSlot(new Date(slot.start), new Date(slot.end), plan.timezone);
  }

  private async say(groupId: string, message: BotMessage) {
    return this.messenger.sendGroup(groupId, await this.brain.compose(message));
  }

  /**
   * DMs are best-effort: a failed calendar link or reminder (e.g. a network
   * rejecting the recipient) must not break the plan. Returns null when it fails.
   */
  private async sayDirect(address: string, message: BotMessage) {
    try {
      return await this.messenger.sendDirect(address, await this.brain.compose(message));
    } catch (err) {
      console.error(`[coordinator] direct message to ${address} failed:`, err);
      return null;
    }
  }
}

/** How long the organizer has to answer a suggestion made while a round is open. */
const SUGGESTION_WAIT_MS = 30 * 60_000;



/** The plan's activity and, when known, its chat: "dinner in #friends". Tells plans apart in DMs. */
const planLabel = (plan: Plan) => (plan.groupName ? `${plan.request.activity} in ${plan.groupName}` : plan.request.activity);

/** The person's name, or the end of their phone number on networks that use one. */
function displayName(user: User): string {
  if (user.name) return user.name;
  return /^\+?\d{4,}$/.test(localPart(user.address)) ? `…${user.address.slice(-4)}` : "someone";
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const titleCase = (name: string) => name.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/**
 * Who gets asked for a better time: the essential members who said no to this
 * round's time. Under "min", when no required person said no, everyone who did.
 */
function essentialNos(slots: CandidateSlot[], responses: Response[], members: PlanMember[], attendance: Attendance): string[] {
  const roundSlots = new Set(slots.map((s) => s.id));
  const said = (m: PlanMember) =>
    !m.timedOut && responses.some((r) => r.userId === m.userId && r.vote === "no" && roundSlots.has(r.slotId));
  const required = members.filter((m) => m.role === "essential" && said(m)).map((m) => m.userId);
  if (required.length || attendance.kind !== "min") return required;
  return members.filter(said).map((m) => m.userId);
}

/** A count can't be more people than are in the plan, or at least one. */
/** The count asked for, when the group is smaller than it: null otherwise. */
function cappedAt(a: Attendance, people: number): number | null {
  return a.kind === "min" && a.count > people ? people : null;
}

function clampAttendance(a: Attendance, people: number): Attendance {
  return a.kind === "min" ? { kind: "min", count: Math.max(1, Math.min(a.count, people)) } : a;
}

/** The request, narrowed to a suggested window and its hours (when it named a time). */
function withWindow(request: ParsedRequest, window: TimeWindow): ParsedRequest {
  return {
    ...request,
    windowStart: window.start,
    windowEnd: window.end,
    ...(window.from !== null && window.to !== null && { preferredStartHour: window.from, preferredEndHour: window.to }),
  };
}

/** 17.5 → "5:30 PM". */
function clock(hour: number): string {
  const h = Math.floor(hour);
  const m = Math.round((hour - h) * 60);
  const suffix = h % 24 < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m ? `${h12}:${String(m).padStart(2, "0")} ${suffix}` : `${h12} ${suffix}`;
}

/** The plan's own window: day names in a reply resolve inside it first. */
const planWindow = (plan: Plan) => ({ start: plan.request.windowStart, end: plan.request.windowEnd });

function windowsLabel(windows: { start: string; end: string }[], timezone: string): string {
  return windows.map((w) => windowLabel(w.start, w.end, timezone)).join(" and ");
}

function windowLabel(startIso: string, endIso: string, timezone: string): string {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", month: "short", day: "numeric" });
  const first = fmt.format(new Date(startIso));
  const last = fmt.format(new Date(Date.parse(endIso) - 1));
  return first === last ? `on ${first}` : `between ${first} and ${last}`;
}

/**
 * Organizer can mark people optional inline:
 * "@coral dinner next weekend optional: +15551234567, +15557654321"
 */
export function extractOptional(text: string): { request: string; optionalPhones: Set<string> } {
  const match = /\boptional:?\s+(.+)$/i.exec(text);
  if (!match) return { request: text, optionalPhones: new Set() };
  const phones = match[1].split(/[,;]|\band\b/).map((part) => {
    const digits = part.replace(/\D/g, "");
    if (digits.length < 10 || /[a-z]/i.test(part)) return null;
    return digits.length === 10 ? `+1${digits}` : `+${digits}`;
  });
  // Every entry must be a phone number; otherwise "optional" was just part of the request.
  if (phones.some((p) => p === null)) return { request: text, optionalPhones: new Set() };
  return { request: text.slice(0, match.index).trim(), optionalPhones: new Set(phones as string[]) };
}
