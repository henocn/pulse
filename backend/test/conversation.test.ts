import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseReply, toTurns } from "../src/brain/conversation.ts";
import { tick } from "../src/brain/heartbeat.ts";
import { FakeLlm } from "../src/llm/fake.ts";
import type { CompleteResult } from "../src/llm/types.ts";
import { makeEnv } from "./helpers.ts";

const text = (t: string): CompleteResult => ({ text: t, toolCalls: [], stopReason: "end_turn" });

/** Structured answer that satisfies every schema the brain uses (the fake parses with the requested schema). */
const structured = (extra: Record<string, unknown> = {}) => () => ({
  needs_answer: true, answers_your_question: false,
  urgent: false,
  distress: false,
  acknowledgement_only: false,
  fact_ops: [],
  people: [],
  mood: null,
  episode: null,
  write: false,
  intent: "",
  why: "",
  ...extra,
});

test("parseReply: silence, splitting and the three-message cap", () => {
  assert.equal(parseReply("[silence]"), null);
  assert.equal(parseReply("  [SILENCE]  "), null);
  assert.equal(parseReply(""), null);
  assert.deepEqual(parseReply("one\n---\ntwo"), ["one", "two"]);
  assert.deepEqual(parseReply("a\n---\nb\n---\nc\n---\nd"), ["a", "b", "c\n\nd"]);
  assert.deepEqual(parseReply("not --- a separator"), ["not --- a separator"]);
});

test("toTurns merges consecutive messages and starts with the user", () => {
  const m = (id: number, role: "user" | "pulse", t: string) => ({ id, role, text: t, source: "chat" as const, createdAt: "", handled: true, deliveredAt: null, readAt: null });
  const turns = toTurns([m(1, "pulse", "hello"), m(2, "user", "a"), m(3, "user", "b"), m(4, "pulse", "c"), m(5, "pulse", "d")]);
  assert.deepEqual(turns, [
    { role: "user", text: "a\n\nb" },
    { role: "assistant", text: "c\n\nd" },
  ]);
});

test("toTurns stamps the user's messages with their local time, never Pulse's", () => {
  const m = (id: number, role: "user" | "pulse", t: string, at: string) => ({ id, role, text: t, source: "chat" as const, createdAt: at, handled: true, deliveredAt: null, readAt: null });
  const turns = toTurns(
    [
      m(1, "user", "tired today", "2026-03-09T20:00:00Z"),
      m(2, "user", "going to bed", "2026-03-09T20:02:00Z"),
      m(3, "pulse", "sleep well", "2026-03-09T20:03:00Z"),
      m(4, "user", "morning", "2026-03-10T07:30:00Z"),
      m(5, "user", "still here?", "2026-03-10T08:00:00Z"),
    ],
    "UTC",
  );
  assert.deepEqual(turns, [
    { role: "user", text: "[internal: sent mon 2026-03-09 20:00]\ntired today\n\ngoing to bed" },
    { role: "assistant", text: "sleep well" },
    { role: "user", text: "[internal: sent tue 2026-03-10 07:30]\nmorning\n\n[internal: sent tue 2026-03-10 08:00]\nstill here?" },
  ]);
});

test("a delayed reply knows it is late", async () => {
  const env = makeEnv({}, 0.05);
  try {
    env.llm.setStructured(structured({ needs_answer: false }));
    env.llm.setComplete(() => text("sorry, was busy"));
    await env.brain.processInbound(env.brain.receive("random thought"));
    env.clock.now = new Date(env.clock.now.getTime() + 50 * 60_000);
    await tick(env.brain, env.clock.now);
    const last = env.llm.completeCalls[0]?.turns.at(-1);
    assert.ok(last?.role === "user" && /answering about 50 minutes after/.test(last.text));
  } finally {
    env.cleanup();
  }
});

test("the fake model echoes the user's message, not the time stamp", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    const fresh = new FakeLlm();
    env.llm.setComplete((req) => fresh.complete(req));
    await env.brain.processInbound(env.brain.receive("bonjour"));
    assert.equal(env.store.listMessages().at(-1)?.text, "(fake model) you said: bonjour");
  } finally {
    env.cleanup();
  }
});

