import { createHash } from "node:crypto";
import type { Cipher } from "./crypto.ts";
import type { Db } from "./database.ts";

export type Role = "user" | "pulse";
export type MessageSource = "chat" | "reply" | "spontaneous" | "scheduled" | "reminder" | "system";
export type FactStatus = "active" | "outdated" | "contradicted";
export type ActionKind = "message" | "reminder" | "check" | "reply";
export type ActionStatus = "pending" | "done" | "cancelled" | "skipped" | "failed";
export type Actor = "user" | "pulse" | "system";

export interface Message {
  id: number;
  role: Role;
  text: string;
  source: MessageSource;
  createdAt: string;
  handled: boolean;
  deliveredAt: string | null;
  readAt: string | null;
}

export interface Fact {
  id: number;
  category: string;
  subject: string;
  value: string;
  confidence: number;
  importance: number;
  status: FactStatus;
  firstSeen: string;
  lastConfirmed: string;
  lastUsed: string | null;
  sourceMessageId: number | null;
  supersededBy: number | null;
}

export interface Person {
  id: number;
  name: string;
  relation: string | null;
  notes: string | null;
  mentionCount: number;
  lastMentioned: string | null;
  trusted: boolean;
  createdAt: string;
}

export interface Commitment {
  id: number;
  text: string;
  dueAt: string | null;
  status: "open" | "done" | "dropped";
  createdAt: string;
}

export interface Episode {
  id: number;
  summary: string;
  mood: number | null;
  importance: number;
  occurredAt: string;
}

export interface ScheduledAction {
  id: number;
  kind: ActionKind;
  dueAt: string;
  recurrence: string | null;
  intent: string;
  reason: string | null;
  createdBy: Actor;
  status: ActionStatus;
  attempts: number;
  refMessageId: number | null;
  createdAt: string;
  lastRunAt: string | null;
}

export interface PulseState {
  mood: number;
  energy: number;
  availability: "free" | "busy";
  updatedAt: string;
  lastUserMessageAt: string | null;
  lastSpontaneousAt: string | null;
  lastInitiativeCheckAt: string | null;
  lastConsolidationDay: string | null;
}

export interface LogEntry {
  id: number;
  at: string;
  kind: string;
  detail: string | null;
  reason: string | null;
}

export type AttachmentKind = "image" | "pdf" | "text";

export interface AttachmentMeta {
  id: number;
  messageId: number | null;
  kind: AttachmentKind;
  mime: string;
  name: string | null;
  size: number;
}

export interface Passkey {
  id: number;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

type Row = Record<string, unknown>;

const bool = (v: unknown): boolean => Number(v) === 1;
const str = (v: unknown): string => String(v);
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** All persistence goes through here; sensitive columns are encrypted on write and decrypted on read. */
export class Store {
  readonly db: Db;
  readonly #c: Cipher;

  constructor(db: Db, cipher: Cipher) {
    this.db = db;
    this.#c = cipher;
  }

  // ---- messages -----------------------------------------------------------

  addMessage(input: {
    role: Role;
    text: string;
    source: MessageSource;
    at: string;
    handled?: boolean;
  }): number {
    const handled = input.handled ?? input.role === "pulse";
    const res = this.db
      .prepare("INSERT INTO messages (role, content, source, created_at, handled) VALUES (?, ?, ?, ?, ?)")
      .run(input.role, this.#c.encrypt(input.text, "messages.content"), input.source, input.at, handled ? 1 : 0);
    return Number(res.lastInsertRowid);
  }

  #message(r: Row): Message {
    return {
      id: Number(r.id),
      role: str(r.role) as Role,
      text: this.#c.decrypt(str(r.content), "messages.content"),
      source: str(r.source) as MessageSource,
      createdAt: str(r.created_at),
      handled: bool(r.handled),
      deliveredAt: strOrNull(r.delivered_at),
      readAt: strOrNull(r.read_at),
    };
  }

  // ---- read receipts (user messages) ---------------------------------------

