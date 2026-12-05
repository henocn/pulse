import type { Config } from "../config.ts";
import type { Channel } from "../channels/types.ts";
import type { AttachmentMeta, Message, MessageSource, ScheduledAction, Store } from "../db/store.ts";
import type { ChatTurn, LlmClient, TurnAttachment } from "../llm/types.ts";
import { classifyInbound, planReply, readDelaySeconds, typingDelaySeconds } from "./decision.ts";
import { applyExtraction, extractMemory, renderMemory, renderSchedule } from "./memory.ts";
import { buildStableSystem, loadPersonaText } from "./persona.ts";
import { defaultState, describeState, evolve, onUserMessage, type Rng } from "./state.ts";
import { buildTools, runTool, toolSpecs, type ToolDef } from "./tools.ts";
import { formatLocal, formatShort, isQuietHours, minutes } from "./time.ts";

export interface BrainDeps {
  cfg: Config;
  store: Store;
  llm: LlmClient;
  channel: Channel;
  now: () => Date;
  rng: Rng;
  sleep: (ms: number) => Promise<void>;
  /** Overrides the persona file (tests). */
  personaText?: string;
}

export type Trigger =
  | { kind: "reply"; source: MessageSource; lateMinutes?: number }
  | { kind: "spontaneous"; intent: string; why: string }
  | { kind: "scheduled"; intent: string; reason: string | null }
  | { kind: "reminder"; text: string };

const SILENCE = /^\s*\[silence\]\s*$/i;
const MAX_TOOL_ROUNDS = 6;
const MAX_PARTS = 3;

/** Splits a model answer into the short messages to send. Returns null for "say nothing". */
export function parseReply(raw: string): string[] | null {
  const text = raw.trim();
  if (text === "" || SILENCE.test(text)) return null;
  const parts = text
    .split(/^\s*---\s*$/m)
    .map((p) => p.trim())
    .filter((p) => p !== "" && !SILENCE.test(p));
  if (parts.length === 0) return null;
  if (parts.length <= MAX_PARTS) return parts;
  return [...parts.slice(0, MAX_PARTS - 1), parts.slice(MAX_PARTS - 1).join("\n\n")];
}

const STAMP_GAP_MS = 10 * 60_000;
/** Below this, a delay is not worth mentioning (a friend does not apologise for ten minutes). */
const LATE_NOTE_MINUTES = 45;

/**
 * Maps stored messages to alternating model turns (consecutive same-role messages are merged).
 * With a time zone, the user's messages carry an "[internal: sent ...]" stamp (at the start of each
 * turn, and again after a long pause) so the model knows when things were said. Pulse's own
 * messages are never stamped, so the model has no example of writing stamps itself.
 */
export function toTurns(messages: Message[], timeZone?: string, media?: Map<number, MessageMedia>): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let previousAt: number | null = null;
  for (const m of messages) {
    const role = m.role === "user" ? "user" : "assistant";
    const last = turns[turns.length - 1];
    const merging = last !== undefined && last.role === role && (last.role === "user" || last.role === "assistant");
    const at = Date.parse(m.createdAt);
    const stamp =
      timeZone !== undefined &&
      role === "user" &&
      Number.isFinite(at) &&
      (!merging || previousAt === null || at - previousAt >= STAMP_GAP_MS);
    const extra = media?.get(m.id);
    const content = [...(extra?.notes ?? []), m.text].filter((s) => s !== "").join("\n");
    const body = stamp ? `[internal: sent ${formatShort(new Date(at), timeZone)}]\n${content}` : content;
    const files = extra?.attachments ?? [];
    if (merging && last.role === "user") {
      last.text = `${last.text}\n\n${body}`;
      if (files.length) last.attachments = [...(last.attachments ?? []), ...files];
    } else if (merging && last.role === "assistant") {
      last.text = `${last.text}\n\n${body}`;
    } else if (role === "user") {
      turns.push(files.length ? { role, text: body, attachments: files } : { role, text: body });
    } else {
      turns.push({ role, text: body });
    }
    if (Number.isFinite(at)) previousAt = at;
  }
  while (turns[0]?.role === "assistant") turns.shift();
  return turns;
}

