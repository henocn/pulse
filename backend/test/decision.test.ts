import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyInbound, planReply, type InboundClassification } from "../src/brain/decision.ts";
import { defaultState } from "../src/brain/state.ts";
import { FakeLlm } from "../src/llm/fake.ts";
import { makeEnv } from "./helpers.ts";

const base: InboundClassification = { needs_answer: false, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false };
const state = defaultState(new Date("2026-03-10T12:00:00Z"));

test("questions, urgency and distress are always answered quickly, whatever the dice say", () => {
  const { cfg, cleanup } = makeEnv();
  try {
    for (const rng of [0, 0.01, 0.5, 0.99]) {
      for (const c of [{ ...base, needs_answer: true }, { ...base, urgent: true }, { ...base, distress: true, acknowledgement_only: true }]) {
        assert.equal(planReply(c, state, cfg, () => rng, 40).action, "reply_now");
      }
    }
  } finally {
    cleanup();
  }
});

test("an acknowledgement is sometimes left without answer", () => {
  const { cfg, cleanup } = makeEnv();
  try {
    const c = { ...base, acknowledgement_only: true };
    assert.equal(planReply(c, state, cfg, () => 0.1, 5).action, "no_reply");
    assert.notEqual(planReply(c, state, cfg, () => 0.9, 5).action, "no_reply");
  } finally {
    cleanup();
  }
});

test("an answer to Pulse's own question is never left without a reply", () => {
  const { cfg, cleanup } = makeEnv();
  try {
    const c = { ...base, acknowledgement_only: true, answers_your_question: true };
    for (const rng of [0, 0.1, 0.5, 0.99]) assert.notEqual(planReply(c, state, cfg, () => rng, 30).action, "no_reply");
  } finally {
    cleanup();
  }
});

test("the classifier sees Pulse's last message", async () => {
  const llm = new FakeLlm();
  await classifyInbound(llm, "at work", "you: what are you up to today?", "what are you up to today?");
  assert.match(llm.structuredCalls[0]?.user ?? "", /Your last message:\nwhat are you up to today\?/);
});

test("a casual message can be answered later, within the configured window", () => {
  const { cfg, cleanup } = makeEnv();
  try {
    const later = planReply(base, state, cfg, () => 0.05, 20);
    assert.equal(later.action, "reply_later");
    assert.ok(later.delaySeconds >= cfg.reply.laterMinMinutes * 60 && later.delaySeconds <= cfg.reply.laterMaxMinutes * 60);
    assert.equal(planReply(base, state, cfg, () => 0.95, 20).action, "reply_now");
  } finally {
    cleanup();
  }
});

test("when the classifier fails, Pulse answers rather than staying silent", async () => {
  const llm = new FakeLlm({
    structured: () => {
      throw new Error("down");
    },
  });
  const c = await classifyInbound(llm, "hello", "");
  assert.equal(c.needs_answer, true);
});
