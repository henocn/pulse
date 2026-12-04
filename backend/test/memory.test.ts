import assert from "node:assert/strict";
import { test } from "node:test";
import { applyExtraction, consolidateRules, renderMemory } from "../src/brain/memory.ts";
import { makeEnv } from "./helpers.ts";

const NOW = "2026-03-10T12:00:00.000Z";
const empty = { fact_ops: [], people: [], mood: null, episode: null };

test("extraction adds facts, updates known ones, and ignores secrets", () => {
  const env = makeEnv();
  try {
    applyExtraction(env.store, { ...empty, fact_ops: [{ op: "add", fact_id: null, category: "work", subject: "job", value: "engineer", confidence: 0.8, importance: 0.6 }] }, NOW, null);
    const id = env.store.listFacts()[0]?.id ?? 0;
    const r = applyExtraction(
      env.store,
      {
        ...empty,
        fact_ops: [
          { op: "update", fact_id: id, category: null, subject: "job", value: "manager", confidence: 0.9, importance: null },
          { op: "add", fact_id: null, category: "other", subject: "bank", value: "card 4111 1111 1111 1111", confidence: 1, importance: 1 },
          { op: "add", fact_id: null, category: "other", subject: "", value: "empty subject", confidence: 1, importance: 1 },
        ],
      },
      NOW,
      null,
    );
    assert.equal(r.facts, 1);
    assert.deepEqual(env.store.listFacts().map((f) => f.value), ["manager"]);
  } finally {
    env.cleanup();
  }
});

test("an unknown category falls back to 'other'; the same fact is confirmed, not duplicated", () => {
  const env = makeEnv();
  try {
    const op = { op: "add" as const, fact_id: null, category: "weird", subject: "tea", value: "likes tea", confidence: 0.7, importance: 0.5 };
    applyExtraction(env.store, { ...empty, fact_ops: [op] }, NOW, null);
    applyExtraction(env.store, { ...empty, fact_ops: [op] }, "2026-03-11T12:00:00.000Z", null);
    const facts = env.store.listFacts("all");
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.category, "other");
    assert.equal(facts[0]?.lastConfirmed, "2026-03-11T12:00:00.000Z");
  } finally {
    env.cleanup();
  }
});

test("a fact Pulse already saved under another label is not added twice", () => {
  const env = makeEnv();
  try {
    env.store.addFact({ category: "work", subject: "job", value: "DevOps engineer", at: NOW });
    const r = applyExtraction(
      env.store,
      { ...empty, fact_ops: [{ op: "add", fact_id: null, category: "identity", subject: "profession", value: "devops engineer", confidence: 0.8, importance: 0.6 }] },
      NOW,
      null,
    );
    assert.equal(r.facts, 0);
    assert.equal(env.store.listFacts("all").length, 1);
  } finally {
    env.cleanup();
  }
});

test("a fact whose subject is the user's name or a date is rejected", () => {
  const env = makeEnv();
  try {
    const op = (subject: string, value: string) => ({ op: "add" as const, fact_id: null, category: "work", subject, value, confidence: 0.8, importance: 0.5 });
    const r = applyExtraction(
      env.store,
      { ...empty, fact_ops: [op("Henoc", "improves the app"), op("henoc: project", "the app"), op("2026-12-04 afternoon", "at work"), op("current project", "the app")] },
      NOW,
      null,
      "Henoc",
    );
    assert.equal(r.facts, 1);
    assert.deepEqual(env.store.listFacts().map((f) => f.subject), ["current project"]);
  } finally {
    env.cleanup();
  }
});

test("people mentioned repeatedly rise to the top", () => {
  const env = makeEnv();
  try {
    for (const n of ["Ada", "Ben", "Ben", "Ben", "Ada"]) applyExtraction(env.store, { ...empty, people: [{ name: n, relation: null, notes: null }] }, NOW, null);
    assert.deepEqual(env.store.listPeople().map((p) => [p.name, p.mentionCount]), [["Ben", 3], ["Ada", 2]]);
    assert.match(renderMemory(env.store, "UTC"), /Ben.*mentioned 3x/);
  } finally {
    env.cleanup();
  }
});

test("rendered memory is bounded", () => {
  const env = makeEnv();
  try {
    for (let i = 0; i < 200; i++) env.store.addFact({ category: "other", subject: `s${i}`, value: "v".repeat(100), at: NOW });
    assert.ok(renderMemory(env.store, "UTC", 2000).length <= 2020);
  } finally {
    env.cleanup();
  }
});

test("old unconfirmed facts fade; they are archived, never deleted", () => {
  const env = makeEnv();
  try {
    const old = env.store.addFact({ category: "other", subject: "old", value: "thing", importance: 0.08, at: "2025-01-01T00:00:00.000Z" });
    const fresh = env.store.addFact({ category: "other", subject: "new", value: "thing", importance: 0.5, at: "2026-03-01T00:00:00.000Z" });
    const r = consolidateRules(env.store, new Date(NOW));
    assert.equal(r.archived, 1);
    assert.equal(env.store.getFact(old)?.status, "outdated");
    assert.equal(env.store.getFact(fresh)?.importance, 0.5);
  } finally {
    env.cleanup();
  }
});
