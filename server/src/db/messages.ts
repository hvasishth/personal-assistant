// Data access for the `messages` table — the single home for everything that
// touches a message/turn. Two features share this table, which is exactly why
// it's one file rather than split across folders:
//   - chat: insert/read the turns of a live conversation (client-minted UUIDs,
//     idempotent on id);
//   - recall: search the turns as a corpus (time-filtered lexical + vector) and
//     fill embeddings on ingest/backfill.
//
// Plain parameterized SQL — no ORM. UUIDs come back from node-postgres as
// strings, and timestamptz as a Date, so time columns are cast ::text where a
// string is wanted (see hydrateTurns).

import type { Pool } from "./index";
import { toVectorLiteral } from "./vector";
import type { ScoredTurn, TurnRow } from "../recall/types";

export type Role = "user" | "assistant" | "system";

// Whether an assistant turn finished streaming cleanly. User turns are always
// "complete"; an assistant turn is "incomplete" if the stream dropped before
// the provider signalled done (see routes/chat.ts).
export type MessageStatus = "complete" | "incomplete";

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: Role;
  content: string;
  status: MessageStatus;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Chat: the turns of a live conversation.
// ---------------------------------------------------------------------------

// Insert the user's turn. Returns true if newly inserted, false if a row with
// this id already existed (a duplicate request). The id is the idempotency key.
export async function insertUserMessage(
  pool: Pool,
  msg: { id: string; conversationId: string; content: string },
): Promise<boolean> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO messages (id, conversation_id, role, content)
     VALUES ($1, $2, 'user', $3)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [msg.id, msg.conversationId, msg.content],
  );
  return rows.length > 0;
}

export async function findMessageById(
  pool: Pool,
  id: string,
): Promise<MessageRow | undefined> {
  const { rows } = await pool.query<MessageRow>(
    `SELECT id, conversation_id, role, content, status, created_at
       FROM messages WHERE id = $1`,
    [id],
  );
  return rows[0];
}

// All messages in a conversation, oldest first — the raw material for the prompt.
export async function loadHistory(
  pool: Pool,
  conversationId: string,
): Promise<MessageRow[]> {
  const { rows } = await pool.query<MessageRow>(
    `SELECT id, conversation_id, role, content, status, created_at
       FROM messages
      WHERE conversation_id = $1
      ORDER BY created_at ASC, id ASC`,
    [conversationId],
  );
  return rows;
}

