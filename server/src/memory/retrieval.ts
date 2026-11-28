import type { ChatMessage, LLMProvider } from "../llm/types";
import type { EmbeddingProvider } from "../embeddings/types";
import type { Pool } from "../db";
import type { MessageRow } from "../db/messages";
import { searchSimilarFacts, searchFactsByText, type FactRow } from "../db/facts";
import { parseQuery } from "../recall/queryParse";
import { retrieveTurns } from "../recall/retrieve";
import { reciprocalRankFusion, DEFAULT_RRF_K } from "../recall/fuse";
import type { ParsedQuery, TurnRow } from "../recall/types";
import { log } from "../logger";

// Retrieval + prompt assembly. Turns the stored history + the user's new message
// into the ChatMessage[] handed to the model. Runs on the time-to-first-token
// path (grounding goes in the system prompt, so the model can't start streaming
// until retrieval returns).
//
// ONE query path. The incoming message is understood once — parseQuery extracts
// a time window, key terms and the semantic intent — and that single parse plus
// a single query embedding drive BOTH memory layers:
//   - facts: distilled, durable statements about the user. Always-on grounding,
//     with NO hard time gate — a stable fact ("my manager is X") must not be
//     hidden just because it was recorded outside the asked-about window.
//   - recall turns: verbatim history, HARD time- and surface-filtered. This is
//     what answers "what did we decide last week?".
// Both sources are hybrid (lexical + vector) and fuse through the one shared
// Reciprocal Rank Fusion (recall/fuse). They stay separate corpora because facts
// are deduped/superseded (they resolve "I changed my mind"), but the machinery —
// parse, embed, fuse — is shared. The time filter is applied per source, not
// globally, which is the one thing a naive single index would get wrong.
//
// Query contextualization: a follow-up like "and for dinner?" is a weak query on
// its own, so facts also retrieve against a window of recent user turns at
// reduced weight. Lexical search uses the parsed key terms (falling back to the
// raw message), since plainto_tsquery ANDs its terms.

export interface RetrievalDeps {
  pool: Pool;
  embeddingProvider: EmbeddingProvider;
  llmProvider: LLMProvider; // for query parsing (resolving "last week" -> a date window)
}

export interface RetrievalArgs {
  userId: string;
  conversationId: string;
  history: MessageRow[];
  userMessage: string;
  currentMessageId?: string; // the just-inserted user turn, excluded from its own recall
}

const RECALL_TOP_K = 5; // time-filtered turns pulled into the prompt
const RECALL_SNIPPET_CHARS = 400; // truncate long turns so the prompt stays lean
const PER_SOURCE = 8; // facts pulled from each search
const MAX_FACTS = 6; // facts that survive fusion into the prompt
const CONTEXT_TURNS = 3; // recent user turns used as retrieval context
const CONTEXT_WEIGHT = 0.5; // context hits count this much vs the live message (1.0)

// Everything the two sources need, computed once from the incoming message.
interface RetrievalPlan {
  userId: string;
  userMessage: string;
  parsed: ParsedQuery;
  messageEmbedding: number[] | null; // embedding of the live message
  contextEmbedding: number[] | null; // embedding of the recent-context window
  currentMessageId?: string;
}

// One fact that survived fusion into the prompt — id (for scoring) + content
// (for rendering).
export interface FactHit {
  id: string;
  content: string;
}

// The structured grounding for one message: what each source returned, before
// rendering. buildPromptMessages renders this into the system prompt; the
// grounding eval scores it directly (did the right fact/turn land?).
export interface Grounding {
  parsed: ParsedQuery;
  facts: FactHit[];
  turns: TurnRow[];
}

// Retrieve the grounding for a message — the ONE query path. A single parse plus
// a single embedding batch feed both filter-aware sources. This is exactly the
// retrieval the chat runs; buildPromptMessages renders it, the eval scores it.
export async function retrieveGrounding(
  deps: RetrievalDeps,
  args: RetrievalArgs,
): Promise<Grounding> {
  const now = new Date();
  const recentContext = recentUserContext(args.history, args.userMessage);

  // ONE query understanding + ONE embedding batch, shared by both corpora.
  const [parsed, embeddings] = await Promise.all([
    parseQuery({ llmProvider: deps.llmProvider }, args.userMessage, now),
    deps.embeddingProvider.embed(
      recentContext ? [args.userMessage, recentContext] : [args.userMessage],
    ),
  ]);
  const plan: RetrievalPlan = {
    userId: args.userId,
    userMessage: args.userMessage,
    parsed,
    messageEmbedding: embeddings[0] ?? null,
    contextEmbedding: recentContext ? embeddings[1] ?? null : null,
    currentMessageId: args.currentMessageId,
  };

  // Two filter-aware sources, fed from the same parse, fused with the same RRF.
  const [facts, turns] = await Promise.all([
    retrieveFacts(deps, plan),
    retrieveRecallTurns(deps, plan),
  ]);
  return { parsed, facts, turns };
}

