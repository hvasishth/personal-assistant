// The agent loop — the heart of tool use.
//
// ┌─────────────────────────────────────────────────────────────────────────┐
// │ REFERENCE IMPLEMENTATION. Per our working agreement the loop is yours to  │
// │ own. This version runs end to end so you can see the scaffolding (the     │
// │ tool, the fake provider's tool mode, the event stream) working now —      │
// │ study it, then rewrite it yourself. The interesting mechanics are the     │
// │ three marked steps.                                                        │
// └─────────────────────────────────────────────────────────────────────────┘
//
// The cycle: give the model the conversation + the tool schemas; it either
// answers (stop) or asks to call tools (stop_reason "tool_use"); we run the
// tools, feed the results back as a new turn, and call it again. Repeat until
// it answers or we hit MAX_STEPS.

import type { ChatMessage, ContentBlock, LLMProvider, ToolSchema } from "../llm/types";
import { TOOLS, CLIENT_TOOLS, executeTool, isClientTool } from "./tools";
import type { SearchDeps } from "./search";

const MAX_STEPS = 6; // safety cap on tool rounds, so a confused model can't loop forever

export interface AgentDeps extends SearchDeps {
  llmProvider: LLMProvider;
}

export interface AgentArgs {
  userId: string;
  system: string;
  history?: ChatMessage[]; // prior turns, already in provider shape
  userMessage: string;
  // Offer browser-side tools (ask_user, …) to the model. Only set this when the
  // caller can pause and resume — the web chat can, the CLI can't.
  clientTools?: boolean;
}

// Callbacks so a CLI or the web UI can watch the loop work in real time.
export interface AgentCallbacks {
  onText?(text: string): void; // a chunk of the (final) answer streaming
  onToolCall?(call: { step: number; name: string; input: unknown }): void;
  onToolResult?(result: { step: number; content: string; isError?: boolean }): void;
}

// A tool call only the browser can run. The loop stops and hands these back.
export interface PendingClientCall {
  id: string; // the tool_use id; the browser echoes it back with the result
  name: string;
  input: unknown;
}

// The browser's answer to one PendingClientCall.
export interface ClientToolResult {
  toolCallId: string;
  content: string;
  isError?: boolean;
}

type ToolResultBlock = Extract<ContentBlock, { type: "tool_result" }>;

// Everything the loop needs to continue after a pause. Plain JSON on purpose —
// it is stored in the agent_runs table, so the loop holds nothing in memory
// while it waits for the browser (and any server instance can resume it).
export interface AgentState {
  userId: string;
  messages: ChatMessage[]; // through the assistant turn that asked for the tools
  step: number; // the step that paused
  order: string[]; // tool_use ids in the order the model emitted them
  serverResults: ToolResultBlock[]; // results of the server-side tools that already ran
}

export type AgentOutcome =
  | { status: "complete"; answer: string; steps: number } // steps = model turns taken
  | { status: "paused"; steps: number; pending: PendingClientCall[]; state: AgentState };

export async function runAgent(
  deps: AgentDeps,
  args: AgentArgs,
  cb: AgentCallbacks = {},
): Promise<AgentOutcome> {
  const messages: ChatMessage[] = [
    { role: "system", content: args.system },
    ...(args.history ?? []),
    { role: "user", content: args.userMessage },
  ];
  return runLoop(deps, args.userId, !!args.clientTools, messages, 1, cb);
}

// Continue a paused run: splice the browser's results in next to the server-side
// ones (in the model's original tool_use order), then keep looping.
export async function resumeAgent(
  deps: AgentDeps,
  state: AgentState,
  results: ClientToolResult[],
  cb: AgentCallbacks = {},
): Promise<AgentOutcome> {
  const byId = new Map<string, ToolResultBlock>();
  for (const r of state.serverResults) byId.set(r.tool_use_id, r);
  for (const r of results) {
    byId.set(r.toolCallId, { type: "tool_result", tool_use_id: r.toolCallId, content: r.content, is_error: r.isError });
  }
  const resultBlocks = state.order.map((id) => {
    const block = byId.get(id);
    if (!block) throw new Error(`resumeAgent: no result for tool call ${id}`);
    return block;
  });
  const messages: ChatMessage[] = [...state.messages, { role: "user", content: resultBlocks }];
  // Resuming only ever happens for clients that can pause, so tools stay on.
  return runLoop(deps, state.userId, true, messages, state.step + 1, cb);
}

