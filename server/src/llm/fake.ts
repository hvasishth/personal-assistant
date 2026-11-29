import type {
  ChatMessage,
  ContentBlock,
  LLMProvider,
  StreamEvent,
  StreamOptions,
} from "./types";

// A deterministic, offline provider. It ignores the model and makes no network
// call. Two modes:
//   - no tools: streams a canned reply word-by-word (as before).
//   - tools present: simulates an agent. It "searches" before answering — once
//     for a simple question, twice for a compound one ("X and Y" / "A vs B") —
//     so you can build and watch the multi-step loop with zero API cost. It is
//     NOT the real wire format; switch to anthropic for true streaming/tools.

function messageText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join(" ");
}

// The tool_result contents already in the conversation = how many searches ran.
function toolResults(messages: ChatMessage[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) if (b.type === "tool_result") out.push(b.content);
  }
  return out;
}

// The original question: the first user turn that is plain text (later user
// turns carry tool_results, not the question).
function originalQuestion(messages: ChatMessage[]): string {
  const u = messages.find((m) => m.role === "user" && typeof m.content === "string");
  return u ? messageText(u.content) : messageText(messages[messages.length - 1]?.content ?? "");
}

// Split a compound question into up to two sub-queries, so the fake agent makes
// two tool calls and you see real multi-step behaviour offline.
function subQueries(question: string): string[] {
  if (/\bvs\.?\b|\bcompare\b|\band\b/i.test(question)) {
    const parts = question.split(/\s+and\s+|\s+vs\.?\s+/i).map((s) => s.trim().replace(/[?.]+$/, "")).filter(Boolean);
    if (parts.length >= 2) return parts.slice(0, 2);
  }
  return [question];
}

export function createFakeProvider(): LLMProvider {
  return {
    name: "fake",
    async *streamChat(
      messages: ChatMessage[],
      opts: StreamOptions = {},
    ): AsyncIterable<StreamEvent> {
      const hasTools = !!opts.tools && opts.tools.length > 0;

      if (!hasTools) {
        const last = messageText(messages[messages.length - 1]?.content ?? "");
        const reply = `You said: "${last}". This reply comes from the fake provider.`;
        for (const word of reply.split(" ")) yield { type: "text", text: word + " " };
        yield { type: "done", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } };
        return;
      }

      // Agent mode: search until we've done one call per sub-query, then answer.
      const done = toolResults(messages).length;
      const queries = subQueries(originalQuestion(messages));
      if (done < queries.length) {
        const query = queries[done] ?? queries[0]!;
        yield { type: "tool_use", id: `fake-call-${done + 1}`, name: "search_memory", input: { query, source: "any" } };
        yield { type: "done", stopReason: "tool_use" };
        return;
      }

      const results = toolResults(messages);
      const firstLine = results[0]?.split("\n").find((l) => l.trim()) ?? "(nothing)";
      const reply =
        `[fake answer] I ran ${results.length} search(es) for "${originalQuestion(messages)}". ` +
        `Top hit: ${firstLine.slice(0, 140)}`;
      for (const word of reply.split(" ")) yield { type: "text", text: word + " " };
      yield { type: "done", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
}
