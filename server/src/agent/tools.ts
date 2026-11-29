// The tool registry: the schemas the model sees, and the dispatcher that runs a
// tool call and returns text for the tool_result. One tool for now —
// search_memory — with structured filters (the model fills query + time window
// + source). Add a tool = add a schema here + a case in executeTool.

import type { ToolSchema } from "../llm/types";
import { searchMemory, type MemorySource, type MemoryHit, type SearchDeps } from "./search";

export const SEARCH_MEMORY_TOOL: ToolSchema = {
  name: "search_memory",
  description:
    "Search the user's memory — their durable facts (profile) and their " +
    "conversation/notes history (turns) — for anything relevant to the " +
    "question. Call it whenever you need information about the user or what was " +
    "said or decided, and call it again with a refined query if the first " +
    "results aren't enough. Each hit includes an id, date, and source.",
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look for, in natural language." },
      time_start: { type: "string", description: "Only items on/after this date (YYYY-MM-DD). Optional — use for 'last week', 'in September', etc." },
      time_end: { type: "string", description: "Only items before this date (YYYY-MM-DD, exclusive). Optional." },
      source: {
        type: "string",
        enum: ["facts", "turns", "any"],
        description: "Which store to search: 'facts' = durable profile, 'turns' = conversation/notes history, 'any' = both (default).",
      },
    },
    required: ["query"],
  },
};

export const TOOLS: ToolSchema[] = [SEARCH_MEMORY_TOOL];

export interface ToolResult {
  content: string; // goes into the tool_result block the model reads next
  isError?: boolean;
}

function asSearchArgs(userId: string, input: unknown): { userId: string; query: string; timeStart: string | null; timeEnd: string | null; source: MemorySource } | null {
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;
  if (typeof o.query !== "string" || o.query.trim().length === 0) return null;
  const source: MemorySource = o.source === "facts" || o.source === "turns" || o.source === "any" ? o.source : "any";
  return {
    userId,
    query: o.query,
    timeStart: typeof o.time_start === "string" ? o.time_start : null,
    timeEnd: typeof o.time_end === "string" ? o.time_end : null,
    source,
  };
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
  if (name !== "search_memory") {
    return { content: `unknown tool: ${name}`, isError: true };
  }
  const args = asSearchArgs(userId, input);
  if (!args) {
    return { content: "invalid arguments: `query` (string) is required", isError: true };
  }
  try {
    const hits = await searchMemory(deps, args);
    return { content: renderHits(hits) };
  } catch (err) {
    return { content: `search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}
