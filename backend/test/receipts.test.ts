import assert from "node:assert/strict";
import { test } from "node:test";
import { tick } from "../src/brain/heartbeat.ts";
import { previewOf } from "../src/channels/webpush.ts";
import type { CompleteResult } from "../src/llm/types.ts";
import { makeEnv, type Env } from "./helpers.ts";

const text = (t: string): CompleteResult => ({ text: t, toolCalls: [], stopReason: "end_turn" });
const structured = (extra: Record<string, unknown> = {}) => () => ({
  needs_answer: true, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false,
  fact_ops: [], people: [], mood: null, episode: null, write: false, intent: "", why: "",
  ...extra,
});

function setAvailability(env: Env, availability: "free" | "busy"): void {
  const s = env.store.getState(() => { throw new Error("no state"); });
  env.store.saveState({ ...s, availability, updatedAt: env.clock.now.toISOString() });
}

const receipt = (env: Env, id: number) => {
  const m = env.store.getMessage(id);
  return { delivered: m?.deliveredAt !== null, read: m?.readAt !== null };
};

test("receipts: an immediate reply reads the message before typing", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("hey"));
    const id = env.brain.receive("hello");
    assert.deepEqual(receipt(env, id), { delivered: true, read: false }, "Pulse is online: two grey ticks");
    await env.brain.processInbound(id);
    assert.deepEqual(receipt(env, id), { delivered: true, read: true });
  } finally {
    env.cleanup();
  }
});

test("receipts: a delayed reply leaves the message unread until Pulse gets to it", async () => {
  const env = makeEnv({}, 0.05);
  try {
    env.llm.setStructured(structured({ needs_answer: false }));
    env.llm.setComplete(() => text("sorry, was out"));
    const id = env.brain.receive("random thought");
    await env.brain.processInbound(id);
    assert.equal(env.store.listMessages().length, 1, "no reply yet");
    assert.equal(receipt(env, id).read, false);
    env.clock.now = new Date(env.clock.now.getTime() + 16 * 60_000);
    await tick(env.brain, env.clock.now);
    assert.equal(receipt(env, id).read, true);
    assert.ok(Date.parse(env.store.getMessage(id)?.readAt ?? "") >= Date.parse(env.store.getMessage(id)?.createdAt ?? "") + 15 * 60_000);
  } finally {
    env.cleanup();
  }
});

test("receipts: a plain acknowledgement is read (seen) without an answer", async () => {
  const env = makeEnv({}, 0.1);
  try {
    env.llm.setStructured(structured({ needs_answer: false, acknowledgement_only: true }));
    const id = env.brain.receive("ok");
    await env.brain.processInbound(id);
    assert.equal(env.store.listMessages().length, 1);
    assert.deepEqual(receipt(env, id), { delivered: true, read: true });
  } finally {
    env.cleanup();
  }
});

test("receipts: while Pulse is busy a message stays at one tick, and is delivered once it is free", async () => {
  const env = makeEnv();
  try {
    env.brain.receive("warm up"); // creates the state row
    setAvailability(env, "busy");
    const id = env.brain.receive("are you there");
    assert.deepEqual(receipt(env, id), { delivered: false, read: false });
    setAvailability(env, "free");
    env.store.markHandled(id); // keep the heartbeat from answering: only delivery is under test
    await tick(env.brain, env.clock.now);
    assert.deepEqual(receipt(env, id), { delivered: true, read: false });
  } finally {
    env.cleanup();
  }
});

test("the notification preview is short and cut on a word", () => {
  assert.equal(previewOf("  salut   toi \n ça va ?"), "salut toi ça va ?");
  const long = "mot ".repeat(60);
  const p = previewOf(long);
  assert.ok(p.length <= 121 && p.endsWith("…") && !p.includes("  "));
  assert.equal(p.slice(0, -1).trimEnd(), p.slice(0, -1));
});
