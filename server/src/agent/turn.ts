// Everything that happens AROUND the agent loop for one assistant turn, shared
// by the three places that run it: POST /api/chat (first run), POST
// /api/chat/tool-results (resume with the browser's answer) and the recovery
// worker (re-apply a stored answer after a failure or crash).
//
//   - agentEventCallbacks: loop activity -> SSE events + accumulated reply text
//   - settleAgentOutcome:  what to do with a paused / complete outcome
//   - applyParkedRun:      resume a parked run from its STORED answer
//   - persistAssistantReply / embedTurnIntoCorpus: saving the reply

import type { Pool } from "../db";
import type { LLMProvider } from "../llm/types";
import type { EmbeddingProvider } from "../embeddings/types";
import { touchConversation } from "../db/conversations";
import { setTurnEmbedding, upsertAssistantMessage } from "../db/messages";
import {
  saveAgentRun,
  deleteAgentRun,
  releaseRunForRetry,
  type AgentRunRow,
} from "../db/agentRuns";
import { autoTitleConversation } from "../conversations/title";
import { resumeAgent, type AgentCallbacks, type AgentOutcome } from "./loop";
import { log } from "../logger";

export const CLIENT_TOOL_REQUEST_EVENT = "client_tool_request";

export type SendEvent = (event: string, data: unknown) => void;

export interface TurnDeps {
  pool: Pool;
  llmProvider: LLMProvider;
  embeddingProvider: EmbeddingProvider;
}

// Embed a stored chat turn into the recall corpus, in the background. Live chat
// writes a message with no embedding, so the recall pipeline's vector arm can't
// see it until it's embedded here (lexical + time search works regardless). The
// message row already exists; we only fill its embedding. Fire-and-forget — it
// owns its errors and must never delay or break the chat response.
export async function embedTurnIntoCorpus(
  pool: Pool,
  embeddingProvider: EmbeddingProvider,
  messageId: string,
  content: string,
): Promise<void> {
  try {
    const [vec] = await embeddingProvider.embed([content]);
    if (vec) await setTurnEmbedding(pool, messageId, vec, embeddingProvider.name);
  } catch (err) {
    log.warn("[recall] turn embed failed:", err);
  }
}

// Save the assistant's reply and, if it finished cleanly, embed it into the
// recall corpus (background).
export async function persistAssistantReply(
  pool: Pool,
  embeddingProvider: EmbeddingProvider,
  reply: { id: string; conversationId: string; content: string; completed: boolean },
): Promise<void> {
  await upsertAssistantMessage(pool, {
    id: reply.id,
    conversationId: reply.conversationId,
    content: reply.content,
    status: reply.completed ? "complete" : "incomplete",
  });
  await touchConversation(pool, reply.conversationId);
  if (reply.completed) {
    void embedTurnIntoCorpus(pool, embeddingProvider, reply.id, reply.content);
  }
}

// Forward the loop's activity as SSE events. `onText` lets the caller also
// accumulate the reply text it will persist.
export function agentEventCallbacks(
  sendEvent: SendEvent,
  onText: (text: string) => void,
): AgentCallbacks {
  return {
    onText: (t) => {
      onText(t);
      sendEvent("token", { text: t });
    },
    onToolCall: (c) => sendEvent("tool_call", c),
    onToolResult: (r) =>
      sendEvent("tool_result", { step: r.step, isError: r.isError, preview: r.content.slice(0, 500) }),
  };
}

// The one place that decides what a loop outcome means.
//   paused   -> park the loop's state in the DB and tell the browser which tools
//               to run. Nothing stays in memory.
//   complete -> the turn is over; drop any parked row.
// Returns whether the turn completed.
export async function settleAgentOutcome(
  pool: Pool,
  outcome: AgentOutcome,
  turn: { assistantMessageId: string; conversationId: string; userId: string; replyText: string },
  sendEvent: SendEvent,
): Promise<{ completed: boolean }> {
  if (outcome.status === "paused") {
    await saveAgentRun(pool, {
      id: turn.assistantMessageId,
      conversationId: turn.conversationId,
      userId: turn.userId,
      state: outcome.state,
      pending: outcome.pending,
      replyText: turn.replyText,
    });
    sendEvent(CLIENT_TOOL_REQUEST_EVENT, { calls: outcome.pending });
    sendEvent("done", { usage: null, steps: outcome.steps, paused: true });
    return { completed: false };
  }
  await deleteAgentRun(pool, turn.assistantMessageId);
  sendEvent("done", { usage: null, steps: outcome.steps });
  return { completed: true };
}

// Resume a run from the answer STORED on its row. The caller must already hold
// the lease (storeResultsAndClaim or claimRecoverableRun). `sendEvent` is the
// live SSE stream when a browser is connected, or a no-op for the recovery
// worker — the user then sees the finished reply when the conversation reloads.
export async function applyParkedRun(
  deps: TurnDeps,
  run: AgentRunRow,
  sendEvent: SendEvent,
): Promise<void> {
  const { pool, llmProvider, embeddingProvider } = deps;
  if (!run.client_results) throw new Error(`run ${run.id} has no stored client results`);

  let replyText = run.reply_text; // text shown before the pause + this segment
  let completed = false;
  try {
    const outcome = await resumeAgent(
      deps,
      run.state,
      run.client_results,
      agentEventCallbacks(sendEvent, (t) => (replyText += t)),
    );
    ({ completed } = await settleAgentOutcome(
      pool,
      outcome,
      { assistantMessageId: run.id, conversationId: run.conversation_id, userId: run.user_id, replyText },
      sendEvent,
    ));
  } catch (err) {
    // Keep the stored answer; the recovery worker will retry (or give up).
    log.error(`apply of run ${run.id} failed (attempt ${run.attempts}):`, err);
    await releaseRunForRetry(pool, run.id).catch((e) => log.error("release failed:", e));
    sendEvent("error", { message: err instanceof Error ? err.message : "resume failed" });
  }

  if (replyText) {
    try {
      await persistAssistantReply(pool, embeddingProvider, {
        id: run.id,
        conversationId: run.conversation_id,
        content: replyText,
        completed,
      });
    } catch (err) {
      log.error("failed to persist assistant message:", err);
    }
  }

  // Titling was skipped when the turn paused; do it now that it finished. It
  // seeds from the user's question: the last plain-text user message.
  if (completed) {
    const question = [...run.state.messages]
      .reverse()
      .find((m) => m.role === "user" && typeof m.content === "string");
    if (question && typeof question.content === "string") {
      void autoTitleConversation(pool, llmProvider, run.conversation_id, question.content);
    }
  }
}
