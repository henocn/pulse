import { z } from "zod";
import type { Config } from "../config.ts";
import type { PulseState } from "../db/store.ts";
import type { LlmClient } from "../llm/types.ts";
import type { Rng } from "./state.ts";

export const InboundClassificationSchema = z.object({
  needs_answer: z
    .boolean()
    .describe("The user asks you a direct question or explicitly requests something. Sharing news or an opinion is not a request."),
  answers_your_question: z.boolean().describe("The message answers a question you asked in your last message"),
  urgent: z.boolean().describe("Time-sensitive or important to answer quickly"),
  distress: z.boolean().describe("The user seems to be struggling or in distress"),
  acknowledgement_only: z
    .boolean()
    .describe("Only an acknowledgement, thanks or closer that adds nothing (\"ok\", \"thanks\", \"👍\"). Never true for an answer to your question or for news."),
});
export type InboundClassification = z.infer<typeof InboundClassificationSchema>;

export type ReplyPlan =
  | { action: "reply_now"; delaySeconds: number; reason: string }
  | { action: "reply_later"; delaySeconds: number; reason: string }
  | { action: "no_reply"; delaySeconds: 0; reason: string };

const CLASSIFY_SYSTEM = `Classify the user's latest message in a casual text chat between the user and you, a close companion.
- needs_answer: only a direct question to you or an explicit request. "I'm at work", "I'm improving the app", a story or an opinion are not requests, even if a friend would react to them. A correction or follow-up to something they just asked you ("a bit earlier", "make it 7:30", "and the other one?") is a request. A photo or file sent with a question or a request is a request.
- answers_your_question: true when the message replies to a question you asked in your last message.
- acknowledgement_only: only for messages that add nothing ("ok", "thanks", "👍", "good night"). An answer to your question, news or a feeling is never an acknowledgement.
- distress: be strict, only real signs of struggling.`;

export async function classifyInbound(
  llm: LlmClient,
  text: string,
  context: string,
  yourLastMessage: string | null = null,
): Promise<InboundClassification> {
  try {
    return await llm.structured({
      tier: "decision",
      system: CLASSIFY_SYSTEM,
      user: `Recent context:\n${context || "(none)"}\n\nYour last message:\n${yourLastMessage ?? "(none)"}\n\nLatest message from the user:\n${text}`,
      schema: InboundClassificationSchema,
      maxTokens: 2000, // thinking counts toward the cap
    });
  } catch {
    // If the classifier is unavailable, behave safely: answer quickly.
    return { needs_answer: true, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false };
  }
}

/** Time before the message shows as read: quick for urgent things, a few seconds otherwise. */
export function readDelaySeconds(reason: string, rng: Rng): number {
  const urgent = reason === "distress" || reason === "urgent";
  return Math.round((urgent ? 1 + rng() * 2 : 2 + rng() * 10) * 10) / 10;
}

/** Small "typing" pause so replies do not feel mechanical. */
export function typingDelaySeconds(chars: number, rng: Rng): number {
  return Math.round((1 + Math.min(6, chars / 40) + rng() * 2) * 10) / 10;
}

/**
 * Decides how Pulse answers: right away (most of the time), later (like someone busy),
 * or not at all (only when the message does not call for an answer).
 * Anything that needs an answer, is urgent, or signals distress is always answered quickly.
 */
export function planReply(
  c: InboundClassification,
  state: PulseState,
  cfg: Config,
  rng: Rng,
  messageChars: number,
): ReplyPlan {
  const quick = typingDelaySeconds(messageChars, rng);
  if (c.distress) return { action: "reply_now", delaySeconds: quick, reason: "distress" };
  if (c.urgent) return { action: "reply_now", delaySeconds: quick, reason: "urgent" };
  if (c.needs_answer) return { action: "reply_now", delaySeconds: quick, reason: "question or request" };
  // Silence only for a pure acknowledgement, never for an answer to Pulse's own question.
  if (c.acknowledgement_only && !c.answers_your_question && rng() < cfg.reply.silentOnAckProbability) {
    return { action: "no_reply", delaySeconds: 0, reason: "acknowledgement" };
  }
  const later = Math.min(0.6, cfg.reply.laterProbability * (state.availability === "busy" ? 1.6 : 1));
  if (rng() < later) {
    const span = cfg.reply.laterMaxMinutes - cfg.reply.laterMinMinutes;
    const minutes = cfg.reply.laterMinMinutes + rng() * Math.max(0, span);
    return { action: "reply_later", delaySeconds: Math.round(minutes * 60), reason: state.availability === "busy" ? "busy" : "delay" };
  }
  return { action: "reply_now", delaySeconds: quick, reason: "default" };
}

export const InitiativeSchema = z.object({
  write: z.boolean().describe("Whether to send a message now"),
  intent: z.string().describe("What to say or ask, in a few words"),
  why: z.string().describe("Why now"),
});
export type Initiative = z.infer<typeof InitiativeSchema>;

const INITIATIVE_SYSTEM = `You are a close friend deciding whether to text the user first, right now. Real friends do write first: a day where you never do feels cold, and the user has complained about it.
Write when you have a specific, personal reason: follow up on something they told you (how did it go, any news, did it work out), an event or deadline that is near, a person in their life, a thought or tip tied to their goals or tastes, a light joke, or simply checking in after a long silence. A reminder scheduled for later is no reason to stay quiet about other topics.
Stay quiet when: they just talked to you and nothing new happened, you would repeat something said recently, they asked for space, or you already wrote first several times today without answer.
Vary the kind of message (question, news, teasing, encouragement); not always a question.
If you write, give the intent in a few words (the message itself is written afterwards).`;

export async function decideInitiative(llm: LlmClient, context: string): Promise<Initiative> {
  return llm.structured({
    tier: "decision",
    system: INITIATIVE_SYSTEM,
    user: context,
    schema: InitiativeSchema,
    maxTokens: 2000, // thinking counts toward the cap
  });
}