/** What a message carries besides its text: notes such as "[photo]" and, for recent files, their content. */
export interface MessageMedia {
  notes: string[];
  attachments: TurnAttachment[];
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/** Only the most recent files go to the model in full; older ones are mentioned by a note. */
const MAX_FILES_IN_CONTEXT = 3;

export function attachmentNote(a: AttachmentMeta): string {
  if (a.kind === "image") return "[internal: photo sent]";
  return `[internal: file sent${a.name ? `: ${a.name}` : ""}]`;
}

/** Text of messages with notes for their files, for the small decision calls (which never see the files). */
export function withFileNotes(store: Store, messages: Message[]): Message[] {
  const metas = store.attachmentsFor(messages.map((m) => m.id));
  return messages.map((m) => {
    const list = metas.get(m.id);
    if (!list) return m;
    return { ...m, text: [...list.map(attachmentNote), m.text].filter((s) => s !== "").join("\n") };
  });
}

function loadMedia(store: Store, messages: Message[]): Map<number, MessageMedia> {
  const metas = store.attachmentsFor(messages.map((m) => m.id));
  const out = new Map<number, MessageMedia>();
  let budget = MAX_FILES_IN_CONTEXT;
  for (const m of [...messages].reverse()) {
    const list = metas.get(m.id);
    if (!list) continue;
    const media: MessageMedia = { notes: [], attachments: [] };
    for (const meta of list) {
      const full = budget > 0 ? store.getAttachment(meta.id) : null;
      if (full && full.kind === "image" && IMAGE_TYPES.has(full.mime)) {
        media.attachments.push({ kind: "image", mediaType: full.mime as "image/jpeg", data: full.data.toString("base64") });
        budget--;
      } else if (full && full.kind === "pdf") {
        media.attachments.push({ kind: "pdf", data: full.data.toString("base64"), ...(full.name ? { name: full.name } : {}) });
        budget--;
      } else if (full && full.kind === "text") {
        media.attachments.push({ kind: "text", text: full.data.toString("utf8"), ...(full.name ? { name: full.name } : {}) });
        budget--;
      } else {
        media.notes.push(`[internal: ${meta.kind === "image" ? "photo" : `file${meta.name ? ` ${meta.name}` : ""}`} sent earlier; you can no longer see it]`);
      }
    }
    out.set(m.id, media);
  }
  return out;
}

/**
 * Deterministic nudges the prompt alone did not achieve: stop ending every message with a question,
 * and match a short message with a short answer.
 */
export function styleNote(history: Message[]): string | null {
  const mine = history.filter((m) => m.role === "pulse").slice(-3);
  const questions = mine.filter((m) => m.text.trim().endsWith("?")).length;
  const lastUser = [...history].reverse().find((m) => m.role === "user");
  const notes: string[] = [];
  if (questions >= 2) notes.push("your last messages ended with questions: this time ask nothing, just react or share");
  if (lastUser && lastUser.text.length < 60) notes.push("their message is short: one short message, one or two sentences");
  // Mirror the user's own rhythm: the prompt alone still produced 200-300 character replies.
  const theirs = history.filter((m) => m.role === "user" && m.text.trim()).slice(-8);
  if (theirs.length >= 3) {
    const avg = Math.round(theirs.reduce((n, m) => n + m.text.length, 0) / theirs.length);
    const budget = Math.min(220, Math.max(80, avg * 2));
    notes.push(`they write about ${avg} characters per message: unless they asked for an explanation, keep your whole answer under about ${budget} characters`);
  }
  const myLength = mine.length ? mine.reduce((n, m) => n + m.text.length, 0) / mine.length : 0;
  if (mine.length >= 2 && myLength > 160) notes.push("your recent messages were too long: much shorter this time, one message");
  return notes.length ? `[internal: ${notes.join("; ")}.]` : null;
}

function triggerNote(t: Trigger): string | null {
  switch (t.kind) {
    case "reply":
      return t.lateMinutes !== undefined && t.lateMinutes >= LATE_NOTE_MINUTES
        ? `[internal: you are answering about ${t.lateMinutes} minutes after this message. Do not apologise or explain the delay unless it feels truly natural, and never with words you already used ("I was busy").]`
        : null;
    case "spontaneous":
      return `[internal: you decided to write first. Intent: ${t.intent}. Why now: ${t.why}. Write the message naturally. If it no longer makes sense given the conversation, answer exactly [silence].]`;
    case "scheduled":
      return `[internal: a message you planned earlier is now due. Intent: ${t.intent}.${t.reason ? ` Reason you planned it: ${t.reason}.` : ""} Check the conversation: if the situation changed and it is pointless now (for example the user already did the thing), answer exactly [silence]. Otherwise write it naturally, in your own words.]`;
    case "reminder":
      return `[internal: a reminder is due. Remind the user of: ${t.text}. Do it naturally in your own words, briefly. Never answer [silence].]`;
  }
}

export class Brain {
  readonly deps: BrainDeps;
  readonly #tools: ToolDef[] = buildTools();
  readonly #stable: string;
  readonly #inflight = new Set<number>();
  readonly #background = new Set<Promise<unknown>>();
  #typing = 0;
  /** One composition at a time: two replies written in parallel contradict each other. */
  #composeChain: Promise<unknown> = Promise.resolve();

