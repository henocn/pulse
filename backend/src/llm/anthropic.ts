import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Config } from "../config.ts";
import type {
  ChatTurn,
  CompleteRequest,
  CompleteResult,
  LlmClient,
  StopReason,
  StructuredRequest,
  ToolCall,
} from "./types.ts";

function toMessages(turns: ChatTurn[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const t of turns) {
    if (t.role === "user") {
      if (!t.attachments?.length) {
        out.push({ role: "user", content: t.text });
        continue;
      }
      const blocks: Anthropic.ContentBlockParam[] = t.attachments.map((a): Anthropic.ContentBlockParam => {
        if (a.kind === "image") return { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } };
        if (a.kind === "pdf") return { type: "document", source: { type: "base64", media_type: "application/pdf", data: a.data }, ...(a.name ? { title: a.name } : {}) };
        return { type: "document", source: { type: "text", media_type: "text/plain", data: a.text }, ...(a.name ? { title: a.name } : {}) };
      });
      if (t.text) blocks.push({ type: "text", text: t.text });
      out.push({ role: "user", content: blocks });
    } else if (t.role === "assistant") {
      if (t.providerRaw) {
        out.push({ role: "assistant", content: t.providerRaw as Anthropic.ContentBlockParam[] });
      } else {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (t.text) blocks.push({ type: "text", text: t.text });
        for (const c of t.toolCalls ?? []) {
          blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input as Record<string, unknown> });
        }
        out.push({ role: "assistant", content: blocks.length > 0 ? blocks : [{ type: "text", text: "..." }] });
      }
    } else {
      out.push({
        role: "user",
        content: t.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          content: r.content,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return out;
}

function mapStop(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end_turn";
    case "tool_use":
    case "pause_turn":
    case "max_tokens":
    case "refusal":
      return reason;
    default:
      return "other";
  }
}

/** Adapter for the Anthropic Messages API (custom tools run on our side, web search runs on Anthropic's). */
export class AnthropicLlm implements LlmClient {
  readonly #client: Anthropic;
  readonly #cfg: Config;

  constructor(cfg: Config) {
    this.#cfg = cfg;
    this.#client = new Anthropic({ apiKey: cfg.secrets.anthropicApiKey });
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const tools: Anthropic.ToolUnion[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      strict: true,
      input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
    }));
    if (req.webSearch) {
      tools.push({ type: "web_search_20260209", name: "web_search", max_uses: req.webSearch.maxUses });
    }

    const response = await this.#client.messages.create({
      model: this.#cfg.models[req.tier],
      max_tokens: req.maxTokens,
      system: [
        { type: "text", text: req.stableSystem, cache_control: { type: "ephemeral" } },
        { type: "text", text: req.volatileSystem },
      ],
      messages: toMessages(req.turns),
      ...(tools.length > 0 ? { tools } : {}),
      output_config: { effort: this.#cfg.chatEffort },
    });

    let text = "";
    let webSearches = 0;
    const toolCalls: ToolCall[] = [];
    for (const block of response.content) {
      if (block.type === "text") text += block.text;
      else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
      else if (block.type === "server_tool_use" && block.name === "web_search") webSearches++;
    }
    return {
      text: text.trim(),
      toolCalls,
      stopReason: mapStop(response.stop_reason),
      providerRaw: response.content,
      webSearches,
    };
  }

  async structured<T>(req: StructuredRequest<T>): Promise<T> {
    // These models think by default and thinking counts toward max_tokens: keep the effort low for
    // small decisions and leave the callers' caps generous.
    const effort = req.tier === "decision" ? this.#cfg.decisionEffort : this.#cfg.chatEffort;
    const response = await this.#client.messages.parse({
      model: this.#cfg.models[req.tier],
      max_tokens: req.maxTokens,
      system: req.system,
      messages: [{ role: "user", content: req.user }],
      output_config: { format: zodOutputFormat(req.schema), effort },
    });
    if (response.stop_reason === "refusal") throw new Error("model refused the structured request");
    if (response.stop_reason === "max_tokens") throw new Error("structured output truncated (max_tokens reached)");
    if (response.parsed_output === null || response.parsed_output === undefined) {
      throw new Error("structured output could not be parsed");
    }
    return response.parsed_output as T;
  }
}