export async function buildPromptMessages(
  deps: RetrievalDeps,
  args: RetrievalArgs,
): Promise<ChatMessage[]> {
  const { parsed, facts, turns } = await retrieveGrounding(deps, args);

  // Observable: the parsed window and what each source returned.
  log.info("[recall] query:", args.userMessage);
  log.info(
    "[recall] timeRange:",
    JSON.stringify(parsed.timeRange),
    "keyTerms:",
    JSON.stringify(parsed.keyTerms),
  );
  log.info(
    `[recall] ${facts.length} fact(s), ${turns.length} turn(s):`,
    turns.map((t) => `${t.ts.slice(0, 10)}·${t.speaker}·${t.id.slice(0, 8)}`).join(", ") ||
      "(none)",
  );

  return [
    { role: "system", content: buildSystemPrompt(facts, turns) },
    ...toChatMessages(args.history),
  ];
}

// Facts source: hybrid search over the distilled `facts` store. Parse-aware on
// the lexical side (key terms), context-aware on the vector side, and with NO
// hard time filter — facts are the always-on profile layer. Fuses the three
// ranked lists with the shared RRF and returns the top hits (id + content).
async function retrieveFacts(
  deps: RetrievalDeps,
  plan: RetrievalPlan,
): Promise<FactHit[]> {
  const { userId, parsed, messageEmbedding, contextEmbedding } = plan;
  const lexText = parsed.keyTerms.length > 0 ? parsed.keyTerms.join(" ") : plan.userMessage;

  const [lexical, messageMatches, contextMatches] = await Promise.all([
    searchFactsByText(deps.pool, userId, lexText, PER_SOURCE),
    messageEmbedding ? searchSimilarFacts(deps.pool, userId, messageEmbedding, PER_SOURCE) : [],
    contextEmbedding ? searchSimilarFacts(deps.pool, userId, contextEmbedding, PER_SOURCE) : [],
  ]);

  const byId = new Map<string, FactHit>();
  for (const f of [...lexical, ...messageMatches, ...contextMatches]) {
    byId.set(f.id, { id: f.id, content: f.content });
  }
  const fusedIds = reciprocalRankFusion<FactRow>(
    [
      { list: messageMatches, weight: 1 }, // the live message — primary intent
      { list: lexical, weight: 1 }, // exact-term hits
      { list: contextMatches, weight: CONTEXT_WEIGHT }, // recent context — backfill
    ],
    DEFAULT_RRF_K,
  ).slice(0, MAX_FACTS);

  return fusedIds
    .map((id) => byId.get(id))
    .filter((f): f is FactHit => f !== undefined);
}

// Recall-turns source: time-filtered hybrid search over the raw turn corpus.
// retrieveTurns already runs lexical+vector under the parsed filter and fuses
// them (same RRF); here we apply the HARD time + surface filter — this is the
// "what did we decide last week?" path. Additive grounding, so a failure never
// breaks the chat response.
async function retrieveRecallTurns(
  deps: RetrievalDeps,
  plan: RetrievalPlan,
): Promise<TurnRow[]> {
  try {
    const turns = await retrieveTurns(
      { pool: deps.pool },
      {
        userId: plan.userId,
        parsed: plan.parsed,
        questionEmbedding: plan.messageEmbedding,
        mode: "hybrid",
        topK: RECALL_TOP_K + 1, // +1 headroom to drop the current message if it surfaces
      },
    );
    return turns.filter((t) => t.id !== plan.currentMessageId).slice(0, RECALL_TOP_K);
  } catch (err) {
    log.warn("[recall] turn retrieval failed, continuing without it:", err);
    return [];
  }
}

// The recent user turns that give a short follow-up its meaning. The current
// message is already the last user row in history (it's persisted before
// retrieval runs), so drop it — it's retrieved on its own — and return the few
// turns before it. Empty on the first turn of a conversation.
function recentUserContext(
  history: MessageRow[],
  currentMessage: string,
): string {
  const userTurns = history
    .filter((m) => m.role === "user")
    .map((m) => m.content);
  if (userTurns[userTurns.length - 1] === currentMessage) userTurns.pop();
  return userTurns.slice(-CONTEXT_TURNS).join("\n");
}

function buildSystemPrompt(facts: FactHit[], recallTurns: TurnRow[]): string {
  const instructions =
    "You are a helpful personal assistant. Answer the user's latest message " +
    "using the conversation so far, the known facts about the user, and any " +
    "relevant earlier turns below. The earlier turns are time-filtered to the " +
    "period the question implies, so prefer them for questions about what was " +
    "said or decided in a given timeframe. Never invent facts — if the material " +
    "doesn't cover something, say so or answer normally.";
  const sections = [instructions];
  if (facts.length > 0) {
    sections.push("Known facts about the user:\n" + facts.map((f) => `- ${f.content}`).join("\n"));
  }
  if (recallTurns.length > 0) {
    sections.push(
      "Relevant earlier turns (time-filtered recall):\n" +
        recallTurns.map(renderRecallTurn).join("\n"),
    );
  }
  return sections.join("\n\n");
}

// One retrieved turn, rendered for the prompt with its date/source so the model
// can ground a time-scoped answer and name where it came from.
function renderRecallTurn(t: TurnRow): string {
  const date = t.ts.slice(0, 10);
  const title = t.conversationTitle ?? "untitled";
  const text =
    t.text.length > RECALL_SNIPPET_CHARS
      ? t.text.slice(0, RECALL_SNIPPET_CHARS) + "…"
      : t.text;
  return `- [${date} · ${title} · ${t.speaker}] ${text}`;
}

// History rows -> the model's message shape. We only ever store 'user' and
// 'assistant' turns, so anything else is treated as 'user'.
export function toChatMessages(history: MessageRow[]): ChatMessage[] {
  return history.map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.content,
  }));
}