  constructor(deps: BrainDeps) {
    this.deps = deps;
    this.#stable = buildStableSystem(deps.cfg, deps.personaText ?? loadPersonaText(deps.cfg));
  }

  /** Waits for background work (memory extraction); used by tests and graceful shutdown. */
  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  isInFlight(id: number): boolean {
    return this.#inflight.has(id);
  }

  #track<T>(p: Promise<T>): void {
    const tracked = p.finally(() => this.#background.delete(tracked));
    this.#background.add(tracked);
  }

  // ---- presence -----------------------------------------------------------

  /** Online: available and awake, or busy writing right now. Drives the ticks and the "last seen" line. */
  isOnline(t: Date): boolean {
    if (this.#typing > 0) return true;
    const { store, cfg } = this.deps;
    if (isQuietHours(t, cfg.timezone, cfg.quietHours.startHour, cfg.quietHours.endHour)) return false;
    return store.getState(() => defaultState(t)).availability === "free";
  }

  presence(t: Date): { online: boolean; typing: boolean; lastSeenAt: string | null } {
    const online = this.isOnline(t);
    return { online, typing: this.#typing > 0, lastSeenAt: online ? t.toISOString() : this.deps.store.lastOnlineAt() };
  }

  async #whileTyping<T>(work: () => Promise<T>): Promise<T> {
    this.#typing++;
    this.deps.store.touchOnline(this.deps.now().toISOString());
    try {
      return await work();
    } finally {
      this.#typing--;
      this.deps.store.touchOnline(this.deps.now().toISOString());
    }
  }

  // ---- inbound ------------------------------------------------------------

  /** Stores the user's message (and links the files sent with it). The reply is decided by processInbound. */
  receive(text: string, attachmentIds: number[] = []): number {
    const { store, now } = this.deps;
    const t = now();
    const id = store.addMessage({ role: "user", text, source: "chat", at: t.toISOString() });
    if (attachmentIds.length) store.linkAttachments(attachmentIds, id);
    const state = onUserMessage(this.#state(t), t);
    store.saveState(state);
    // Two grey ticks only when the character is "online"; otherwise when it comes back.
    if (this.isOnline(t)) {
      store.markDelivered(t.toISOString(), id);
      store.touchOnline(t.toISOString());
    }
    return id;
  }

  #state(t: Date) {
    const { store, cfg, rng } = this.deps;
    const current = store.getState(() => defaultState(t));
    const next = evolve(current, t, cfg.timezone, rng);
    if (next !== current) store.saveState(next);
    return next;
  }

  /**
   * Decides how to answer a user message (now, later, never) and acts on it. Safe to call twice.
   * When the user sends several messages in a row, only the latest one is answered, and the
   * decision covers the whole burst; a newer message also replaces a delayed reply not sent yet.
   * Reading takes a moment (blue ticks), then typing; a message read is always answered unless it
   * was a plain acknowledgement.
   */
  async processInbound(messageId: number): Promise<void> {
    const { store, cfg, llm, rng, now, sleep } = this.deps;
    if (this.#inflight.has(messageId)) return;
    const msg = store.getMessage(messageId);
    if (!msg || msg.role !== "user" || msg.handled) return;
    if (store.hasMessageAfter("user", messageId)) {
      store.markHandled(messageId); // the newer message will answer the burst
      return;
    }
    this.#inflight.add(messageId);
    const newer = (): boolean => {
      if (!store.hasMessageAfter("user", messageId)) return false;
      store.markHandled(messageId); // the user kept typing: the newer message answers the burst
      return true;
    };
    try {
      const burst = withFileNotes(store, store.userMessagesSinceLastPulse());
      const burstText = (burst.length > 0 ? burst : withFileNotes(store, [msg])).map((m) => m.text).join("\n");
      const context = withFileNotes(store, store.recentMessages(6))
        .map((m) => `${m.role === "user" ? "user" : "you"}: ${m.text}`)
        .join("\n");
      const yourLast = store.recentMessages(30).filter((m) => m.role === "pulse" && m.id < messageId).at(-1)?.text ?? null;
      const classification = await classifyInbound(llm, burstText, context, yourLast);
      if (newer()) return;
      const plan = planReply(classification, this.#state(now()), cfg, rng, burstText.length);
      // A new reply decision replaces a delayed reply not sent yet; a plain "ok" leaves it in place.
      const skipped = plan.action === "no_reply" ? 0 : store.skipPendingReplies(now().toISOString());
      store.log(
        "reply_plan",
        JSON.stringify({ message: messageId, plan: plan.action, reason: plan.reason, replaced_delayed_replies: skipped }),
        null,
        now().toISOString(),
      );

      if (plan.action === "reply_later") {
        store.addAction({
          kind: "reply",
          dueAt: new Date(now().getTime() + plan.delaySeconds * 1000).toISOString(),
          intent: "reply to the user's last message",
          reason: plan.reason,
          createdBy: "system",
          refMessageId: messageId,
          at: now().toISOString(),
        });
        store.markHandledUpTo(messageId);
        return; // not read yet: it will be when the delayed reply is written
      }

      // Reading is not instantaneous, even when online.
      await sleep(readDelaySeconds(plan.reason, rng) * 1000);
      if (newer()) return;
      store.markReadUpTo(messageId, now().toISOString());
      store.touchOnline(now().toISOString());
      if (plan.action === "no_reply") {
        store.markHandledUpTo(messageId); // seen, nothing to add
        return;
      }
      await this.#whileTyping(async () => {
        await sleep(plan.delaySeconds * 1000);
        if (newer()) return;
        store.markHandledUpTo(messageId);
        try {
          await this.compose({ kind: "reply", source: "chat" });
        } catch (err) {
          this.#scheduleRetry(messageId, err);
        }
      });
    } finally {
      this.#inflight.delete(messageId);
    }
  }

  #scheduleRetry(messageId: number, err: unknown): void {
    const { store, now } = this.deps;
    const t = now();
    store.log("reply_failed", String(err instanceof Error ? err.message : err).slice(0, 300), "will retry", t.toISOString());
    store.addAction({
      kind: "reply",
      dueAt: new Date(t.getTime() + minutes(2)).toISOString(),
      intent: "reply to the user's last message",
      reason: "retry after an error",
      createdBy: "system",
      refMessageId: messageId,
      at: t.toISOString(),
    });
  }

