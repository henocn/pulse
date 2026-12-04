import assert from "node:assert/strict";
import { test } from "node:test";
import { tick } from "../src/brain/heartbeat.ts";
import { defaultState } from "../src/brain/state.ts";
import type { CompleteResult } from "../src/llm/types.ts";
import { makeEnv, type Env } from "./helpers.ts";

const text = (t: string): CompleteResult => ({ text: t, toolCalls: [], stopReason: "end_turn" });
const iso = (d: Date): string => d.toISOString();
const at = (env: Env, s: string): void => {
  env.clock.now = new Date(s);
};

function structured(overrides: Record<string, unknown> = {}) {
  return () => ({
    needs_answer: true, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false,
    fact_ops: [], people: [], mood: null, episode: null,
    write: false, intent: "", why: "",
    ...overrides,
  });
}

function addAction(env: Env, kind: "message" | "reminder", dueAt: string, intent: string, recurrence: string | null = null): number {
  return env.store.addAction({ kind, dueAt, recurrence, intent, reason: "test", createdBy: "pulse", at: iso(env.clock.now) });
}

test("a due scheduled message is written with fresh context and sent once", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("did you call your mum?"));
    const id = addAction(env, "message", "2026-03-10T11:59:00Z", "ask whether the user called their mum");
    const r1 = await tick(env.brain, env.clock.now);
    assert.equal(r1.actionsRun, 1);
    assert.equal(env.store.getAction(id)?.status, "done");
    const m = env.store.listMessages();
    assert.deepEqual(m.map((x) => [x.role, x.source, x.text]), [["pulse", "scheduled", "did you call your mum?"]]);
    assert.match(env.llm.completeCalls[0]?.turns.at(-1) && JSON.stringify(env.llm.completeCalls[0].turns.at(-1)) || "", /ask whether the user called/);
    const r2 = await tick(env.brain, env.clock.now);
    assert.equal(r2.actionsRun, 0);
    assert.equal(env.store.listMessages().length, 1);
  } finally {
    env.cleanup();
  }
});

test("if the context changed, Pulse stays silent and the action is skipped", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("[silence]"));
    const id = addAction(env, "message", "2026-03-10T11:00:00Z", "ask whether the user called");
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.getAction(id)?.status, "skipped");
    assert.equal(env.store.listMessages().length, 0);
  } finally {
    env.cleanup();
  }
});

test("recurring actions are rescheduled instead of finished", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("morning check"));
    const id = addAction(env, "message", "2026-03-10T11:00:00Z", "daily check", "daily@09:00");
    await tick(env.brain, env.clock.now);
    const a = env.store.getAction(id);
    assert.equal(a?.status, "pending");
    assert.equal(a?.dueAt, "2026-03-11T09:00:00.000Z");
  } finally {
    env.cleanup();
  }
});

test("reminders ignore quiet hours; planned messages wait for the morning", async () => {
  const env = makeEnv();
  try {
    at(env, "2026-03-10T02:00:00Z");
    env.llm.setComplete(() => text("reminder text"));
    const reminder = addAction(env, "reminder", "2026-03-10T01:00:00Z", "take the medicine");
    const message = addAction(env, "message", "2026-03-10T01:00:00Z", "chat about the day");
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.getAction(reminder)?.status, "done");
    assert.equal(env.store.getAction(message)?.status, "pending");
    assert.equal(env.store.getAction(message)?.dueAt, "2026-03-10T07:00:00.000Z");
    assert.equal(env.store.listMessages().length, 1);
    assert.equal(env.store.listMessages()[0]?.source, "reminder");
  } finally {
    env.cleanup();
  }
});

test("a reminder is never lost, even if the model answers with silence", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("[silence]"));
    const id = addAction(env, "reminder", "2026-03-10T11:00:00Z", "take the medicine");
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.getAction(id)?.status, "done");
    assert.equal(env.store.listMessages()[0]?.text, "take the medicine");
  } finally {
    env.cleanup();
  }
});

test("a failing action is retried a few times, then marked failed", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => {
      throw new Error("model down");
    });
    const id = addAction(env, "message", "2026-03-10T11:00:00Z", "x");
    for (let i = 0; i < 3; i++) {
      env.clock.now = new Date(env.clock.now.getTime() + 10 * 60_000);
      await tick(env.brain, env.clock.now);
    }
    assert.equal(env.store.getAction(id)?.status, "failed");
    assert.equal(env.store.listMessages().length, 0);
  } finally {
    env.cleanup();
  }
});

test("a recurring action that keeps failing moves to its next occurrence instead of dying", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => {
      throw new Error("model down");
    });
    const id = addAction(env, "message", "2026-03-10T11:00:00Z", "daily check", "daily@09:00");
    for (let i = 0; i < 3; i++) {
      env.clock.now = new Date(env.clock.now.getTime() + 10 * 60_000);
      await tick(env.brain, env.clock.now);
    }
    const a = env.store.getAction(id);
    assert.equal(a?.status, "pending");
    assert.equal(a?.dueAt, "2026-03-11T09:00:00.000Z");
    assert.equal(a?.attempts, 0);
  } finally {
    env.cleanup();
  }
});

test("a reminder is still delivered, word for word, when the model is down", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => {
      throw new Error("model down");
    });
    const id = addAction(env, "reminder", "2026-03-10T11:00:00Z", "take the medicine");
    await tick(env.brain, env.clock.now);
    assert.equal(env.store.getAction(id)?.status, "done");
    assert.equal(env.store.listMessages()[0]?.text, "take the medicine");
    assert.equal(env.channel.count, 1);
  } finally {
    env.cleanup();
  }
});

