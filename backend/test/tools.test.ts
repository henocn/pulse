import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { buildTools, looksSensitive, runTool, toolSpecs } from "../src/brain/tools.ts";
import { makeEnv } from "./helpers.ts";

function setup(overrides: Record<string, string> = {}) {
  const env = makeEnv(overrides);
  const tools = buildTools();
  const ctx = { store: env.store, cfg: env.cfg, now: () => env.clock.now };
  const call = (name: string, input: unknown) => {
    const r = runTool(tools, name, input, ctx);
    return { ...r, data: JSON.parse(r.content) as Record<string, unknown> };
  };
  return { env, tools, call };
}

test("secrets and card numbers are detected", () => {
  assert.equal(looksSensitive("my password is hunter2"), true);
  assert.equal(looksSensitive("card 4111 1111 1111 1111"), true);
  assert.equal(looksSensitive("order number 1234567890123"), false); // fails the Luhn check
  assert.equal(looksSensitive("likes green tea"), false);
});

test("remember_fact stores, confirms, and supersedes", () => {
  const { env, call } = setup();
  try {
    const a = call("remember_fact", { category: "preference", subject: "drink", value: "tea", confidence: 0.8, importance: 0.5 });
    assert.equal(a.isError, false);
    assert.equal(a.data.action, "added");
    assert.equal(call("remember_fact", { category: "preference", subject: "Drink", value: "Tea", confidence: 0.8, importance: 0.5 }).data.action, "confirmed");
    const c = call("remember_fact", { category: "preference", subject: "drink", value: "coffee", confidence: 0.9, importance: 0.5 });
    assert.equal(c.data.action, "updated");
    const active = env.store.listFacts("active");
    assert.equal(active.length, 1);
    assert.equal(active[0]?.value, "coffee");
    assert.equal(env.store.listFacts("outdated").length, 1);
  } finally {
    env.cleanup();
  }
});

test("close_commitment closes an open commitment once", () => {
  const { env, call } = setup();
  try {
    const id = env.store.addCommitment({ text: "buy rice", at: env.clock.now.toISOString() });
    assert.equal(call("close_commitment", { id, status: "done" }).isError, false);
    assert.equal(env.store.listCommitments("open").length, 0);
    assert.equal(env.store.listCommitments("done").length, 1);
    assert.equal(call("close_commitment", { id, status: "dropped" }).isError, true, "already closed");
    assert.equal(call("close_commitment", { id: 999, status: "done" }).isError, true);
  } finally {
    env.cleanup();
  }
});

test("a secret is never stored", () => {
  const { env, call } = setup();
  try {
    const r = call("remember_fact", { category: "other", subject: "wifi", value: "the password is abc123", confidence: 0.9, importance: 0.5 });
    assert.equal(r.isError, true);
    assert.equal(env.store.listFacts("all").length, 0);
  } finally {
    env.cleanup();
  }
});

test("reminders: validation of time and recurrence", () => {
  const { env, call } = setup();
  try {
    assert.equal(call("create_reminder", { at: "2026-03-10T08:00:00Z", text: "call mom", recurrence: null }).isError, true); // past
    assert.equal(call("create_reminder", { at: "2026-03-11T08:00:00", text: "call mom", recurrence: null }).isError, true); // no offset
    assert.equal(call("create_reminder", { at: "2030-01-01T08:00:00Z", text: "call mom", recurrence: null }).isError, true); // too far
    assert.equal(call("create_reminder", { at: "2026-03-11T08:00:00Z", text: "call mom", recurrence: "sometimes" }).isError, true);
    const ok = call("create_reminder", { at: "2026-03-11T08:00:00Z", text: "call mom", recurrence: null });
    assert.equal(ok.isError, false);
    assert.equal(env.store.listPendingActions()[0]?.createdBy, "user");
  } finally {
    env.cleanup();
  }
});

test("a message planned for the middle of the night is moved after quiet hours", () => {
  const { env, call } = setup();
  try {
    const r = call("schedule_message", { at: "2026-03-11T02:30:00Z", intent: "check on sleep", reason: "user sleeps badly", recurrence: null });
    assert.equal(r.isError, false);
    assert.equal(r.data.moved_out_of_quiet_hours, true);
    assert.equal(r.data.due_at, "2026-03-11T07:00:00.000Z");
  } finally {
    env.cleanup();
  }
});

