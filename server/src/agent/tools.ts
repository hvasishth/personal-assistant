// The tool registry: the schemas the model sees, and the dispatcher that runs a
// tool call and returns text for the tool_result.
//
// Two tools, split by source — this teaches the model tool SELECTION (a profile
// question vs a time-scoped history question are different), and lets each tool
// document its own behaviour. Note: the tools API has no OUTPUT schema, so the
// return format is documented the only two ways available — in the tool
// `description` below, and by keeping the payload (renderHits) self-describing.

import type { ToolSchema } from "../llm/types";
import { searchMemory, type MemoryHit, type SearchDeps } from "./search";

// Shared tail describing the return format (same payload shape for both tools).
const RETURN_DOC =
  "Returns up to 8 matches, each on its own line as `[id · date · source] text` " +
  "— `source` is `fact` or `turn/<speaker>`, and the id is an 8-char prefix. " +
  "Returns the exact string `No matches.` when nothing relevant is found. Cite " +
  "the ids you rely on in your answer.";

export const SEARCH_FACTS_TOOL: ToolSchema = {
  name: "search_facts",
  description:
    "Search the user's durable profile — stable facts about them (preferences, " +
    "relationships, ongoing projects, settled decisions). Use this for 'what do " +
    "you know about me' questions and for the user's current state. Facts are " +
    "NOT time-filtered; for what was said or decided at a point in time, use " +
    "search_turns instead. " +
    RETURN_DOC,
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look for, in natural language." },
    },
    required: ["query"],
  },
};

export const SEARCH_TURNS_TOOL: ToolSchema = {
  name: "search_turns",
  description:
    "Search the user's conversation and notes history — verbatim turns (chat " +
    "messages, meeting notes) with real timestamps. Use this for 'what did we " +
    "say / decide', time-scoped questions ('last week', 'in September'), and " +
    "anything needing exact wording or when it happened. Supports an optional " +
    "date window; search again with a refined query or a narrower window if the " +
    "first results aren't enough. " +
    RETURN_DOC,
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look for, in natural language." },
      time_start: { type: "string", description: "Only turns on/after this date (YYYY-MM-DD). Optional — use for 'last week', 'in September', etc." },
      time_end: { type: "string", description: "Only turns before this date (YYYY-MM-DD, exclusive). Optional." },
    },
    required: ["query"],
  },
};

export const TOOLS: ToolSchema[] = [SEARCH_FACTS_TOOL, SEARCH_TURNS_TOOL];

// ── Client-side tools ──────────────────────────────────────────────────────
// These have a schema the model sees, but NO server `execute`: only the browser
// can run them. When the model calls one, the agent loop pauses (persisting its
// state) and asks the browser to do it; the browser's answer resumes the loop.
// See agent/loop.ts and routes/chatToolResults.ts. Offered only to clients that
// can handle them (the web chat) — the CLI doesn't pass them.
export const ASK_USER_TOOL: ToolSchema = {
  name: "ask_user",
  description:
    "Ask the user a clarifying question and wait for their answer. Use this " +
    "only when you cannot proceed without information only the user has (for " +
    "example, which of several matches they mean, or a preference that is not " +
    "in their memory) — search their memory first, and never use this for " +
    "something you could look up. Ask ONE specific question; if the answer is " +
    "one of a few likely choices, list them in `options`. Returns the user's " +
    "answer as plain text (they may type something other than an option).",
  input_schema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question to show the user." },
      options: {
        type: "array",
        items: { type: "string" },
        description: "Optional suggested answers, shown as buttons.",
      },
    },
    required: ["question"],
  },
};

export const CLIENT_TOOLS: ToolSchema[] = [ASK_USER_TOOL];

export function isClientTool(name: string): boolean {
  return CLIENT_TOOLS.some((t) => t.name === name);
}

export interface ToolResult {
  content: string; // goes into the tool_result block the model reads next
  isError?: boolean;
}

function str(x: unknown): string | undefined {
  return typeof x === "string" && x.length > 0 ? x : undefined;
}

function renderHits(hits: MemoryHit[]): string {
  if (hits.length === 0) return "No matches.";
  return hits
    .map((h) => `[${h.id.slice(0, 8)} · ${h.date ?? "—"} · ${h.kind}${h.speaker ? `/${h.speaker}` : ""}] ${h.content.replace(/\s+/g, " ").slice(0, 300)}`)
    .join("\n");
}

// Run one tool call. Returns text for the tool_result (and an error flag the
// loop can pass to the model so it can recover rather than crash).
export async function executeTool(
  deps: SearchDeps,
  userId: string,
  name: string,
  input: unknown,
): Promise<ToolResult> {
  if (name !== "search_facts" && name !== "search_turns") {
    return { content: `unknown tool: ${name}`, isError: true };
  }
  const o = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const query = str(o.query);
  if (!query) {
    return { content: "invalid arguments: `query` (string) is required", isError: true };
  }
  try {
    const hits = await searchMemory(deps, {
      userId,
      query,
      source: name === "search_facts" ? "facts" : "turns",
      // Time window applies to turns only; facts are not time-gated.
      timeStart: name === "search_turns" ? str(o.time_start) ?? null : null,
      timeEnd: name === "search_turns" ? str(o.time_end) ?? null : null,
    });
    return { content: renderHits(hits) };
  } catch (err) {
    return { content: `search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
