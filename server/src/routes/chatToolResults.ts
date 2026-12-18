import type { Request, Response } from "express";
import type { LLMProvider } from "../llm/types";
import type { Pool } from "../db";
import type { EmbeddingProvider } from "../embeddings/types";
import type { ClientToolResult } from "../agent/loop";
import { findAgentRun, storeResultsAndClaim } from "../db/agentRuns";
import { applyParkedRun, type SendEvent } from "../agent/turn";
import { log } from "../logger";

// A client's tool result is UNTRUSTED input (it's the browser talking, and it
// goes straight into the model's context), so cap its size.
const MAX_RESULT_CHARS = 10_000;

// POST /api/chat/tool-results
//   body: { assistantMessageId: string,
//           results: [{ toolCallId: string, content: string, isError?: boolean }] }
//
// The second half of a client-side tool call. The agent loop paused and parked
// its state in `agent_runs` (see routes/chat.ts); the browser ran the tool and
// sends the result here. We store the answer, resume the loop, and stream
// the continuation back as SSE — the same events as /api/chat. The loop may
// pause again (another client tool), in which case this response ends with a
// fresh `client_tool_request` and the cycle repeats.
export function makeChatToolResultsRoute(
  llmProvider: LLMProvider,
  pool: Pool,
  embeddingProvider: EmbeddingProvider,
) {
  return async function chatToolResults(req: Request, res: Response): Promise<void> {
    const userId = req.userId;
    const body = (req.body ?? {}) as { assistantMessageId?: unknown; results?: unknown };
    const assistantMessageId =
      typeof body.assistantMessageId === "string" ? body.assistantMessageId : undefined;
    if (!userId) {
      res.status(401).json({ error: "not authenticated" });
      return;
    }

    // ── Validate the body. ────────────────────────────────────────────────────
    const results: ClientToolResult[] = [];
    if (Array.isArray(body.results)) {
      for (const r of body.results as Record<string, unknown>[]) {
        if (typeof r?.toolCallId !== "string" || typeof r?.content !== "string") continue;
        results.push({
          toolCallId: r.toolCallId,
          content: r.content.slice(0, MAX_RESULT_CHARS),
          isError: r.isError === true,
        });
      }
    }
    if (!assistantMessageId || results.length === 0 || results.length !== (body.results as unknown[]).length) {
      res.status(400).json({
        error: "body must be { assistantMessageId, results: [{ toolCallId, content }] }",
      });
      return;
    }

    // ── The results must answer exactly the calls we're waiting on. ──────────
    const parked = await findAgentRun(pool, assistantMessageId, userId);
    if (!parked) {
      res.status(404).json({ error: "no paused tool call for that message" });
      return;
    }
    const waiting = new Set(parked.pending.map((p) => p.id));
    const given = new Set(results.map((r) => r.toolCallId));
    if (waiting.size !== given.size || [...waiting].some((id) => !given.has(id))) {
      res.status(400).json({ error: "results must answer exactly the pending tool calls" });
      return;
    }

    // ── Accept it: store the answer durably and take the lease in one step.
    //    Only one request wins; a duplicate gets 409. If this process dies
    //    from here on, the recovery worker re-applies the stored answer. ────────
    const run = await storeResultsAndClaim(pool, assistantMessageId, userId, results);
    if (!run) {
      res.status(409).json({ error: "this tool call was already answered" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const sendEvent: SendEvent = (event, data) => {
      log.trace("sse ->", event, data);
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    await applyParkedRun({ pool, llmProvider, embeddingProvider }, run, sendEvent);
    res.end();
  };
}