  // ---- scheduled / autonomous --------------------------------------------

  /** Writes and sends what a due scheduled action asks for. Returns false when Pulse chose to stay silent. */
  async runAction(action: ScheduledAction): Promise<boolean> {
    let trigger: Trigger;
    switch (action.kind) {
      case "reply":
        // Already answered in the meantime (for example the user wrote again and got a reply).
        if (action.refMessageId !== null && this.deps.store.hasMessageAfter("pulse", action.refMessageId)) return false;
        trigger = { kind: "reply", source: "reply", lateMinutes: this.#minutesSince(action.refMessageId) };
        this.deps.store.markReadUpTo(Number.MAX_SAFE_INTEGER, this.deps.now().toISOString());
        break;
      case "reminder":
        trigger = { kind: "reminder", text: action.intent };
        break;
      default:
        trigger = { kind: "scheduled", intent: action.intent, reason: action.reason };
    }
    let sent: number[];
    try {
      sent = await this.#whileTyping(() => this.compose(trigger));
    } catch (err) {
      if (action.kind !== "reminder") throw err;
      // A reminder is never lost: without the model, send its text as it was given.
      this.deps.store.log("reminder_fallback", String(err instanceof Error ? err.message : err).slice(0, 200), null, this.deps.now().toISOString());
      sent = [];
    }
    if (sent.length === 0 && action.kind === "reminder") {
      await this.#send([action.intent], "reminder");
      return true;
    }
    return sent.length > 0;
  }

  #minutesSince(messageId: number | null): number | undefined {
    const m = messageId === null ? null : this.deps.store.getMessage(messageId);
    if (!m) return undefined;
    return Math.round((this.deps.now().getTime() - Date.parse(m.createdAt)) / 60_000);
  }

