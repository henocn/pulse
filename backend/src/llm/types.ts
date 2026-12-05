import type { ZodType } from "zod";

/** Provider-neutral types: the brain only talks to this interface. */

export type ModelTier = "chat" | "decision" | "reflection";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResult {
  id: string;
  content: string;
  isError: boolean;
}

/** A file the user sent, given to the model with the message. */
export type TurnAttachment =
  | { kind: "image"; mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } // base64
  | { kind: "pdf"; data: string; name?: string } // base64
  | { kind: "text"; text: string; name?: string };

export type ChatTurn =
  | { role: "user"; text: string; attachments?: TurnAttachment[] }
  | { role: "assistant"; text: string; toolCalls?: ToolCall[]; providerRaw?: unknown }
  | { role: "tool_results"; results: ToolResult[] };

export interface CompleteRequest {
  tier: ModelTier;
  /** Stable part of the system prompt (persona + engine rules): cached by providers that support it. */
  stableSystem: string;
  /** Volatile part (time, state, memory): placed after the cache breakpoint. */
  volatileSystem: string;
  turns: ChatTurn[];
  tools: ToolSpec[];
  webSearch?: { maxUses: number };
  maxTokens: number;
}

export type StopReason = "end_turn" | "tool_use" | "pause_turn" | "max_tokens" | "refusal" | "other";

export interface CompleteResult {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  /** Opaque provider payload to send back unchanged on the next turn (for example server-tool blocks). */
  providerRaw?: unknown;
  /** Web searches actually run during this call (so the character cannot pretend it searched). */
  webSearches?: number;
}

export interface StructuredRequest<T> {
  tier: ModelTier;
  system: string;
  user: string;
  schema: ZodType<T>;
  maxTokens: number;
}

export interface LlmClient {
  complete(req: CompleteRequest): Promise<CompleteResult>;
  structured<T>(req: StructuredRequest<T>): Promise<T>;
}
