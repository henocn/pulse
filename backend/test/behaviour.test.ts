import assert from "node:assert/strict";
import { test } from "node:test";
import { styleNote, toTurns } from "../src/brain/conversation.ts";
import { tick } from "../src/brain/heartbeat.ts";
import { applyExtraction } from "../src/brain/memory.ts";
import type { Message } from "../src/db/store.ts";
import type { CompleteRequest, CompleteResult } from "../src/llm/types.ts";
import { makeEnv } from "./helpers.ts";

const text = (t: string): CompleteResult => ({ text: t, toolCalls: [], stopReason: "end_turn" });
const structured = (extra: Record<string, unknown> = {}) => () => ({
  needs_answer: true, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false,
  fact_ops: [], people: [], mood: null, episode: null, write: false, intent: "", why: "",
  ...extra,
});
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

test("a reply written next to a tool call is sent even if nothing follows the tool result", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete((_req, i) =>
      i === 0
        ? { text: "ok, je te le rappelle à 9h", stopReason: "tool_use", toolCalls: [{ id: "t1", name: "list_scheduled", input: {} }] }
        : text(""),
    );
    await env.brain.processInbound(env.brain.receive("rappelle-moi demain 9h"));
    assert.equal(env.store.listMessages().at(-1)?.text, "ok, je te le rappelle à 9h");
  } finally {
    env.cleanup();
  }
});

test("a reply never ends in silence by accident: the model gets a second chance", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete((_req, i) => (i === 0 ? text("[silence]") : text("mon conseil : écris-lui ce matin")));
    await env.brain.processInbound(env.brain.receive("tu as un conseil pour moi ?"));
    assert.equal(env.store.listMessages().at(-1)?.text, "mon conseil : écris-lui ce matin");
    const retry = env.llm.completeCalls[1]?.turns.at(-1);
    assert.ok(retry?.role === "user" && /about to say nothing/.test(retry.text));
  } finally {
    env.cleanup();
  }
});

test("a bare acknowledgement can still stay unanswered after the second chance", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("[silence]"));
    await env.brain.processInbound(env.brain.receive("ok"));
    assert.equal(env.store.listMessages().length, 1);
    assert.equal(env.llm.completeCalls.length, 2);
  } finally {
    env.cleanup();
  }
});

test("two replies are never written at the same time, and a request never ends with our own message", async () => {
  const env = makeEnv();
  try {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    env.llm.setStructured(structured());
    env.llm.setComplete(async (_req, i) => {
      if (i === 0) await gate;
      return text(`answer ${i}`);
    });
    const a = env.brain.compose({ kind: "reply", source: "chat" });
    const b = env.brain.compose({ kind: "reply", source: "chat" });
    env.brain.receive("hmm");
    release();
    await Promise.all([a, b]);
    assert.equal(env.llm.completeCalls.length, 1, "the second composition saw the answer and stopped");
    for (const call of env.llm.completeCalls as CompleteRequest[]) assert.notEqual(call.turns.at(-1)?.role, "assistant");
  } finally {
    env.cleanup();
  }
});

test("style nudges: no question after two questions, short answer to a short message", () => {
  const m = (id: number, role: "user" | "pulse", t: string): Message => ({
    id, role, text: t, source: "chat", createdAt: "", handled: true, deliveredAt: null, readAt: null,
  });
  const note = styleNote([m(1, "pulse", "ça va ?"), m(2, "user", "oui"), m(3, "pulse", "et toi, tu fais quoi ?"), m(4, "user", "rien")]);
  assert.match(note ?? "", /ask nothing/);
  assert.match(note ?? "", /short/);
  assert.equal(styleNote([m(1, "pulse", "cool."), m(2, "user", "x".repeat(80))]), null);
});

test("style nudges: answers follow the user's own message length and shrink after long ones", () => {
  const m = (id: number, role: "user" | "pulse", t: string): Message => ({
    id, role, text: t, source: "chat", createdAt: "", handled: true, deliveredAt: null, readAt: null,
  });
  const long = "y".repeat(250);
  const note = styleNote([m(1, "user", "a".repeat(40)), m(2, "pulse", long), m(3, "user", "b".repeat(40)), m(4, "pulse", long), m(5, "user", "c".repeat(40))]);
  assert.match(note ?? "", /about 40 characters/);
  assert.match(note ?? "", /under about 80 characters/);
  assert.match(note ?? "", /too long/);
});

