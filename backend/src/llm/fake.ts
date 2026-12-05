import type { CompleteRequest, CompleteResult, LlmClient, StructuredRequest } from "./types.ts";

type CompleteHandler = (req: CompleteRequest, callIndex: number) => CompleteResult | Promise<CompleteResult>;
type StructuredHandler = (req: StructuredRequest<unknown>, callIndex: number) => unknown | Promise<unknown>;

/**
 * Deterministic stand-in for a real model. Used by the tests and by `PULSE_LLM=fake`
 * to try the whole application without an API key.
 */
export class FakeLlm implements LlmClient {
  readonly completeCalls: CompleteRequest[] = [];
  readonly structuredCalls: StructuredRequest<unknown>[] = [];
  #complete: CompleteHandler;
  #structured: StructuredHandler;

  constructor(opts: { complete?: CompleteHandler; structured?: StructuredHandler } = {}) {
    this.#complete = opts.complete ?? defaultComplete;
    this.#structured = opts.structured ?? defaultStructured;
  }

  setComplete(handler: CompleteHandler): void {
    this.#complete = handler;
  }

  setStructured(handler: StructuredHandler): void {
    this.#structured = handler;
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    this.completeCalls.push(req);
    return this.#complete(req, this.completeCalls.length - 1);
  }

  async structured<T>(req: StructuredRequest<T>): Promise<T> {
    this.structuredCalls.push(req as StructuredRequest<unknown>);
    const raw = await this.#structured(req as StructuredRequest<unknown>, this.structuredCalls.length - 1);
    return req.schema.parse(raw);
  }
}

function defaultComplete(req: CompleteRequest): CompleteResult {
  const last = [...req.turns].reverse().find((t) => t.role === "user");
  // Drop the system notes ("[internal: ...]": time stamps, style hints) and echo what the user said.
  const raw = last && last.role === "user" ? last.text : "";
  const said = raw.replace(/\[internal:[^\]]*\]/g, "").trim();
  return {
    text: said === "" && raw.includes("[internal") ? "hey, just checking in" : `(fake model) you said: ${said}`.slice(0, 200),
    toolCalls: [],
    stopReason: "end_turn",
  };
}

function defaultStructured(req: StructuredRequest<unknown>): unknown {
  // Safe defaults that satisfy the schemas used by the brain.
  const probe = req.schema.safeParse({});
  if (probe.success) return probe.data;
  return {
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
  };
}
