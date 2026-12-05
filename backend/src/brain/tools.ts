import { z } from "zod";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import type { ToolSpec } from "../llm/types.ts";
import { endOfQuietHours, isQuietHours, isValidRecurrence, minutes } from "./time.ts";

/**
 * The tools Pulse can call. They only ever act on the user's own data and agenda:
 * no tool can contact third parties, spend money or reach outside this application.
 */

export interface ToolContext {
  store: Store;
  cfg: Config;
  now: () => Date;
  sourceMessageId?: number | null;
}

export interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodType;
  execute(raw: unknown, ctx: ToolContext): unknown;
}

export class ToolError extends Error {}

export const FACT_CATEGORIES = [
  "identity",
  "preference",
  "belief",
  "health",
  "work",
  "goal",
  "habit",
  "place",
  "event",
  "relationship",
  "other",
] as const;

export function normalizeCategory(raw: string | null | undefined): (typeof FACT_CATEGORIES)[number] {
  const v = (raw ?? "").trim().toLowerCase();
  return (FACT_CATEGORIES as readonly string[]).includes(v) ? (v as (typeof FACT_CATEGORIES)[number]) : "other";
}

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Secrets (passwords, keys, card numbers) must never reach the memory. */
export function looksSensitive(text: string): boolean {
  if (/\b(password|passwd|mot de passe|passcode|pin code|api[ _-]?key|secret key|private key|cvv|cvc)\b/i.test(text)) {
    return true;
  }
  const compact = text.replace(/[ -]/g, "");
  const runs = compact.match(/\d{13,19}/g) ?? [];
  return runs.some(luhn);
}

function guardText(text: string, field: string): string {
  const t = text.trim();
  if (t.length === 0) throw new ToolError(`${field} must not be empty`);
  if (t.length > 1000) throw new ToolError(`${field} is too long (max 1000 characters)`);
  if (looksSensitive(t)) throw new ToolError(`${field} looks like a secret (password, key or card number); it was not stored`);
  return t;
}

function parseWhen(at: string, ctx: ToolContext): Date {
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(at)) {
    throw new ToolError("`at` must be an ISO 8601 date-time with an explicit offset, e.g. 2026-12-05T09:00:00+00:00");
  }
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) throw new ToolError("`at` is not a valid date-time");
  const now = ctx.now().getTime();
  if (d.getTime() < now - minutes(1)) throw new ToolError("`at` is in the past");
  if (d.getTime() > now + 366 * 24 * 3_600_000) throw new ToolError("`at` is more than one year away");
  return d;
}

function checkRecurrence(rule: string | null): string | null {
  if (rule === null) return null;
  if (!isValidRecurrence(rule)) throw new ToolError("invalid recurrence; use null, 'daily@HH:MM' or 'weekly@mon@HH:MM'");
  return rule;
}

function checkCapacity(ctx: ToolContext): void {
  if (ctx.store.countPendingActions() >= ctx.cfg.limits.maxPendingActions) {
    throw new ToolError(`too many pending actions (limit ${ctx.cfg.limits.maxPendingActions}); cancel some first`);
  }
}

function audit(ctx: ToolContext, kind: string, detail: unknown, reason?: string | null): void {
  ctx.store.log(`tool:${kind}`, JSON.stringify(detail), reason ?? null, ctx.now().toISOString());
}

function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (input: z.infer<S>, ctx: ToolContext) => unknown,
): ToolDef {
  return {
    name,
    description,
    schema,
    execute(raw, ctx) {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new ToolError(`invalid input: ${parsed.error.message}`);
      return run(parsed.data, ctx);
    },
  };
}

const at = z.string().describe("ISO 8601 date-time with explicit offset, e.g. 2026-12-05T09:00:00+00:00");
const recurrence = z
  .string()
  .nullable()
  .describe("null for a one-off, or 'daily@HH:MM' / 'weekly@mon@HH:MM' in the user's local time");