test("a user message gets a reply, a notification, and is marked handled", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("hey, I'm here"));
    const id = env.brain.receive("hello there");
    await env.brain.processInbound(id);
    await env.brain.idle();
    const msgs = env.store.listMessages();
    assert.deepEqual(msgs.map((m) => [m.role, m.text, m.source]), [
      ["user", "hello there", "chat"],
      ["pulse", "hey, I'm here", "chat"],
    ]);
    assert.equal(env.store.getMessage(id)?.handled, true);
    assert.equal(env.channel.count, 1);
    // processing the same message again does nothing
    await env.brain.processInbound(id);
    assert.equal(env.store.listMessages().length, 2);
  } finally {
    env.cleanup();
  }
});

test("the system prompt is split into a stable and a volatile part, with the user's name filled in", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("ok"));
    await env.brain.processInbound(env.brain.receive("hi"));
    const req = env.llm.completeCalls[0];
    assert.ok(req);
    assert.match(req.stableSystem, /Sam/);
    assert.doesNotMatch(req.stableSystem, /\{\{/);
    assert.match(req.stableSystem, /You are a test companion/);
    assert.match(req.volatileSystem, /Current time: .*2026-03-10 12:00/);
    assert.match(req.volatileSystem, /Known facts/);
    assert.equal(req.tier, "chat");
    assert.deepEqual(req.webSearch, { maxUses: 3 });
  } finally {
    env.cleanup();
  }
});

test("two messages in one answer are stored separately", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("first\n---\nsecond"));
    await env.brain.processInbound(env.brain.receive("hi"));
    assert.deepEqual(env.store.listMessages().filter((m) => m.role === "pulse").map((m) => m.text), ["first", "second"]);
    assert.equal(env.channel.count, 1);
  } finally {
    env.cleanup();
  }
});

test("[silence] sends nothing", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("[silence]"));
    const id = env.brain.receive("ok");
    await env.brain.processInbound(id);
    assert.equal(env.store.listMessages().length, 1);
    assert.equal(env.channel.count, 0);
    assert.equal(env.store.getMessage(id)?.handled, true);
  } finally {
    env.cleanup();
  }
});

test("tool loop: Pulse remembers a fact and sets a reminder, then answers", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete((_req, i) =>
      i === 0
        ? {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              { id: "t1", name: "remember_fact", input: { category: "family", subject: "mother", value: "lives far away", confidence: 0.8, importance: 0.7 } },
              { id: "t2", name: "create_reminder", input: { at: "2026-03-11T09:00:00Z", text: "call mum", recurrence: null } },
              { id: "t3", name: "remember_fact", input: { category: "other", subject: "wifi", value: "password is secret", confidence: 1, importance: 1 } },
            ],
          }
        : text("ok, I'll remind you tomorrow at 9"),
    );
    await env.brain.processInbound(env.brain.receive("I must call my mum tomorrow at 9"));
    // "family" is not a known category; the tool schema rejects it, so no fact is stored, but the reminder is
    assert.equal(env.store.listFacts("all").length, 0);
    assert.equal(env.store.listPendingActions().length, 1);
    const second = env.llm.completeCalls[1];
    const last = second?.turns[second.turns.length - 1];
    assert.equal(last?.role, "tool_results");
    if (last?.role === "tool_results") {
      assert.deepEqual(last.results.map((r) => r.isError), [true, false, true]);
    }
    assert.equal(env.store.listMessages().at(-1)?.text, "ok, I'll remind you tomorrow at 9");
  } finally {
    env.cleanup();
  }
});

test("a runaway tool loop is stopped", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => ({ text: "", stopReason: "tool_use", toolCalls: [{ id: "x", name: "list_scheduled", input: {} }] }));
    await env.brain.processInbound(env.brain.receive("hi"));
    assert.equal(env.llm.completeCalls.length, 6);
    assert.equal(env.store.listMessages().length, 1);
  } finally {
    env.cleanup();
  }
});

