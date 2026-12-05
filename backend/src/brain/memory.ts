import { z } from "zod";
import type { Store } from "../db/store.ts";
import type { LlmClient } from "../llm/types.ts";
import { formatLocal } from "./time.ts";
import { looksSensitive, normalizeCategory } from "./tools.ts";

/** Renders what Pulse knows into a compact text block for the model's volatile context. */
export function renderMemory(store: Store, timeZone: string, maxChars = 12_000): string {
  const parts: string[] = [];

  const facts = store.listFacts("active");
  parts.push(
    "Known facts (id | category | subject: value | confidence):\n" +
      (facts.length === 0
        ? "(none yet)"
        : facts.map((f) => `- ${f.id} | ${f.category} | ${f.subject}: ${f.value} | ${f.confidence.toFixed(1)}`).join("\n")),
  );

  const people = store.listPeople();
  parts.push(
    "People (most mentioned first):\n" +
      (people.length === 0
        ? "(none yet)"
        : people
            .map(
              (p) =>
                `- ${p.name}${p.relation ? ` (${p.relation})` : ""}${p.trusted ? " [trusted]" : ""} mentioned ${
                  p.mentionCount
                }x${p.notes ? ` — ${p.notes}` : ""}`,
            )
            .join("\n")),
  );

  const commitments = store.listCommitments("open");
  parts.push(
    "Open commitments:\n" +
      (commitments.length === 0
        ? "(none)"
        : commitments
            .map((c) => `- ${c.id} | ${c.text}${c.dueAt ? ` | due ${formatLocal(new Date(c.dueAt), timeZone)}` : ""}`)
            .join("\n")),
  );

  const episodes = store.recentEpisodes(6);
  parts.push(
    "Recent notable moments:\n" +
      (episodes.length === 0
        ? "(none)"
        : episodes.map((e) => `- ${e.occurredAt.slice(0, 10)}: ${e.summary}`).join("\n")),
  );

  const text = parts.join("\n\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[memory truncated]` : text;
}

export function renderSchedule(store: Store, timeZone: string): string {
  const pending = store.listPendingActions().filter((a) => a.kind !== "reply");
  if (pending.length === 0) return "Scheduled items: (none)";
  return (
    "Scheduled items:\n" +
    pending
      .slice(0, 30)
      .map(
        (a) =>
          `- ${a.id} | ${a.kind} | ${formatLocal(new Date(a.dueAt), timeZone)}${a.recurrence ? ` | ${a.recurrence}` : ""} | ${a.intent}`,
      )
      .join("\n")
  );
}

export const ExtractionSchema = z.object({
  fact_ops: z.array(
    z.object({
      op: z.enum(["add", "update"]),
      fact_id: z.number().nullable(),
      category: z.string().nullable(),
      subject: z.string().nullable(),
      value: z.string().nullable(),
      confidence: z.number().nullable(),
      importance: z.number().nullable(),
    }),
  ),
  people: z.array(
    z.object({
      name: z.string(),
      relation: z.string().nullable(),
      notes: z.string().nullable(),
    }),
  ),
  mood: z.number().nullable(),
  episode: z.string().nullable(),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

const EPISODE_MIN_GAP_MS = 2 * 3600_000;

const EXTRACTION_SYSTEM = `You maintain the long-term memory of a personal companion.
From the exchange below, extract only durable, useful information about the user: preferences, beliefs, relationships, health, work, goals, habits, places, upcoming events.
- A fact must stay true for weeks or more. What the user is doing or feeling today ("at work this afternoon", "tired tonight") is not a fact: at most it belongs in "episode".
- "subject" names the attribute precisely ("job", "current project", "favourite food", "preferred name"). Never use the user's name, a date or a vague word as the subject.
- The known facts and people are already stored; some were saved during the conversation itself. Never add something already known, even worded differently: if it is the same information, leave it out.
- Use op "update" (with its fact_id) only when the same attribute changed value. Different information about another attribute is a new fact, never an update.
- Ignore role-play, jokes, tests and anything the user takes back.
- Add new people who are mentioned (name, relation).
- Never record passwords, API keys, card numbers, phone numbers or similar data.
- "mood" is the user's apparent mood from 0 (very low) to 1 (very good), or null if unclear.
- Hobbies, games and activities they come back to are facts (for example a game they play in tournaments).
- "episode" is null for most exchanges. Use it only for something notable that happened in the user's life (an event, a decision, a strong emotion), never to describe the conversation itself ("the user asked", "the assistant suggested"), and never when a recent episode below already covers it. One sentence.
- Write subjects, values and episodes in the language given below.
Return empty lists when nothing is worth keeping. Be conservative: do not guess.`;

export async function extractMemory(
  llm: LlmClient,
  store: Store,
  exchange: string,
  userName?: string,
  language?: string,
): Promise<Extraction> {
  const episodes = store
    .recentEpisodes(8)
    .map((e) => `- ${e.occurredAt.slice(0, 16)}: ${e.summary}`)
    .join("\n");
  const known = store
    .listFacts("active")
    .map((f) => `- ${f.id} | ${f.category} | ${f.subject}: ${f.value}`)
    .join("\n");
  const people = store
    .listPeople()
    .map((p) => `- ${p.name}${p.relation ? ` (${p.relation})` : ""}`)
    .join("\n");
  return llm.structured({
    tier: "decision",
    system: EXTRACTION_SYSTEM,
    user: `${userName ? `The user is ${userName}.\n` : ""}${language ? `Language: ${language}.\n` : ""}\nRecent episodes:\n${episodes || "(none)"}\n\nKnown facts:\n${known || "(none)"}\n\nKnown people:\n${people || "(none)"}\n\nExchange:\n${exchange}`,
    schema: ExtractionSchema,
    maxTokens: 4000, // thinking counts toward the cap
  });
}

/** Applies an extraction conservatively: it can add or update, never delete. */
export function applyExtraction(
  store: Store,
  ex: Extraction,
  nowIso: string,
  sourceMessageId: number | null,
  userName?: string,
): { facts: number; people: number; episodes: number } {
  let facts = 0;
  let people = 0;
  let episodes = 0;
  // "Henoc", "Henoc: project", "2026-12-04 ...": the subject must name an attribute, not the user or a day.
  const vagueSubject = (s: string): boolean =>
    (userName !== undefined && s.toLowerCase().startsWith(userName.toLowerCase())) || /^\d{4}-\d{2}-\d{2}/.test(s);

  for (const op of ex.fact_ops) {
    const subject = op.subject?.trim();
    const value = op.value?.trim();
    if (!subject || !value || looksSensitive(subject) || looksSensitive(value)) continue;
    if (vagueSubject(subject)) continue;
    const confidence = clamp(op.confidence ?? 0.6);
    if (op.op === "update" && op.fact_id !== null) {
      if (store.supersedeFact(op.fact_id, value, confidence, nowIso) !== null) facts++;
      continue;
    }
    const category = normalizeCategory(op.category);
    const active = store.listFacts("active");
    // Already known under another label (for example saved by Pulse during the conversation).
    const sameValue = active.find((f) => f.value.trim().toLowerCase() === value.toLowerCase());
    if (sameValue) {
      store.confirmFact(sameValue.id, nowIso);
      continue;
    }
    const same = active.find((f) => f.category === category && f.subject.toLowerCase() === subject.toLowerCase());
    if (same) {
      if (same.value.trim().toLowerCase() === value.toLowerCase()) store.confirmFact(same.id, nowIso);
      else if (store.supersedeFact(same.id, value, confidence, nowIso) !== null) facts++;
      continue;
    }
    store.addFact({
      category,
      subject,
      value,
      confidence,
      importance: clamp(op.importance ?? 0.5),
      at: nowIso,
      sourceMessageId,
    });
    facts++;
  }

  for (const p of ex.people) {
    const name = p.name.trim();
    if (!name || name.length > 80) continue;
    const notes = p.notes && !looksSensitive(p.notes) ? p.notes : null;
    store.upsertPerson({ name, relation: p.relation, notes }, nowIso);
    people++;
  }

  // At most one episode every couple of hours: a conversation is one moment, not one per message.
  const lastEpisode = store.recentEpisodes(1)[0];
  const tooSoon = lastEpisode !== undefined && Date.parse(nowIso) - Date.parse(lastEpisode.occurredAt) < EPISODE_MIN_GAP_MS;
  if (ex.episode && !looksSensitive(ex.episode) && !tooSoon) {
    store.addEpisode({ summary: ex.episode, mood: ex.mood, importance: 0.5, occurredAt: nowIso, at: nowIso });
    episodes++;
  }
  return { facts, people, episodes };
}

const clamp = (n: number): number => Math.min(1, Math.max(0, n));

/**
 * Nightly housekeeping without any model call: facts nobody confirmed for a long time lose importance,
 * and very low-importance stale facts are marked outdated (never deleted).
 */
export function consolidateRules(store: Store, now: Date): { decayed: number; archived: number } {
  let decayed = 0;
  let archived = 0;
  for (const f of store.listFacts("active")) {
    const days = (now.getTime() - new Date(f.lastConfirmed).getTime()) / 86_400_000;
    if (days < 30) continue;
    const next = Math.max(0, f.importance - 0.05);
    if (next !== f.importance) {
      store.setFactImportance(f.id, next);
      decayed++;
    }
    if (next < 0.1 && days > 180) {
      store.setFactStatus(f.id, "outdated");
      archived++;
    }
  }
  return { decayed, archived };
}