  // ---- composition --------------------------------------------------------

  /**
   * Builds the context, runs the model (with the tool loop) and sends the resulting message(s).
   * Compositions run one at a time, so two replies are never written in parallel.
   */
  compose(trigger: Trigger): Promise<number[]> {
    const run = this.#composeChain.then(() => this.#compose(trigger));
    this.#composeChain = run.catch(() => undefined);
    return run;
  }

  async #compose(trigger: Trigger): Promise<number[]> {
    const { store, cfg, llm, now } = this.deps;
    const t = now();
    const state = this.#state(t);
    const autonomous = trigger.kind !== "reply";
    const history = store.recentMessages(cfg.historyWindow);
    // A reply written while another one was being sent: the conversation already ends with us.
    if (trigger.kind === "reply" && history.at(-1)?.role === "pulse") return [];
    // Whatever it writes, the character reads the conversation first.
    store.markReadUpTo(Number.MAX_SAFE_INTEGER, t.toISOString());
    const tools = this.#tools.filter((tool) => !autonomous || !["schedule_message", "create_reminder"].includes(tool.name));
    const specs = toolSpecs(tools);

    const turns = toTurns(history, cfg.timezone, loadMedia(store, history));
    const notes = [triggerNote(trigger), trigger.kind === "reply" ? styleNote(history) : null].filter((n): n is string => n !== null);
    for (const note of notes) {
      const last = turns[turns.length - 1];
      if (last && last.role === "user") last.text = `${last.text}\n\n${note}`;
      else turns.push({ role: "user", text: note });
    }
    if (turns.length === 0) turns.push({ role: "user", text: "[internal: the conversation is starting; say hello naturally.]" });

    const lastUser = state.lastUserMessageAt ? new Date(state.lastUserMessageAt) : null;
    const volatile = [
      `Current time: ${formatLocal(t, cfg.timezone)}`,
      lastUser ? `Last message from ${cfg.userName}: ${Math.round((t.getTime() - lastUser.getTime()) / 60000)} minutes ago` : `No message from ${cfg.userName} yet.`,
      `Your internal state: ${describeState(state)}`,
      renderMemory(store, cfg.timezone),
      renderSchedule(store, cfg.timezone),
    ].join("\n\n");