  /** Delivered: the character is "online". Without `id`, every user message not delivered yet. */
  markDelivered(at: string, id?: number): void {
    if (id === undefined) this.db.prepare("UPDATE messages SET delivered_at = ? WHERE role = 'user' AND delivered_at IS NULL").run(at);
    else this.db.prepare("UPDATE messages SET delivered_at = ? WHERE id = ? AND role = 'user' AND delivered_at IS NULL").run(at, id);
  }

  /** Read: the character actually read every user message up to `id` (reading implies delivery). */
  markReadUpTo(id: number, at: string): void {
    this.db
      .prepare(
        `UPDATE messages SET read_at = ?, delivered_at = COALESCE(delivered_at, ?)
         WHERE role = 'user' AND id <= ? AND read_at IS NULL`,
      )
      .run(at, at, id);
  }

  /** Receipt state of the latest user messages, so the app can update its check marks. */
  recentReceipts(n: number): { id: number; deliveredAt: string | null; readAt: string | null }[] {
    const rows = this.db
      .prepare("SELECT id, delivered_at, read_at FROM messages WHERE role = 'user' ORDER BY id DESC LIMIT ?")
      .all(n) as Row[];
    return rows.map((r) => ({ id: Number(r.id), deliveredAt: strOrNull(r.delivered_at), readAt: strOrNull(r.read_at) }));
  }

  getMessage(id: number): Message | null {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return r ? this.#message(r) : null;
  }