test("the number of pending actions is capped", () => {
  const { env, call } = setup({ PULSE_MAX_PENDING_ACTIONS: "2" });
  try {
    for (let i = 0; i < 2; i++) assert.equal(call("create_reminder", { at: "2026-03-11T08:00:00Z", text: `r${i}`, recurrence: null }).isError, false);
    const third = call("create_reminder", { at: "2026-03-11T08:00:00Z", text: "r3", recurrence: null });
    assert.equal(third.isError, true);
    assert.match(String(third.data.error), /too many/);
  } finally {
    env.cleanup();
  }
});

test("list, update and cancel scheduled items", () => {
  const { env, call } = setup();
  try {
    const id = call("create_reminder", { at: "2026-03-11T08:00:00Z", text: "buy bread", recurrence: null }).data.id as number;
    const list = call("list_scheduled", {});
    assert.equal((list.data as unknown as unknown[]).length, 1);
    assert.equal(call("update_scheduled", { id, at: "2026-03-12T09:00:00Z", intent: null }).isError, false);
    assert.equal(env.store.getAction(id)?.dueAt, "2026-03-12T09:00:00.000Z");
    assert.equal(call("cancel_scheduled", { id }).isError, false);
    assert.equal(call("cancel_scheduled", { id }).isError, true);
    assert.equal(env.store.countPendingActions(), 0);
  } finally {
    env.cleanup();
  }
});

test("forget_fact really deletes", () => {
  const { env, call } = setup();
  try {
    const id = call("remember_fact", { category: "other", subject: "x", value: "y", confidence: 0.5, importance: 0.5 }).data.id as number;
    assert.equal(call("forget_fact", { id }).isError, false);
    assert.equal(env.store.listFacts("all").length, 0);
    assert.equal(call("forget_fact", { id }).isError, true);
  } finally {
    env.cleanup();
  }
});

test("forgetting a fact removes its older versions too, and leaves no ciphertext in the file", () => {
  const { env, call } = setup();
  try {
    const first = call("remember_fact", { category: "health", subject: "condition", value: "v1", confidence: 0.8, importance: 0.5 }).data.id as number;
    const cipherOld = (env.store.db.prepare("SELECT value FROM facts WHERE id = ?").get(first) as { value: string }).value;
    call("remember_fact", { category: "health", subject: "condition", value: "v2", confidence: 0.8, importance: 0.5 });
    const current = call("remember_fact", { category: "health", subject: "condition", value: "v3", confidence: 0.8, importance: 0.5 }).data.id as number;
    assert.equal(env.store.listFacts("all").length, 3);
    assert.equal(call("forget_fact", { id: current }).isError, false);
    assert.equal(env.store.listFacts("all").length, 0);
    for (const f of [env.cfg.dbPath, `${env.cfg.dbPath}-wal`]) {
      if (existsSync(f)) assert.ok(!readFileSync(f).includes(cipherOld), `${f} still holds the old version`);
    }
  } finally {
    env.cleanup();
  }
});

test("add_person counts mentions and keeps the phone number", () => {
  const { env, call } = setup();
  try {
    call("add_person", { name: "Maya", relation: "sister", phone: "+100000000", notes: null, trusted: true });
    const again = call("add_person", { name: "maya", relation: null, phone: null, notes: "likes hiking", trusted: null });
    assert.equal(again.data.mentions, 2);
    const p = env.store.findPerson("Maya");
    assert.equal(p?.phone, "+100000000");
    assert.equal(p?.relation, "sister");
    assert.equal(p?.trusted, true);
    assert.equal(p?.notes, "likes hiking");
  } finally {
    env.cleanup();
  }
});

test("invalid input and unknown tools come back as errors, never exceptions", () => {
  const { env, call } = setup();
  try {
    assert.equal(call("remember_fact", { subject: "x" }).isError, true);
    assert.equal(call("launch_missiles", {}).isError, true);
  } finally {
    env.cleanup();
  }
});

test("tool schemas are plain object schemas for the model", () => {
  const specs = toolSpecs(buildTools());
  assert.ok(specs.length >= 10);
  const names = specs.map((s) => s.name);
  assert.ok(names.includes("schedule_message") && names.includes("forget_fact"));
  for (const s of specs) {
    assert.equal(s.inputSchema.type, "object");
    assert.equal("$schema" in s.inputSchema, false);
    assert.ok(!JSON.stringify(s.inputSchema).includes('"minimum"'));
  }
});