    const lastUserMessage = [...history].reverse().find((m) => m.role === "user");
    let finalText = "";
    let searches = 0;
    // A reply to the user gets a second chance when the model chose silence (see below).
    for (let attempt = 0; attempt < (trigger.kind === "reply" ? 2 : 1); attempt++) {
      // Text written next to tool calls ("ok, I'll remind you at 9") is the message itself: keep it.
      let spokenBeforeTools = "";
      let ended = false;
      finalText = "";
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const res = await llm.complete({
          tier: "chat",
          stableSystem: this.#stable,
          volatileSystem: volatile,
          turns,
          tools: specs,
          ...(autonomous ? {} : { webSearch: { maxUses: 3 } }),
          maxTokens: cfg.chatMaxTokens,
        });
        searches += res.webSearches ?? 0;
        if (res.stopReason === "refusal") return [];
        // Never send a half-written message: fail so the caller retries later.
        if (res.stopReason === "max_tokens") throw new Error("reply truncated (max_tokens reached)");
        if (res.toolCalls.length > 0) {
          if (res.text) spokenBeforeTools = res.text;
          const results = res.toolCalls.map((call) => {
            const r = runTool(tools, call.name, call.input, { store, cfg, now, sourceMessageId: lastUserMessage?.id ?? null });
            return { id: call.id, content: r.content, isError: r.isError };
          });
          turns.push({ role: "assistant", text: res.text, toolCalls: res.toolCalls, providerRaw: res.providerRaw });
          turns.push({ role: "tool_results", results });
          continue;
        }
        if (res.stopReason === "pause_turn") {
          turns.push({ role: "assistant", text: res.text, providerRaw: res.providerRaw });
          continue;
        }
        finalText = parseReply(res.text) ? res.text : spokenBeforeTools || res.text;
        ended = true;
        break;
      }
      if (!ended) finalText = spokenBeforeTools; // tool loop cut short: send what was said, never loop again
      if (!ended || parseReply(finalText) || trigger.kind !== "reply") break;
      // Silence on a reply: it was right for a bare "ok", wrong for anything else (a question once went unanswered).
      turns.push({ role: "assistant", text: "[silence]" });
      turns.push({
        role: "user",
        text: `[internal: you were about to say nothing. Unless ${cfg.userName}'s last message was only "ok", thanks or a goodbye, write a short reply now. If it really needs no answer, answer [silence] again.]`,
      });
    }
    if (searches > 0) store.log("web_search", JSON.stringify({ searches }), null, now().toISOString());

    const parts = parseReply(finalText);
    if (!parts) {
      store.log("silence", JSON.stringify({ trigger: trigger.kind }), null, now().toISOString());
      return [];
    }
    const source: MessageSource =
      trigger.kind === "reply" ? trigger.source : trigger.kind === "spontaneous" ? "spontaneous" : trigger.kind === "reminder" ? "reminder" : "scheduled";
    const ids = await this.#send(parts, source);
    if (trigger.kind === "reply") this.#track(this.#learn());
    return ids;
  }

  async #send(parts: string[], source: MessageSource): Promise<number[]> {
    const { store, now, sleep, rng, channel } = this.deps;
    const ids: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string;
      if (i > 0) await sleep(typingDelaySeconds(part.length, rng) * 1000);
      ids.push(store.addMessage({ role: "pulse", text: part, source, at: now().toISOString() }));
      store.touchOnline(now().toISOString());
    }
    try {
      await channel.notify(parts.join(" "));
    } catch (err) {
      store.log("notify_failed", String(err instanceof Error ? err.message : err).slice(0, 200), null, now().toISOString());
    }
    return ids;
  }

  /** Background learning after an exchange: extracts durable facts, people and moments. */
  async #learn(): Promise<void> {
    const { store, llm, now } = this.deps;
    try {
      const recent = withFileNotes(store, store.recentMessages(6));
      const exchange = recent.map((m) => `${m.role === "user" ? "user" : "you"}: ${m.text}`).join("\n");
      const lastUserId = [...recent].reverse().find((m) => m.role === "user")?.id ?? null;
      const { userName } = this.deps.cfg;
      const ex = await extractMemory(llm, store, exchange, userName, this.deps.cfg.language);
      const applied = applyExtraction(store, ex, now().toISOString(), lastUserId, userName);
      if (applied.facts + applied.people + applied.episodes > 0) {
        store.log("memory_update", JSON.stringify(applied), null, now().toISOString());
      }
    } catch (err) {
      store.log("memory_update_failed", String(err instanceof Error ? err.message : err).slice(0, 200), null, now().toISOString());
    }
  }
}