  /** Messages after `afterId` in chronological order; without `afterId`, the latest `limit` messages. */
  listMessages(opts: { afterId?: number; limit?: number } = {}): Message[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows =
      opts.afterId !== undefined
        ? (this.db.prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?").all(opts.afterId, limit) as Row[])
        : (this.db.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT ?").all(limit) as Row[]).reverse();
    return rows.map((r) => this.#message(r));
  }

  recentMessages(n: number): Message[] {
    return this.listMessages({ limit: n });
  }

  markHandled(id: number): void {
    this.db.prepare("UPDATE messages SET handled = 1 WHERE id = ?").run(id);
  }

  /** Marks every user message up to `id` as handled (a reply covers the whole burst). */
  markHandledUpTo(id: number): void {
    this.db.prepare("UPDATE messages SET handled = 1 WHERE role = 'user' AND id <= ?").run(id);
  }

  hasMessageAfter(role: Role, id: number): boolean {
    return this.db.prepare("SELECT 1 FROM messages WHERE role = ? AND id > ? LIMIT 1").get(role, id) !== undefined;
  }

  /** The user's messages since Pulse last wrote (a burst like "hey" / "you there?"). */
  userMessagesSinceLastPulse(limit = 20): Message[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE role = 'user'
           AND id > COALESCE((SELECT MAX(id) FROM messages WHERE role = 'pulse'), 0)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.reverse().map((r) => this.#message(r));
  }

  unhandledUserMessagesBefore(iso: string): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE role = 'user' AND handled = 0 AND created_at <= ? ORDER BY id ASC")
      .all(iso) as Row[];
    return rows.map((r) => this.#message(r));
  }

  countMessagesSince(sources: MessageSource[], sinceIso: string): number {
    const marks = sources.map(() => "?").join(",");
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE role = 'pulse' AND source IN (${marks}) AND created_at >= ?`)
      .get(...sources, sinceIso) as Row;
    return Number(r.n);
  }

  // ---- facts --------------------------------------------------------------

  #fact(r: Row): Fact {
    return {
      id: Number(r.id),
      category: str(r.category),
      subject: this.#c.decrypt(str(r.subject), "facts.subject"),
      value: this.#c.decrypt(str(r.value), "facts.value"),
      confidence: Number(r.confidence),
      importance: Number(r.importance),
      status: str(r.status) as FactStatus,
      firstSeen: str(r.first_seen),
      lastConfirmed: str(r.last_confirmed),
      lastUsed: strOrNull(r.last_used),
      sourceMessageId: numOrNull(r.source_message_id),
      supersededBy: numOrNull(r.superseded_by),
    };
  }

  addFact(input: {
    category: string;
    subject: string;
    value: string;
    confidence?: number;
    importance?: number;
    at: string;
    sourceMessageId?: number | null;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO facts (category, subject, value, confidence, importance, first_seen, last_confirmed, source_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.category,
        this.#c.encrypt(input.subject, "facts.subject"),
        this.#c.encrypt(input.value, "facts.value"),
        input.confidence ?? 0.7,
        input.importance ?? 0.5,
        input.at,
        input.at,
        input.sourceMessageId ?? null,
      );
    return Number(res.lastInsertRowid);
  }

  getFact(id: number): Fact | null {
    const r = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id) as Row | undefined;
    return r ? this.#fact(r) : null;
  }

  listFacts(status: FactStatus | "all" = "active"): Fact[] {
    const rows = (
      status === "all"
        ? this.db.prepare("SELECT * FROM facts ORDER BY importance DESC, last_confirmed DESC").all()
        : this.db
            .prepare("SELECT * FROM facts WHERE status = ? ORDER BY importance DESC, last_confirmed DESC")
            .all(status)
    ) as Row[];
    return rows.map((r) => this.#fact(r));
  }

  /** Replaces a fact's value: the old row is kept as 'outdated' and points to the new one. */
  supersedeFact(id: number, newValue: string, confidence: number, at: string): number | null {
    const old = this.getFact(id);
    if (!old || old.status !== "active") return null;
    const newId = this.addFact({
      category: old.category,
      subject: old.subject,
      value: newValue,
      confidence,
      importance: old.importance,
      at,
      sourceMessageId: old.sourceMessageId,
    });
    this.db.prepare("UPDATE facts SET status = 'outdated', superseded_by = ? WHERE id = ?").run(newId, id);
    return newId;
  }

  confirmFact(id: number, at: string): void {
    this.db.prepare("UPDATE facts SET last_confirmed = ? WHERE id = ?").run(at, id);
  }

  touchFact(id: number, at: string): void {
    this.db.prepare("UPDATE facts SET last_used = ? WHERE id = ?").run(at, id);
  }

  setFactImportance(id: number, importance: number): void {
    this.db.prepare("UPDATE facts SET importance = ? WHERE id = ?").run(importance, id);
  }

  setFactStatus(id: number, status: FactStatus): void {
    this.db.prepare("UPDATE facts SET status = ? WHERE id = ?").run(status, id);
  }

  /** Real deletion ("forget this"): the fact and every earlier or later version of it. */
  forgetFact(id: number): boolean {
    const res = this.db
      .prepare(
        `WITH RECURSIVE chain(id) AS (
           SELECT id FROM facts WHERE id = ?
           UNION SELECT f.id FROM facts f JOIN chain c ON f.superseded_by = c.id
           UNION SELECT f.superseded_by FROM facts f JOIN chain c ON f.id = c.id WHERE f.superseded_by IS NOT NULL
         )
         DELETE FROM facts WHERE id IN (SELECT id FROM chain)`,
      )
      .run(id);
    const deleted = Number(res.changes) > 0;
    if (deleted) this.#purgeJournal();
    return deleted;
  }

  /**
   * After a deletion, moves the write-ahead log into the database and empties it, so the deleted
   * ciphertext does not linger in the -wal file (secure_delete already zeroes the freed pages).
   */
  #purgeJournal(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // a busy checkpoint is retried by SQLite later; the data stays encrypted meanwhile
    }
  }

  // ---- people -------------------------------------------------------------

  #person(r: Row): Person {
    return {
      id: Number(r.id),
      name: this.#c.decrypt(str(r.name), "people.name"),
      relation: this.#c.decryptNullable(strOrNull(r.relation), "people.relation"),
      notes: this.#c.decryptNullable(strOrNull(r.notes), "people.notes"),
      mentionCount: Number(r.mention_count),
      lastMentioned: strOrNull(r.last_mentioned),
      trusted: bool(r.trusted),
      createdAt: str(r.created_at),
    };
  }

  listPeople(): Person[] {
    const rows = this.db.prepare("SELECT * FROM people ORDER BY mention_count DESC, id ASC").all() as Row[];
    return rows.map((r) => this.#person(r));
  }

  findPerson(name: string): Person | null {
    const wanted = name.trim().toLowerCase();
    return this.listPeople().find((p) => p.name.trim().toLowerCase() === wanted) ?? null;
  }

  /** Creates the person or updates the provided fields; every call counts as a mention. */
  upsertPerson(
    input: { name: string; relation?: string | null; notes?: string | null; trusted?: boolean | null },
    at: string,
  ): Person {
    const existing = this.findPerson(input.name);
    if (!existing) {
      const res = this.db
        .prepare(
          `INSERT INTO people (name, relation, notes, mention_count, last_mentioned, trusted, created_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          this.#c.encrypt(input.name.trim(), "people.name"),
          this.#c.encryptNullable(input.relation, "people.relation"),
          this.#c.encryptNullable(input.notes, "people.notes"),
          at,
          input.trusted ? 1 : 0,
          at,
        );
      return this.#person(this.db.prepare("SELECT * FROM people WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
    }
    this.db
      .prepare(
        `UPDATE people SET relation = ?, notes = ?, trusted = ?, mention_count = mention_count + 1,
         last_mentioned = ? WHERE id = ?`,
      )
      .run(
        this.#c.encryptNullable(input.relation ?? existing.relation, "people.relation"),
        this.#c.encryptNullable(input.notes ?? existing.notes, "people.notes"),
        (input.trusted ?? existing.trusted) ? 1 : 0,
        at,
        existing.id,
      );
    return this.#person(this.db.prepare("SELECT * FROM people WHERE id = ?").get(existing.id) as Row);
  }

  forgetPerson(id: number): boolean {
    const deleted = Number(this.db.prepare("DELETE FROM people WHERE id = ?").run(id).changes) > 0;
    if (deleted) this.#purgeJournal();
    return deleted;
  }

  // ---- commitments --------------------------------------------------------

  addCommitment(input: { text: string; dueAt?: string | null; at: string; sourceMessageId?: number | null }): number {
    const res = this.db
      .prepare("INSERT INTO commitments (text, due_at, created_at, source_message_id) VALUES (?, ?, ?, ?)")
      .run(this.#c.encrypt(input.text, "commitments.text"), input.dueAt ?? null, input.at, input.sourceMessageId ?? null);
    return Number(res.lastInsertRowid);
  }

  listCommitments(status: "open" | "done" | "dropped" = "open"): Commitment[] {
    const rows = this.db
      .prepare("SELECT * FROM commitments WHERE status = ? ORDER BY due_at IS NULL, due_at ASC, id ASC")
      .all(status) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      text: this.#c.decrypt(str(r.text), "commitments.text"),
      dueAt: strOrNull(r.due_at),
      status: str(r.status) as Commitment["status"],
      createdAt: str(r.created_at),
    }));
  }

  setCommitmentStatus(id: number, status: "open" | "done" | "dropped"): void {
    this.db.prepare("UPDATE commitments SET status = ? WHERE id = ?").run(status, id);
  }

  /** Closes an open commitment; false when there is no open commitment with this id. */
  closeCommitment(id: number, status: "done" | "dropped"): boolean {
    return Number(this.db.prepare("UPDATE commitments SET status = ? WHERE id = ? AND status = 'open'").run(status, id).changes) > 0;
  }

  // ---- episodes -----------------------------------------------------------

  addEpisode(input: { summary: string; mood?: number | null; importance?: number; occurredAt: string; at: string }): number {
    const res = this.db
      .prepare("INSERT INTO episodes (summary, mood, importance, occurred_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(
        this.#c.encrypt(input.summary, "episodes.summary"),
        input.mood ?? null,
        input.importance ?? 0.5,
        input.occurredAt,
        input.at,
      );
    return Number(res.lastInsertRowid);
  }

  recentEpisodes(n: number): Episode[] {
    const rows = this.db.prepare("SELECT * FROM episodes ORDER BY occurred_at DESC LIMIT ?").all(n) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      summary: this.#c.decrypt(str(r.summary), "episodes.summary"),
      mood: numOrNull(r.mood),
      importance: Number(r.importance),
      occurredAt: str(r.occurred_at),
    }));
  }

  // ---- scheduled actions --------------------------------------------------

  #action(r: Row): ScheduledAction {
    return {
      id: Number(r.id),
      kind: str(r.kind) as ActionKind,
      dueAt: str(r.due_at),
      recurrence: strOrNull(r.recurrence),
      intent: this.#c.decrypt(str(r.intent), "scheduled_actions.intent"),
      reason: this.#c.decryptNullable(strOrNull(r.reason), "scheduled_actions.reason"),
      createdBy: str(r.created_by) as Actor,
      status: str(r.status) as ActionStatus,
      attempts: Number(r.attempts),
      refMessageId: numOrNull(r.ref_message_id),
      createdAt: str(r.created_at),
      lastRunAt: strOrNull(r.last_run_at),
    };
  }

  addAction(input: {
    kind: ActionKind;
    dueAt: string;
    recurrence?: string | null;
    intent: string;
    reason?: string | null;
    createdBy: Actor;
    refMessageId?: number | null;
    at: string;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO scheduled_actions (kind, due_at, recurrence, intent, reason, created_by, ref_message_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.kind,
        input.dueAt,
        input.recurrence ?? null,
        this.#c.encrypt(input.intent, "scheduled_actions.intent"),
        this.#c.encryptNullable(input.reason, "scheduled_actions.reason"),
        input.createdBy,
        input.refMessageId ?? null,
        input.at,
      );
    return Number(res.lastInsertRowid);
  }

  getAction(id: number): ScheduledAction | null {
    const r = this.db.prepare("SELECT * FROM scheduled_actions WHERE id = ?").get(id) as Row | undefined;
    return r ? this.#action(r) : null;
  }

  listPendingActions(): ScheduledAction[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_actions WHERE status = 'pending' ORDER BY due_at ASC, id ASC")
      .all() as Row[];
    return rows.map((r) => this.#action(r));
  }

  dueActions(nowIso: string): ScheduledAction[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_actions WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC, id ASC")
      .all(nowIso) as Row[];
    return rows.map((r) => this.#action(r));
  }

  countPendingActions(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM scheduled_actions WHERE status = 'pending'").get() as Row).n);
  }

  updateActionTiming(id: number, dueAt: string, intent?: string): void {
    if (intent !== undefined) {
      this.db
        .prepare("UPDATE scheduled_actions SET due_at = ?, intent = ? WHERE id = ?")
        .run(dueAt, this.#c.encrypt(intent, "scheduled_actions.intent"), id);
    } else {
      this.db.prepare("UPDATE scheduled_actions SET due_at = ? WHERE id = ?").run(dueAt, id);
    }
  }

  /** Drops delayed replies that have not gone out yet; returns how many were dropped. */
  skipPendingReplies(at: string): number {
    const res = this.db
      .prepare("UPDATE scheduled_actions SET status = 'skipped', last_run_at = ? WHERE status = 'pending' AND kind = 'reply'")
      .run(at);
    return Number(res.changes);
  }

  finishAction(id: number, status: ActionStatus, at: string): void {
    this.db.prepare("UPDATE scheduled_actions SET status = ?, last_run_at = ? WHERE id = ?").run(status, at, id);
  }

  /** Keeps the action pending but moves it to its next occurrence. */
  rescheduleAction(id: number, nextDueAt: string, at: string): void {
    this.db
      .prepare("UPDATE scheduled_actions SET due_at = ?, last_run_at = ?, attempts = 0 WHERE id = ?")
      .run(nextDueAt, at, id);
  }

  bumpAttempts(id: number): number {
    this.db.prepare("UPDATE scheduled_actions SET attempts = attempts + 1 WHERE id = ?").run(id);
    return Number((this.db.prepare("SELECT attempts FROM scheduled_actions WHERE id = ?").get(id) as Row).attempts);
  }

  // ---- state --------------------------------------------------------------

  getState(fallback: () => PulseState): PulseState {
    const r = this.db.prepare("SELECT * FROM pulse_state WHERE id = 1").get() as Row | undefined;
    if (!r) {
      const s = fallback();
      this.saveState(s);
      return s;
    }
    return {
      mood: Number(r.mood),
      energy: Number(r.energy),
      availability: str(r.availability) as PulseState["availability"],
      updatedAt: str(r.updated_at),
      lastUserMessageAt: strOrNull(r.last_user_message_at),
      lastSpontaneousAt: strOrNull(r.last_spontaneous_at),
      lastInitiativeCheckAt: strOrNull(r.last_initiative_check_at),
      lastConsolidationDay: strOrNull(r.last_consolidation_day),
    };
  }

  saveState(s: PulseState): void {
    this.db
      .prepare(
        `INSERT INTO pulse_state (id, mood, energy, availability, updated_at, last_user_message_at,
           last_spontaneous_at, last_initiative_check_at, last_consolidation_day)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET mood = excluded.mood, energy = excluded.energy,
           availability = excluded.availability, updated_at = excluded.updated_at,
           last_user_message_at = excluded.last_user_message_at,
           last_spontaneous_at = excluded.last_spontaneous_at,
           last_initiative_check_at = excluded.last_initiative_check_at,
           last_consolidation_day = excluded.last_consolidation_day`,
      )
      .run(
        s.mood,
        s.energy,
        s.availability,
        s.updatedAt,
        s.lastUserMessageAt,
        s.lastSpontaneousAt,
        s.lastInitiativeCheckAt,
        s.lastConsolidationDay,
      );
  }

  /** Presence: the last moment the character was "online". Kept apart from the state record. */
  touchOnline(at: string): void {
    this.db.prepare("UPDATE pulse_state SET last_online_at = ? WHERE id = 1").run(at);
  }

  lastOnlineAt(): string | null {
    const r = this.db.prepare("SELECT last_online_at FROM pulse_state WHERE id = 1").get() as Row | undefined;
    return r ? strOrNull(r.last_online_at) : null;
  }

  // ---- attachments --------------------------------------------------------

  addAttachment(a: { kind: AttachmentKind; mime: string; name: string | null; data: Uint8Array }, at: string): number {
    const res = this.db
      .prepare("INSERT INTO attachments (kind, mime, name, data, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(a.kind, a.mime, this.#c.encryptNullable(a.name, "attachments.name"), this.#c.encryptBytes(a.data, "attachments.data"), a.data.length, at);
    return Number(res.lastInsertRowid);
  }

  /** Links uploads to the message that carries them; returns how many were linked (already linked ones are ignored). */
  linkAttachments(ids: number[], messageId: number): number {
    let n = 0;
    for (const id of ids) {
      n += Number(this.db.prepare("UPDATE attachments SET message_id = ? WHERE id = ? AND message_id IS NULL").run(messageId, id).changes);
    }
    return n;
  }

  #attachmentMeta(r: Row): AttachmentMeta {
    return {
      id: Number(r.id),
      messageId: numOrNull(r.message_id),
      kind: str(r.kind) as AttachmentKind,
      mime: str(r.mime),
      name: this.#c.decryptNullable(strOrNull(r.name), "attachments.name"),
      size: Number(r.size),
    };
  }

  getAttachment(id: number): (AttachmentMeta & { data: Buffer }) | null {
    const r = this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as Row | undefined;
    if (!r) return null;
    return { ...this.#attachmentMeta(r), data: this.#c.decryptBytes(r.data as Uint8Array, "attachments.data") };
  }

  /** Metadata (no bytes) of the files attached to these messages. */
  attachmentsFor(messageIds: number[]): Map<number, AttachmentMeta[]> {
    const out = new Map<number, AttachmentMeta[]>();
    if (messageIds.length === 0) return out;
    const marks = messageIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT id, message_id, kind, mime, name, size FROM attachments WHERE message_id IN (${marks}) ORDER BY id`)
      .all(...messageIds) as Row[];
    for (const r of rows) {
      const meta = this.#attachmentMeta(r);
      const list = out.get(meta.messageId as number) ?? [];
      list.push(meta);
      out.set(meta.messageId as number, list);
    }
    return out;
  }

  /** Uploads never sent with a message. */
  purgeUnlinkedAttachments(beforeIso: string): number {
    return Number(this.db.prepare("DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?").run(beforeIso).changes);
  }

  // ---- audit log ----------------------------------------------------------

  log(kind: string, detail: string | null, reason: string | null, at: string): void {
    this.db
      .prepare("INSERT INTO agent_log (at, kind, detail, reason) VALUES (?, ?, ?, ?)")
      .run(at, kind, this.#c.encryptNullable(detail, "agent_log.detail"), this.#c.encryptNullable(reason, "agent_log.reason"));
  }

  recentLog(n: number): LogEntry[] {
    const rows = this.db.prepare("SELECT * FROM agent_log ORDER BY id DESC LIMIT ?").all(n) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      at: str(r.at),
      kind: str(r.kind),
      detail: this.#c.decryptNullable(strOrNull(r.detail), "agent_log.detail"),
      reason: this.#c.decryptNullable(strOrNull(r.reason), "agent_log.reason"),
    }));
  }

  // ---- sessions -----------------------------------------------------------

  /** Revokes a session until it would have expired anyway; expired revocations are purged. */
  revokeSession(sid: string, expiresAtIso: string, nowIso: string): void {
    this.db.prepare("DELETE FROM revoked_sessions WHERE expires_at <= ?").run(nowIso);
    this.db.prepare("INSERT OR IGNORE INTO revoked_sessions (sid, expires_at) VALUES (?, ?)").run(sid, expiresAtIso);
  }

  isSessionRevoked(sid: string): boolean {
    return this.db.prepare("SELECT 1 FROM revoked_sessions WHERE sid = ?").get(sid) !== undefined;
  }

  // ---- passkeys -----------------------------------------------------------

  addPasskey(p: { credentialId: string; publicKey: string; counter: number; transports: string[] }, at: string): void {
    this.db
      .prepare("INSERT INTO passkeys (credential_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(p.credentialId, p.publicKey, p.counter, JSON.stringify(p.transports), at);
  }

  listPasskeys(): Passkey[] {
    const rows = this.db.prepare("SELECT * FROM passkeys ORDER BY id").all() as Row[];
    return rows.map((r) => this.#passkey(r));
  }

  getPasskey(credentialId: string): Passkey | null {
    const r = this.db.prepare("SELECT * FROM passkeys WHERE credential_id = ?").get(credentialId) as Row | undefined;
    return r ? this.#passkey(r) : null;
  }

  hasPasskeys(): boolean {
    return this.db.prepare("SELECT 1 FROM passkeys LIMIT 1").get() !== undefined;
  }

  touchPasskey(credentialId: string, counter: number, at: string): void {
    this.db.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE credential_id = ?").run(counter, at, credentialId);
  }

  deletePasskey(id: number): boolean {
    return Number(this.db.prepare("DELETE FROM passkeys WHERE id = ?").run(id).changes) > 0;
  }

  #passkey(r: Row): Passkey {
    return {
      id: Number(r.id),
      credentialId: str(r.credential_id),
      publicKey: str(r.public_key),
      counter: Number(r.counter),
      transports: r.transports ? (JSON.parse(str(r.transports)) as string[]) : [],
      createdAt: str(r.created_at),
      lastUsedAt: strOrNull(r.last_used_at),
    };
  }

  // ---- push subscriptions -------------------------------------------------

  addPushSubscription(subscription: { endpoint: string }, at: string): void {
    const hash = createHash("sha256").update(subscription.endpoint).digest("hex");
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint_hash, subscription, created_at) VALUES (?, ?, ?)
         ON CONFLICT(endpoint_hash) DO UPDATE SET subscription = excluded.subscription`,
      )
      .run(hash, this.#c.encrypt(JSON.stringify(subscription), "push_subscriptions.subscription"), at);
  }

  listPushSubscriptions(): { endpoint: string; keys?: { p256dh: string; auth: string } }[] {
    const rows = this.db.prepare("SELECT subscription FROM push_subscriptions").all() as Row[];
    return rows.map(
      (r) =>
        JSON.parse(this.#c.decrypt(str(r.subscription), "push_subscriptions.subscription")) as {
          endpoint: string;
          keys?: { p256dh: string; auth: string };
        },
    );
  }

  removePushSubscription(endpoint: string): void {
    const hash = createHash("sha256").update(endpoint).digest("hex");
    this.db.prepare("DELETE FROM push_subscriptions WHERE endpoint_hash = ?").run(hash);
  }
}