test("facts, people and moments are learned in the background", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(
      structured({
        fact_ops: [{ op: "add", fact_id: null, category: "preference", subject: "music", value: "likes jazz", confidence: 0.7, importance: 0.6 }],
        people: [{ name: "Maya", relation: "sister", notes: null }],
        episode: "talked about music",
        mood: 0.8,
      }),
    );
    env.llm.setComplete(() => text("nice"));
    await env.brain.processInbound(env.brain.receive("my sister Maya got me into jazz"));
    await env.brain.idle();
    assert.equal(env.store.listFacts()[0]?.value, "likes jazz");
    assert.equal(env.store.findPerson("maya")?.relation, "sister");
    assert.equal(env.store.recentEpisodes(5).length, 1);
  } finally {
    env.cleanup();
  }
});

test("a failed extraction does not break the conversation", async () => {
  const env = makeEnv();
  try {
    let n = 0;
    env.llm.setStructured((...args) => {
      if (n++ === 0) return structured()();
      void args;
      throw new Error("extraction down");
    });
    env.llm.setComplete(() => text("fine"));
    await env.brain.processInbound(env.brain.receive("hi"));
    await env.brain.idle();
    assert.equal(env.store.listMessages().length, 2);
    assert.ok(env.store.recentLog(10).some((l) => l.kind === "memory_update_failed"));
  } finally {
    env.cleanup();
  }
});

test("a delayed reply is scheduled and sent by the heartbeat", async () => {
  const env = makeEnv({}, 0.05);
  try {
    env.llm.setStructured(structured({ needs_answer: false }));
    env.llm.setComplete(() => text("sorry, was away"));
    const id = env.brain.receive("random thought");
    await env.brain.processInbound(id);
    assert.equal(env.store.listMessages().length, 1);
    const [action] = env.store.listPendingActions();
    assert.equal(action?.kind, "reply");
    const delay = new Date(action?.dueAt ?? 0).getTime() - env.clock.now.getTime();
    assert.ok(delay >= 5 * 60_000 && delay <= 15 * 60_000);

    await tick(env.brain, new Date(env.clock.now.getTime() + 60_000));
    assert.equal(env.store.listMessages().length, 1, "not due yet");

    env.clock.now = new Date(env.clock.now.getTime() + 16 * 60_000);
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.listMessages().at(-1)?.text, "sorry, was away");
    assert.equal(env.store.countPendingActions(), 0);
  } finally {
    env.cleanup();
  }
});

test("when the model is down, the reply is retried by the heartbeat", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    let calls = 0;
    env.llm.setComplete(() => {
      if (calls++ === 0) throw new Error("overloaded");
      return text("back");
    });
    await env.brain.processInbound(env.brain.receive("hello"));
    assert.equal(env.store.listMessages().length, 1);
    assert.equal(env.store.countPendingActions(), 1);
    env.clock.now = new Date(env.clock.now.getTime() + 3 * 60_000);
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.listMessages().at(-1)?.text, "back");
  } finally {
    env.cleanup();
  }
});

test("a burst of messages gets one reply, decided on the whole burst", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("yep, here"));
    const a = env.brain.receive("hey");
    const b = env.brain.receive("you there?");
    await env.brain.processInbound(a);
    assert.equal(env.llm.completeCalls.length, 0, "the older message does not answer on its own");
    assert.equal(env.store.getMessage(a)?.handled, true);
    await env.brain.processInbound(b);
    await env.brain.idle();
    assert.equal(env.store.listMessages().filter((m) => m.role === "pulse").length, 1);
    assert.match(env.llm.structuredCalls[0]?.user ?? "", /hey\nyou there\?/);
  } finally {
    env.cleanup();
  }
});

test("a new message replaces a delayed reply that has not gone out yet", async () => {
  const env = makeEnv({}, 0.05);
  try {
    env.llm.setStructured(structured({ needs_answer: false }));
    env.llm.setComplete(() => text("answer"));
    await env.brain.processInbound(env.brain.receive("random thought"));
    assert.equal(env.store.listPendingActions()[0]?.kind, "reply");

    env.llm.setStructured(structured({ needs_answer: true }));
    await env.brain.processInbound(env.brain.receive("actually, a question?"));
    assert.equal(env.store.countPendingActions(), 0, "the delayed reply was dropped");
    env.clock.now = new Date(env.clock.now.getTime() + 20 * 60_000);
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.listMessages().filter((m) => m.role === "pulse").length, 1);
  } finally {
    env.cleanup();
  }
});