test("messages left unhandled (for example after a restart) are answered by the sweep", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured());
    env.llm.setComplete(() => text("sorry for the wait"));
    env.brain.receive("are you there?");
    const r0 = await tick(env.brain, env.clock.now);
    assert.equal(r0.swept, 0, "too recent");
    env.clock.now = new Date(env.clock.now.getTime() + 2 * 60_000);
    const r1 = await tick(env.brain, env.clock.now);
    assert.equal(r1.swept, 1);
    assert.equal(env.store.listMessages().at(-1)?.text, "sorry for the wait");
  } finally {
    env.cleanup();
  }
});

function silentSince(env: Env, minutesAgo: number): void {
  const last = new Date(env.clock.now.getTime() - minutesAgo * 60_000);
  env.store.addMessage({ role: "user", text: "earlier message", source: "chat", at: iso(last), handled: true });
  const s = env.store.getState(() => defaultState(env.clock.now));
  env.store.saveState({ ...s, lastUserMessageAt: iso(last), updatedAt: iso(env.clock.now) });
}

test("initiative: writes after a long silence, then respects the minimum gap", async () => {
  const env = makeEnv();
  try {
    silentSince(env, 180);
    env.llm.setStructured(structured({ write: true, intent: "ask about the project", why: "open commitment" }));
    env.llm.setComplete(() => text("how is the project going?"));
    const r1 = await tick(env.brain, env.clock.now);
    assert.equal(r1.initiative, "sent");
    assert.equal(env.store.listMessages().at(-1)?.source, "spontaneous");
    env.clock.now = new Date(env.clock.now.getTime() + 30 * 60_000);
    const r2 = await tick(env.brain, env.clock.now);
    assert.equal(r2.initiative, "none");
  } finally {
    env.cleanup();
  }
});

test("initiative: never during quiet hours, never before any conversation, not right after a message", async () => {
  const env = makeEnv();
  try {
    env.llm.setStructured(structured({ write: true, intent: "x", why: "y" }));
    env.llm.setComplete(() => text("hello"));
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none", "no conversation yet");
    silentSince(env, 10);
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none", "user just wrote");
    at(env, "2026-03-11T01:00:00Z");
    silentSince(env, 600);
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none", "quiet hours");
    assert.equal(env.llm.structuredCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("initiative: the daily cap and the 'two unanswered messages' rule", async () => {
  const env = makeEnv({ PULSE_MAX_SPONTANEOUS_PER_DAY: "1", PULSE_MIN_GAP_SPONTANEOUS_MINUTES: "1", PULSE_INITIATIVE_CHECK_MINUTES: "1" });
  try {
    silentSince(env, 300);
    env.llm.setStructured(structured({ write: true, intent: "x", why: "y" }));
    env.llm.setComplete(() => text("hello"));
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "sent");
    env.clock.now = new Date(env.clock.now.getTime() + 10 * 60_000);
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none", "daily cap reached");
  } finally {
    env.cleanup();
  }

  const env2 = makeEnv({ PULSE_MAX_SPONTANEOUS_PER_DAY: "10", PULSE_MIN_GAP_SPONTANEOUS_MINUTES: "1", PULSE_INITIATIVE_CHECK_MINUTES: "1" });
  try {
    silentSince(env2, 300);
    env2.llm.setStructured(structured({ write: true, intent: "x", why: "y" }));
    env2.llm.setComplete(() => text("hello"));
    assert.equal((await tick(env2.brain, env2.clock.now)).initiative, "sent");
    env2.clock.now = new Date(env2.clock.now.getTime() + 5 * 60_000);
    assert.equal((await tick(env2.brain, env2.clock.now)).initiative, "sent");
    env2.clock.now = new Date(env2.clock.now.getTime() + 5 * 60_000);
    assert.equal((await tick(env2.brain, env2.clock.now)).initiative, "none", "two messages unanswered: Pulse calms down");
  } finally {
    env2.cleanup();
  }
});

test("initiative: a decision not to write is respected and is not retried every tick", async () => {
  const env = makeEnv();
  try {
    silentSince(env, 300);
    env.llm.setStructured(structured({ write: false, why: "nothing useful to say" }));
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "silent");
    assert.equal((await tick(env.brain, env.clock.now)).initiative, "none");
    assert.equal(env.llm.structuredCalls.length, 1);
    assert.equal(env.store.listMessages().filter((m) => m.role === "pulse").length, 0);
  } finally {
    env.cleanup();
  }
});

test("nightly housekeeping runs once per day, in the small hours", async () => {
  const env = makeEnv();
  try {
    at(env, "2026-03-10T03:10:00Z");
    assert.equal((await tick(env.brain, env.clock.now)).consolidated, true);
    assert.equal((await tick(env.brain, env.clock.now)).consolidated, false);
    at(env, "2026-03-11T03:10:00Z");
    assert.equal((await tick(env.brain, env.clock.now)).consolidated, true);
    at(env, "2026-03-11T15:00:00Z");
    assert.equal((await tick(env.brain, env.clock.now)).consolidated, false);
  } finally {
    env.cleanup();
  }
});

test("everything autonomous is written to the audit log", async () => {
  const env = makeEnv();
  try {
    env.llm.setComplete(() => text("hi"));
    addAction(env, "message", "2026-03-10T11:00:00Z", "x");
    await tick(env.brain, env.clock.now);
    assert.ok(env.store.recentLog(20).some((l) => l.kind === "action_run"));
  } finally {
    env.cleanup();
  }
});
