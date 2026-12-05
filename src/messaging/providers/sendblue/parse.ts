import { imessageAddress } from "../../address.ts";
import type { InboundMessage, InboundReaction } from "../../types.ts";
import { sendblueConfig } from "./config.ts";

// Normalizes a Sendblue receive-webhook body into the shape the coordinator uses.
// Documented fields: content, message_handle, from_number, group_id,
// participants, is_outbound, reply_to.message_handle, thread_originator.

// iMessage relays tapbacks to non-reaction-aware clients as text like
// `Liked “Sat, Nov 7, 7:00–9:00 PM”`. Map those verbs to reaction kinds.
const TEXT_TAPBACKS: Record<string, string> = {
  liked: "like",
  disliked: "dislike",
  questioned: "question",
  loved: "love",
  laughed: "laugh",
  "laughed at": "laugh",
  emphasized: "emphasize",
};

const TEXT_TAPBACK_RE = /^(liked|disliked|questioned|loved|laughed at|laughed|emphasized)\s+[“"](.*)[”"]\s*$/is;

export function parseInbound(body: Record<string, any>): InboundMessage {
  const text = String(body.content ?? "").trim();
  const replyToHandle = body.reply_to?.message_handle ?? body.thread_originator?.message_handle ?? null;
  const bot = body.sendblue_number ?? body.to_number ?? sendblueConfig.fromNumber;

  return {
    messageHandle: String(body.message_handle ?? ""),
    from: imessageAddress.wrap(String(body.from_number ?? body.number ?? "")),
    botAddress: bot ? imessageAddress.wrap(String(bot)) : null,
    groupId: body.group_id ? imessageAddress.wrap(String(body.group_id)) : null,
    participants: Array.isArray(body.participants) ? body.participants.map((p) => imessageAddress.wrap(String(p))) : [],
    text,
    replyToHandle,
    reaction: extractReaction(body, text, replyToHandle),
    isOutbound: Boolean(body.is_outbound),
  };
}

function extractReaction(
  body: Record<string, any>,
  text: string,
  replyToHandle: string | null,
): InboundReaction | null {
  // Structured form. Sendblue doesn't document inbound reaction fields yet, so
  // accept the common candidates and fall back to text parsing below.
  const structured = body.reaction ?? body.reaction_type ?? body.tapback ?? null;
  if (structured) {
    const kind = typeof structured === "string" ? structured : structured.type ?? structured.reaction;
    const target =
      body.reaction_target?.message_handle ??
      body.associated_message_handle ??
      structured.message_handle ??
      replyToHandle;
    if (kind) return { kind: String(kind).toLowerCase(), targetHandle: target ?? null, quotedText: null };
  }

  const match = TEXT_TAPBACK_RE.exec(text);
  if (match) {
    return {
      kind: TEXT_TAPBACKS[match[1].toLowerCase()],
      targetHandle: replyToHandle,
      quotedText: match[2].trim(),
    };
  }
  return null;
}