test("a delayed reply is skipped when Pulse already answered after that message", async () => {
  const env = makeEnv();
  try {
    const id = env.brain.receive("hi");
    env.store.markHandled(id);
    env.store.addMessage({ role: "pulse", text: "hello", source: "chat", at: env.clock.now.toISOString() });
    env.store.addAction({ kind: "reply", dueAt: env.clock.now.toISOString(), intent: "reply", createdBy: "system", refMessageId: id, at: env.clock.now.toISOString() });
    await tick(env.brain, env.clock.now);
    assert.equal(env.llm.completeCalls.length, 0);
    assert.equal(env.store.listMessages().length, 2);
  } finally {
    env.cleanup();
  }
});

test("a reply cut by max_tokens is never sent; it is retried later", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    let calls = 0;
    env.llm.setComplete(() => (calls++ === 0 ? { text: "I was going to say som", toolCalls: [], stopReason: "max_tokens" } : text("all good")));
    await env.brain.processInbound(env.brain.receive("hello"));
    assert.equal(env.store.listMessages().length, 1, "the truncated text is not sent");
    assert.equal(env.llm.completeCalls[0]?.maxTokens, env.cfg.chatMaxTokens);
    env.clock.now = new Date(env.clock.now.getTime() + 3 * 60_000);
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.listMessages().at(-1)?.text, "all good");
  } finally {
    env.cleanup();
  }
});

test("autonomous runs cannot create new scheduled items", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("hey"));
    await env.brain.compose({ kind: "spontaneous", intent: "check in", why: "test" });
    const req = env.llm.completeCalls[0];
    const names = req?.tools.map((t) => t.name) ?? [];
    assert.ok(names.includes("remember_fact"));
    assert.ok(!names.includes("schedule_message") && !names.includes("create_reminder"));
    assert.equal(req?.webSearch, undefined);
    assert.equal(env.store.listMessages()[0]?.source, "spontaneous");
  } finally {
    env.cleanup();
  }
});

test("nothing readable is stored: every sensitive column is ciphertext, in the file too", async () => {
  const env = makeEnv();
  try {
    const secret = "zebra-quartz-7731";
    env.llm.setStructured(
      structured({
        fact_ops: [{ op: "add", fact_id: null, category: "preference", subject: "pet", value: `owns a ${secret}`, confidence: 0.9, importance: 0.5 }],
        people: [{ name: `Person${secret}`, relation: `friend-${secret}`, notes: `note ${secret}` }],
        episode: `episode ${secret}`,
      }),
    );
    env.llm.setComplete(() => text(`reply ${secret}`));
    await env.brain.processInbound(env.brain.receive(`message ${secret}`));
    await env.brain.idle();
    env.store.addAction({ kind: "message", dueAt: "2030-01-01T00:00:00Z", intent: `intent ${secret}`, reason: `reason ${secret}`, createdBy: "pulse", at: "2026-03-10T12:00:00Z" });
    env.store.addCommitment({ text: `commit ${secret}`, at: "2026-03-10T12:00:00Z" });
    env.store.log("x", `detail ${secret}`, `why ${secret}`, "2026-03-10T12:00:00Z");

    const columns: [string, string][] = [
      ["messages", "content"], ["facts", "subject"], ["facts", "value"], ["people", "name"], ["people", "relation"], ["people", "notes"],
      ["episodes", "summary"], ["scheduled_actions", "intent"], ["scheduled_actions", "reason"], ["commitments", "text"], ["agent_log", "detail"], ["agent_log", "reason"],
    ];
    for (const [table, col] of columns) {
      const rows = env.store.db.prepare(`SELECT ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`).all() as { v: string }[];
      assert.ok(rows.length > 0, `${table}.${col} has no rows to check`);
      for (const r of rows) {
        assert.ok(r.v.startsWith("enc1:"), `${table}.${col} is not encrypted`);
        assert.ok(!r.v.includes(secret), `${table}.${col} leaks plaintext`);
      }
    }
    env.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const f of [env.cfg.dbPath, `${env.cfg.dbPath}-wal`]) {
      if (existsSync(f)) assert.ok(!readFileSync(f).includes(secret), `${f} contains plaintext`);
    }
  } finally {
    env.cleanup();
  }
});
