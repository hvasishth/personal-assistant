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

import type { ChatMessage, ContentBlock, LLMProvider } from "../llm/types";
import { TOOLS, executeTool } from "./tools";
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
}

// Callbacks so a CLI or the web UI can watch the loop work in real time.
export interface AgentCallbacks {
  onText?(text: string): void; // a chunk of the (final) answer streaming
  onToolCall?(call: { step: number; name: string; input: unknown }): void;
  onToolResult?(result: { step: number; content: string; isError?: boolean }): void;
}

export interface AgentOutcome {
  answer: string;
  steps: number; // how many model turns it took
}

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

  for (let step = 1; step <= MAX_STEPS; step++) {
    // ── 1. One model turn. Collect streamed text and any tool calls. ────────
    let text = "";
    const toolUses: { id: string; name: string; input: unknown }[] = [];
    for await (const ev of deps.llmProvider.streamChat(messages, { tools: TOOLS })) {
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
    if (toolUses.length === 0) return { answer: text, steps: step };

    // ── 3. Run each requested tool; build a tool_result block per call, keyed
    //       back to its tool_use id. ──────────────────────────────────────────
    const resultBlocks: ContentBlock[] = [];
    for (const tu of toolUses) {
      cb.onToolCall?.({ step, name: tu.name, input: tu.input });
      const result = await executeTool(deps, args.userId, tu.name, tu.input);
      cb.onToolResult?.({ step, content: result.content, isError: result.isError });
      resultBlocks.push({ type: "tool_result", tool_use_id: tu.id, content: result.content, is_error: result.isError });
    }

    // Feed the results back as a user turn, then loop — the model reads them
    // and either answers or calls more tools.
    messages.push({ role: "user", content: resultBlocks });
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
  return { answer: text, steps: MAX_STEPS };
}