export function buildTools(): ToolDef[] {
  return [
    tool(
      "schedule_message",
      "Schedule a message Pulse will write on its own later. Store the intent (what you want to say or check), not the final text: the text is written when it is sent.",
      z.object({
        at,
        intent: z.string().describe("What you want to say or check with the user at that time"),
        reason: z.string().describe("Why you are scheduling this (kept in the audit log)"),
        recurrence,
      }),
      (input, ctx) => {
        const intent = guardText(input.intent, "intent");
        const rule = checkRecurrence(input.recurrence);
        checkCapacity(ctx);
        let due = parseWhen(input.at, ctx);
        const { startHour, endHour } = ctx.cfg.quietHours;
        let shifted = false;
        if (isQuietHours(due, ctx.cfg.timezone, startHour, endHour)) {
          due = endOfQuietHours(due, ctx.cfg.timezone, startHour, endHour);
          shifted = true;
        }
        const id = ctx.store.addAction({
          kind: "message",
          dueAt: due.toISOString(),
          recurrence: rule,
          intent,
          reason: input.reason,
          createdBy: "pulse",
          at: ctx.now().toISOString(),
        });
        audit(ctx, "schedule_message", { id, due: due.toISOString(), recurrence: rule }, input.reason);
        return { id, due_at: due.toISOString(), moved_out_of_quiet_hours: shifted };
      },
    ),
    tool(
      "create_reminder",
      "Create a reminder the user asked for (or clearly needs). It is delivered at exactly the requested time, even during quiet hours. To change the time of an existing reminder (\"a bit earlier\", \"make it 7:30\"), use update_scheduled on it instead: never leave two reminders for the same thing.",
      z.object({ at, text: z.string().describe("What to remind the user of"), recurrence }),
      (input, ctx) => {
        const text = guardText(input.text, "text");
        const rule = checkRecurrence(input.recurrence);
        checkCapacity(ctx);
        const due = parseWhen(input.at, ctx);
        const id = ctx.store.addAction({
          kind: "reminder",
          dueAt: due.toISOString(),
          recurrence: rule,
          intent: text,
          reason: "reminder requested in conversation",
          createdBy: "user",
          at: ctx.now().toISOString(),
        });
        audit(ctx, "create_reminder", { id, due: due.toISOString(), recurrence: rule });
        return { id, due_at: due.toISOString() };
      },
    ),
    tool("list_scheduled", "List everything currently scheduled (reminders and planned messages).", z.object({}), (_i, ctx) =>
      ctx.store.listPendingActions().filter((a) => a.kind !== "reply").slice(0, 50).map((a) => ({
        id: a.id,
        kind: a.kind,
        due_at: a.dueAt,
        recurrence: a.recurrence,
        intent: a.intent,
        created_by: a.createdBy,
      })),
    ),
    tool(
      "update_scheduled",
      "Change the time and/or the intent of a pending scheduled item (for example when the user corrects the time of a reminder). Use null for a field you do not want to change.",
      z.object({ id: z.number().describe("Scheduled item id"), at: at.nullable(), intent: z.string().nullable() }),
      (input, ctx) => {
        const a = ctx.store.getAction(input.id);
        if (!a || a.status !== "pending" || a.kind === "reply") throw new ToolError("no such pending item");
        const intent = input.intent === null ? undefined : guardText(input.intent, "intent");
        const due = input.at === null ? a.dueAt : parseWhen(input.at, ctx).toISOString();
        ctx.store.updateActionTiming(a.id, due, intent);
        audit(ctx, "update_scheduled", { id: a.id, due });
        return { id: a.id, due_at: due };
      },
    ),
    tool(
      "cancel_scheduled",
      "Cancel a pending scheduled item.",
      z.object({ id: z.number().describe("Scheduled item id") }),
      (input, ctx) => {
        const a = ctx.store.getAction(input.id);
        if (!a || a.status !== "pending") throw new ToolError("no such pending item");
        ctx.store.finishAction(a.id, "cancelled", ctx.now().toISOString());
        audit(ctx, "cancel_scheduled", { id: a.id });
        return { id: a.id, cancelled: true };
      },
    ),
    tool(
      "remember_fact",
      "Store something durable you learned about the user: true for weeks or more, not what they are doing today. Never store passwords, keys or card numbers. Do it silently.",
      z.object({
        category: z.enum(FACT_CATEGORIES),
        subject: z.string().describe("The attribute, precisely, e.g. 'favourite food', 'job', 'current project'. Never the user's name or a date."),
        value: z.string(),
        confidence: z.number().describe("0 to 1: how sure you are"),
        importance: z.number().describe("0 to 1: how much it matters for knowing the user"),
      }),
      (input, ctx) => {
        const subject = guardText(input.subject, "subject");
        const value = guardText(input.value, "value");
        const now = ctx.now().toISOString();
        const existing = ctx.store
          .listFacts("active")
          .find((f) => f.category === input.category && f.subject.toLowerCase() === subject.toLowerCase());
        if (existing) {
          if (existing.value.trim().toLowerCase() === value.toLowerCase()) {
            ctx.store.confirmFact(existing.id, now);
            return { id: existing.id, action: "confirmed" };
          }
          const id = ctx.store.supersedeFact(existing.id, value, clamp01(input.confidence), now);
          audit(ctx, "remember_fact", { id, replaces: existing.id });
          return { id, action: "updated", replaces: existing.id };
        }
        const id = ctx.store.addFact({
          category: input.category,
          subject,
          value,
          confidence: clamp01(input.confidence),
          importance: clamp01(input.importance),
          at: now,
          sourceMessageId: ctx.sourceMessageId ?? null,
        });
        audit(ctx, "remember_fact", { id, category: input.category });
        return { id, action: "added" };
      },
    ),
    tool(
      "update_fact",
      "Replace the value of a known fact when the user tells you it changed. The old value is kept as outdated.",
      z.object({ id: z.number(), value: z.string(), confidence: z.number() }),
      (input, ctx) => {
        const value = guardText(input.value, "value");
        const id = ctx.store.supersedeFact(input.id, value, clamp01(input.confidence), ctx.now().toISOString());
        if (id === null) throw new ToolError("no such active fact");
        audit(ctx, "update_fact", { id, replaces: input.id });
        return { id, replaces: input.id };
      },
    ),
    tool(
      "forget_fact",
      "Permanently delete a fact. Only when the user asks you to forget it.",
      z.object({ id: z.number() }),
      (input, ctx) => {
        const ok = ctx.store.forgetFact(input.id);
        if (!ok) throw new ToolError("no such fact");
        audit(ctx, "forget_fact", { id: input.id });
        return { deleted: true };
      },
    ),
    tool(
      "add_person",
      "Record or update someone in the user's life. Use trusted=true only for people the user relies on in hard moments. Never store phone numbers.",
      z.object({
        name: z.string(),
        relation: z.string().nullable(),
        notes: z.string().nullable(),
        trusted: z.boolean().nullable(),
      }),
      (input, ctx) => {
        const name = guardText(input.name, "name");
        const notes = input.notes === null ? null : guardText(input.notes, "notes");
        const p = ctx.store.upsertPerson(
          { name, relation: input.relation, notes, trusted: input.trusted },
          ctx.now().toISOString(),
        );
        audit(ctx, "add_person", { id: p.id });
        return { id: p.id, mentions: p.mentionCount };
      },
    ),
    tool(
      "add_commitment",
      "Note something the user said they will do or must do, optionally with a due date.",
      z.object({ text: z.string(), due_at: at.nullable() }),
      (input, ctx) => {
        const text = guardText(input.text, "text");
        const due = input.due_at === null ? null : parseWhen(input.due_at, ctx).toISOString();
        const id = ctx.store.addCommitment({
          text,
          dueAt: due,
          at: ctx.now().toISOString(),
          sourceMessageId: ctx.sourceMessageId ?? null,
        });
        audit(ctx, "add_commitment", { id, due });
        return { id };
      },
    ),
    tool(
      "close_commitment",
      "Close an open commitment: 'done' when the user did it, 'dropped' when it no longer matters. Do it as soon as you learn it, so you never chase something already settled.",
      z.object({ id: z.number().describe("Commitment id"), status: z.enum(["done", "dropped"]) }),
      (input, ctx) => {
        if (!ctx.store.closeCommitment(input.id, input.status)) throw new ToolError("no such open commitment");
        audit(ctx, "close_commitment", { id: input.id, status: input.status });
        return { id: input.id, status: input.status };
      },
    ),
  ];
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0.5));

/** JSON schema for the model; plain types only (no length or range keywords), the handlers enforce the limits. */
export function toolSpecs(tools: ToolDef[]): ToolSpec[] {
  return tools.map((t) => {
    const schema = z.toJSONSchema(t.schema) as Record<string, unknown>;
    delete schema.$schema;
    return { name: t.name, description: t.description, inputSchema: schema };
  });
}

/** Runs a tool call and always returns something the model can read, never throws. */
export function runTool(
  tools: ToolDef[],
  name: string,
  input: unknown,
  ctx: ToolContext,
): { content: string; isError: boolean } {
  const def = tools.find((t) => t.name === name);
  if (!def) return { content: JSON.stringify({ error: `unknown tool: ${name}` }), isError: true };
  try {
    return { content: JSON.stringify(def.execute(input, ctx) ?? { ok: true }), isError: false };
  } catch (err) {
    const message = err instanceof ToolError ? err.message : "tool failed";
    return { content: JSON.stringify({ error: message }), isError: true };
  }
}