async function runLoop(
  deps: AgentDeps,
  userId: string,
  clientTools: boolean,
  messages: ChatMessage[],
  firstStep: number,
  cb: AgentCallbacks,
): Promise<AgentOutcome> {
  const tools: ToolSchema[] = clientTools ? [...TOOLS, ...CLIENT_TOOLS] : TOOLS;

  for (let step = firstStep; step <= MAX_STEPS; step++) {
    // ── 1. One model turn. Collect streamed text and any tool calls. ────────
    let text = "";
    const toolUses: { id: string; name: string; input: unknown }[] = [];
    for await (const ev of deps.llmProvider.streamChat(messages, { tools })) {
      if (ev.type === "text") {
        text += ev.text;
        cb.onText?.(ev.text);
      } else if (ev.type === "tool_use") {
        toolUses.push({ id: ev.id, name: ev.name, input: ev.input });
      } else if (ev.type === "error") {
        throw new Error(ev.message);
      }
      // "done" ends this turn's stream; stopReason === "tool_use" iff toolUses is non-empty.
    }

    // ── 2. Record the assistant turn (its text + tool_use blocks) so the next
    //       model call sees exactly what it just said. Order matters: the
    //       tool_result turn (step 4) must follow this one. ──────────────────
    const assistantBlocks: ContentBlock[] = [];
    if (text) assistantBlocks.push({ type: "text", text });
    for (const tu of toolUses) assistantBlocks.push({ type: "tool_use", id: tu.id, name: tu.name, input: tu.input });
    messages.push({ role: "assistant", content: assistantBlocks.length > 0 ? assistantBlocks : text });

    // No tools requested → the model gave its final answer. Done.
    if (toolUses.length === 0) return { status: "complete", answer: text, steps: step };

    // ── 3. Run each requested tool; build a tool_result block per call, keyed
    //       back to its tool_use id. Server tools run now. Client tools can't —
    //       collect them as `pending` and pause below. ───────────────────────
    const serverResults: ToolResultBlock[] = [];
    const pending: PendingClientCall[] = [];
    for (const tu of toolUses) {
      if (clientTools && isClientTool(tu.name)) {
        pending.push({ id: tu.id, name: tu.name, input: tu.input });
        continue;
      }
      cb.onToolCall?.({ step, name: tu.name, input: tu.input });
      const result = await executeTool(deps, userId, tu.name, tu.input);
      cb.onToolResult?.({ step, content: result.content, isError: result.isError });
      serverResults.push({ type: "tool_result", tool_use_id: tu.id, content: result.content, is_error: result.isError });
    }

    // ── 3b. PAUSE. At least one tool needs the browser. Return everything
    //        needed to continue and let this function end — the caller persists
    //        `state`, so nothing stays in memory while the user answers. The
    //        browser's result comes back through resumeAgent(). ──────────────
    if (pending.length > 0) {
      return {
        status: "paused",
        steps: step,
        pending,
        state: { userId, messages, step, order: toolUses.map((t) => t.id), serverResults },
      };
    }

    // Feed the results back as a user turn, then loop — the model reads them
    // and either answers or calls more tools
    messages.push({ role: "user", content: serverResults });
  }

  // Hit the step cap. Force a final answer with tools disabled so the model has
  // to conclude from what it already gathered rather than searching forever.
  let text = "";
  for await (const ev of deps.llmProvider.streamChat(messages, {})) {
    if (ev.type === "text") {
      text += ev.text;
      cb.onText?.(ev.text);
    } else if (ev.type === "error") {
      throw new Error(ev.message);
    }
  }
  return { status: "complete", answer: text, steps: MAX_STEPS };
}