// Save the assistant's reply and its status. Upsert on id so even a racing
// duplicate request overwrites the same row rather than creating a second one,
// and so regenerating an 'incomplete' turn replaces it (content + status).
export async function upsertAssistantMessage(
  pool: Pool,
  msg: {
    id: string;
    conversationId: string;
    content: string;
    status: MessageStatus;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO messages (id, conversation_id, role, content, status)
     VALUES ($1, $2, 'assistant', $3, $4)
     ON CONFLICT (id) DO UPDATE
       SET content = EXCLUDED.content, status = EXCLUDED.status`,
    [msg.id, msg.conversationId, msg.content, msg.status],
  );
}

// ---------------------------------------------------------------------------
// Recall: the same turns as a searchable corpus.
// ---------------------------------------------------------------------------

// A time window with nullable, open-ended bounds. start is inclusive, end
// exclusive — matching the spec's `ts >= start AND ts < end`.
export interface TimeRange {
  start: string | null;
  end: string | null;
}

interface SearchFilters {
  timeRange: TimeRange | null;
  surfaces: string[]; // empty = any surface
}

// Lexical search: time filter + full-text match in one query, ranked by
// ts_rank_cd. websearch_to_tsquery ANDs its terms by default, so one unusual
// word can return zero rows. Returns at most `limit`, pre-ranked best-first.
export async function searchTurnsLexical(
  pool: Pool,
  userId: string,
  queryText: string,
  filters: SearchFilters,
  limit: number,
): Promise<ScoredTurn[]> {
  if (!queryText.trim()) return [];
  const start = filters.timeRange?.start ?? null;
  const end = filters.timeRange?.end ?? null;
  const surfaces = filters.surfaces.length > 0 ? filters.surfaces : null;
  const { rows } = await pool.query<{ id: string; score: number }>(
    `SELECT m.id, ts_rank_cd(m.content_tsv, q) AS score
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id,
            websearch_to_tsquery('english', $2) AS q
      WHERE c.user_id = $1
        AND m.content_tsv @@ q
        AND ($3::timestamptz IS NULL OR m.created_at >= $3)
        AND ($4::timestamptz IS NULL OR m.created_at <  $4)
        AND ($5::text[]      IS NULL OR m.surface = ANY($5))
      ORDER BY score DESC
      LIMIT $6`,
    [userId, queryText, start, end, surfaces, limit],
  );
  return rows.map((r) => ({ id: r.id, score: Number(r.score) }));
}

// Vector search: the same time filter, ranked by cosine distance to the question
// embedding. Score is reported as (1 - distance) so higher is better, consistent
// with the lexical side; ranking itself uses list order.
export async function searchTurnsVector(
  pool: Pool,
  userId: string,
  embedding: number[],
  filters: SearchFilters,
  limit: number,
): Promise<ScoredTurn[]> {
  const start = filters.timeRange?.start ?? null;
  const end = filters.timeRange?.end ?? null;
  const surfaces = filters.surfaces.length > 0 ? filters.surfaces : null;
  const { rows } = await pool.query<{ id: string; distance: number }>(
    `SELECT m.id, (m.embedding <=> $2::vector) AS distance
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1
        AND m.embedding IS NOT NULL
        AND ($3::timestamptz IS NULL OR m.created_at >= $3)
        AND ($4::timestamptz IS NULL OR m.created_at <  $4)
        AND ($5::text[]      IS NULL OR m.surface = ANY($5))
      ORDER BY distance
      LIMIT $6`,
    [userId, toVectorLiteral(embedding), start, end, surfaces, limit],
  );
  return rows.map((r) => ({ id: r.id, score: 1 - Number(r.distance) }));
}

// Hydrate fused ids into full turns (with the conversation title), preserving
// the order of `ids` — the fused ranking — rather than the DB's order.
export async function hydrateTurns(
  pool: Pool,
  ids: string[],
): Promise<TurnRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await pool.query<{
    id: string;
    conversation_id: string;
    conversation_title: string | null;
    seq: number | null;
    speaker: string;
    surface: string;
    ts: string;
    text: string;
  }>(
    `SELECT m.id,
            m.conversation_id,
            c.title AS conversation_title,
            m.seq,
            m.role  AS speaker,
            m.surface,
            m.created_at::text AS ts,
            m.content AS text
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = ANY($1)`,
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is NonNullable<typeof r> => r !== undefined)
    .map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      conversationTitle: r.conversation_title,
      seq: r.seq,
      speaker: r.speaker,
      surface: r.surface,
      ts: r.ts,
      text: r.text,
    }));
}

// Pull the immediate neighbours of a turn (same conversation, nearby seq/time)
// so an answer can show a hit in context. Ordered by seq then time.
export async function neighbourTurns(
  pool: Pool,
  turn: TurnRow,
  radius: number,
): Promise<TurnRow[]> {
  const { rows } = await pool.query<{
    id: string;
    conversation_id: string;
    conversation_title: string | null;
    seq: number | null;
    speaker: string;
    surface: string;
    ts: string;
    text: string;
  }>(
    `SELECT m.id, m.conversation_id, c.title AS conversation_title, m.seq,
            m.role AS speaker, m.surface, m.created_at::text AS ts, m.content AS text
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE m.conversation_id = $1
      ORDER BY m.seq NULLS LAST, m.created_at
    `,
    [turn.conversationId],
  );
  const idx = rows.findIndex((r) => r.id === turn.id);
  if (idx === -1) return [];
  const slice = rows.slice(Math.max(0, idx - radius), idx + radius + 1);
  return slice.map((r) => ({
    id: r.id,
    conversationId: r.conversation_id,
    conversationTitle: r.conversation_title,
    seq: r.seq,
    speaker: r.speaker,
    surface: r.surface,
    ts: r.ts,
    text: r.text,
  }));
}

// Insert one turn (ingest). ON CONFLICT DO NOTHING (the id PK or the
// content_hash) makes re-ingest a no-op. Returns true if a row was inserted.
export async function insertTurn(
  pool: Pool,
  turn: {
    id: string;
    conversationId: string;
    role: string;
    content: string;
    seq: number;
    surface: string;
    ts: string;
    contentHash: string;
    embedding: number[] | null;
    embeddingModel: string | null;
  },
): Promise<boolean> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO messages
       (id, conversation_id, role, content, status, seq, surface, created_at,
        content_hash, embedding, embedding_model)
     VALUES ($1, $2, $3, $4, 'complete', $5, $6, $7, $8, $9::vector, $10)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      turn.id,
      turn.conversationId,
      turn.role,
      turn.content,
      turn.seq,
      turn.surface,
      turn.ts,
      turn.contentHash,
      turn.embedding ? toVectorLiteral(turn.embedding) : null,
      turn.embeddingModel,
    ],
  );
  return rows.length > 0;
}

// Turns for this user that have content but no embedding yet — the backfill
// command embeds these so live-chat (or partially-ingested) turns become
// searchable by the vector side.
export async function listUnembeddedTurns(
  pool: Pool,
  userId: string,
  limit: number,
): Promise<{ id: string; text: string }[]> {
  const { rows } = await pool.query<{ id: string; text: string }>(
    `SELECT m.id, m.content AS text
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1
        AND m.embedding IS NULL
      ORDER BY m.created_at
      LIMIT $2`,
    [userId, limit],
  );
  return rows;
}

export async function setTurnEmbedding(
  pool: Pool,
  id: string,
  embedding: number[],
  model: string,
): Promise<void> {
  await pool.query(
    `UPDATE messages SET embedding = $2::vector, embedding_model = $3 WHERE id = $1`,
    [id, toVectorLiteral(embedding), model],
  );
}
