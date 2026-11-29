// The provider-agnostic LLM contract.
//
// Every provider (anthropic, fake, ...) implements LLMProvider. Code that uses
// an LLM depends only on these types — never on a provider's wire format. That
// is the whole point of the abstraction: the Express route and the agent loop
// should not know or care which provider is behind it.

// A piece of a message's content. A plain text turn is just a string, but tool
// use needs structure: the assistant emits `tool_use` blocks (it wants a tool
// run), and the follow-up user turn carries `tool_result` blocks (here's what
// the tool returned, keyed back to the call). This mirrors Anthropic's content
// blocks, so a provider can map ChatMessage.content straight through.
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

/** A single message in the conversation. Content is plain text or content blocks. */
export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string | ContentBlock[];
}

/** A tool the model may call. input_schema is a JSON Schema for the arguments. */
export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Token counts for a turn (providers fill this in when they report it). */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

// Why a turn stopped. "end_turn" = the model finished its answer; "tool_use" =
// it paused to call a tool and is waiting for the result. The agent loop keys
// off this: tool_use -> run tools and continue; anything else -> we're done.
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | string;

/**
 * The normalized events a provider emits while streaming one assistant turn.
 * Each provider translates its own wire format into exactly these shapes, so
 * the consumer sees one vocabulary regardless of provider.
 */
export type StreamEvent =
  | { type: "text"; text: string } // an incremental chunk of assistant text
  | { type: "tool_use"; id: string; name: string; input: unknown } // the model wants a tool run
  | { type: "done"; stopReason?: StopReason; usage?: Usage } // the turn finished
  | { type: "error"; message: string }; // the provider/transport failed

export interface StreamOptions {
  /** Override the default model for this call. */
  model?: string;
  /** Cap the response length. */
  maxTokens?: number;
  /** Abort the upstream request if the client disconnects. */
  signal?: AbortSignal;
  /** Tools the model may call this turn. Omit for a plain (no-tools) completion. */
  tools?: ToolSchema[];
}

/** The contract. For now a provider only needs to stream a chat turn. */
export interface LLMProvider {
  readonly name: string;
  streamChat(
    messages: ChatMessage[],
    opts?: StreamOptions,
  ): AsyncIterable<StreamEvent>;
}
