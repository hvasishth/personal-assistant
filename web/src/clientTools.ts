// Tools the model can ask the BROWSER to run. The server pauses the agent loop
// when the model calls one (see server/src/agent/loop.ts); Chat runs it here and
// POSTs the result back. To add a browser tool: add its schema to the server's
// CLIENT_TOOLS (agent/tools.ts), and a handler to `clientToolHandlers` below.

import type { ClientToolCall, ClientToolResult } from "./api";

// What a handler may do to the page. Chat supplies these.
export interface ClientToolContext {
  // Show a question to the user and resolve with their answer.
  ask(question: string, options: string[]): Promise<string>;
}

type Handler = (input: Record<string, unknown>, ctx: ClientToolContext) => Promise<string>;

const clientToolHandlers: Record<string, Handler> = {
  ask_user: async (input, ctx) => {
    const question = typeof input.question === "string" ? input.question : "";
    if (!question) throw new Error("ask_user needs a `question`");
    const options = Array.isArray(input.options)
      ? input.options.filter((o): o is string => typeof o === "string")
      : [];
    return ctx.ask(question, options);
  },
};

// Run one call. A failure becomes an error result (so the model can recover)
// rather than an exception that would strand the paused turn.
export async function runClientTool(
  call: ClientToolCall,
  ctx: ClientToolContext,
): Promise<ClientToolResult> {
  const handler = clientToolHandlers[call.name];
  if (!handler) {
    return { toolCallId: call.id, content: `unknown client tool: ${call.name}`, isError: true };
  }
  try {
    const input = (typeof call.input === "object" && call.input !== null ? call.input : {}) as Record<string, unknown>;
    return { toolCallId: call.id, content: await handler(input, ctx) };
  } catch (err) {
    return { toolCallId: call.id, content: err instanceof Error ? err.message : String(err), isError: true };
  }
}