test("reading takes a moment: the ticks turn blue after the read delay, then Pulse types", async () => {
  const env = makeEnv();
  const order: string[] = [];
  try {
    env.brain.deps.sleep = async (ms) => {
      const id = env.store.listMessages()[0]?.id ?? 0;
      order.push(`sleep ${ms > 0 ? "x" : 0} read=${env.store.getMessage(id)?.readAt !== null} typing=${env.brain.presence(env.clock.now).typing}`);
    };
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("salut"));
    await env.brain.processInbound(env.brain.receive("salut"));
    assert.deepEqual(order, ["sleep x read=false typing=false", "sleep x read=true typing=true"]);
    assert.equal(env.brain.presence(env.clock.now).typing, false);
  } finally {
    env.cleanup();
  }
});

test("presence: online when available, asleep during quiet hours, with the last time seen", () => {
  const env = makeEnv({ PULSE_QUIET_START_HOUR: "23", PULSE_QUIET_END_HOUR: "7" });
  try {
    env.brain.receive("hello"); // 12:00 UTC, available
    assert.equal(env.brain.presence(env.clock.now).online, true);
    const night = new Date("2026-03-10T23:30:00Z");
    const p = env.brain.presence(night);
    assert.equal(p.online, false);
    assert.equal(p.lastSeenAt, "2026-03-10T12:00:00.000Z");
  } finally {
    env.cleanup();
  }
});

test("photos reach the model as images; older files become a short note", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("jolie photo"));
    const ids = [1, 2, 3, 4].map(() => env.store.addAttachment({ kind: "image", mime: "image/jpeg", name: null, data: JPEG }, "2026-03-10T12:00:00Z"));
    for (const id of ids) env.brain.receive("", [id]);
    await env.brain.compose({ kind: "reply", source: "chat" });
    await env.brain.idle();
    const turn = env.llm.completeCalls[0]?.turns.find((t) => t.role === "user");
    assert.ok(turn && turn.role === "user");
    assert.equal(turn.attachments?.length, 3, "only the three most recent files are sent in full");
    assert.equal(turn.attachments?.[0]?.kind, "image");
    assert.match(turn.text, /photo sent earlier; you can no longer see it/);
  } finally {
    env.cleanup();
  }
});

test("toTurns merges the files of consecutive user messages", () => {
  const m = (id: number): Message => ({ id, role: "user", text: `m${id}`, source: "chat", createdAt: "", handled: true, deliveredAt: null, readAt: null });
  const media = new Map([
    [1, { notes: [], attachments: [{ kind: "text" as const, text: "a" }] }],
    [2, { notes: ["[internal: photo sent]"], attachments: [] }],
  ]);
  const turns = toTurns([m(1), m(2)], undefined, media);
  assert.equal(turns.length, 1);
  assert.ok(turns[0]?.role === "user");
  assert.equal(turns[0].attachments?.length, 1);
  assert.match(turns[0].text, /\[internal: photo sent\]\nm2/);
});

test("initiative checks happen at random moments, not every N minutes", async () => {
  const env = makeEnv({ PULSE_INITIATIVE_CHECK_MINUTES: "20", PULSE_MIN_SILENCE_BEFORE_INITIATIVE_MINUTES: "0", PULSE_MIN_GAP_SPONTANEOUS_MINUTES: "0" }, 0.99);
  try {
    env.llm.setStructured(structured({ write: false, why: "nothing" }));
    env.brain.receive("hello");
    env.store.markHandled(env.store.listMessages()[0]?.id ?? 0);
    const s = env.store.getState(() => { throw new Error(); });
    env.store.saveState({ ...s, lastInitiativeCheckAt: new Date(env.clock.now.getTime() - 15 * 60_000).toISOString() });
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none", "unlucky draw: no check yet");
    env.store.saveState({ ...env.store.getState(() => s), lastInitiativeCheckAt: new Date(env.clock.now.getTime() - 41 * 60_000).toISOString() });
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "silent", "past twice the interval it always thinks about it");
  } finally {
    env.cleanup();
  }
});

test("episodes: at most one every two hours", () => {
  const env = makeEnv();
  try {
    const ex = { fact_ops: [], people: [], mood: 0.6, episode: "moved to a new flat" };
    assert.equal(applyExtraction(env.store, ex, "2026-03-10T12:00:00Z", null).episodes, 1);
    assert.equal(applyExtraction(env.store, { ...ex, episode: "same evening, another one" }, "2026-03-10T13:00:00Z", null).episodes, 0);
    assert.equal(applyExtraction(env.store, { ...ex, episode: "next day" }, "2026-03-11T09:00:00Z", null).episodes, 1);
  } finally {
    env.cleanup();
  }
});
