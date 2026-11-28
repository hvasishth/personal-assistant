// Data access for the `conversations` table. Plain parameterized SQL — no ORM.
//
// Identity note: conversation PRIMARY KEYs are UUIDs minted by the CLIENT and
// sent in the request (optimistic UI + idempotency). Ingested corpora use
// deterministic UUIDs so re-ingest is a no-op. UUIDs come back as strings.
//
// Message rows live in ./messages — a conversation and its turns are separate
// tables, and the turn corpus is shared by chat and recall.

import type { Pool } from "./index";

export interface ConversationRow {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

// Create the conversation if it doesn't exist, then return its owner's user_id
// so the caller can enforce ownership (a user must not write into someone
// else's conversation by guessing a UUID). Written insert-then-read so a race
// between two "first" requests is safe: exactly one INSERT wins, both read back
// the same owner.
export async function getOrCreateConversation(
  pool: Pool,
  id: string,
  userId: string,
): Promise<string> {
  await pool.query(
    `INSERT INTO conversations (id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [id, userId],
  );
  const { rows } = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM conversations WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error("conversation vanished after insert");
  return row.user_id;
}

// List a user's conversations, most-recently-active first (for the sidebar).
export async function listConversations(
  pool: Pool,
  userId: string,
): Promise<ConversationRow[]> {
  const { rows } = await pool.query<ConversationRow>(
    `SELECT id, title, created_at, updated_at
       FROM conversations
      WHERE user_id = $1
      ORDER BY updated_at DESC`,
    [userId],
  );
  return rows;
}

// Look up a conversation's owner (read-only, no create) so a route can enforce
// ownership before loading its messages. Returns undefined if it doesn't exist.
export async function findConversationOwner(
  pool: Pool,
  id: string,
): Promise<string | undefined> {
  const { rows } = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM conversations WHERE id = $1`,
    [id],
  );
  return rows[0]?.user_id;
}

// One conversation's full row (incl. owner), for the metadata endpoint that the
// client polls for the async-generated title. Undefined if it doesn't exist.
export async function findConversation(
  pool: Pool,
  id: string,
): Promise<(ConversationRow & { user_id: string }) | undefined> {
  const { rows } = await pool.query<ConversationRow & { user_id: string }>(
    `SELECT id, user_id, title, created_at, updated_at
       FROM conversations WHERE id = $1`,
    [id],
  );
  return rows[0];
}

// Bump updated_at so conversations can be listed most-recent-first later.
export async function touchConversation(pool: Pool, id: string): Promise<void> {
  await pool.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [
    id,
  ]);
}

// Current title (null if untitled, undefined if the conversation is missing).
// Used to decide whether auto-titling still needs to run.
export async function getConversationTitle(
  pool: Pool,
  id: string,
): Promise<string | null | undefined> {
  const { rows } = await pool.query<{ title: string | null }>(
    `SELECT title FROM conversations WHERE id = $1`,
    [id],
  );
  return rows[0]?.title;
}

// Set the title only if it's still NULL, so a race (or a retry) can't clobber a
// title that's already there.
export async function setConversationTitleIfNull(
  pool: Pool,
  id: string,
  title: string,
): Promise<void> {
  await pool.query(
    `UPDATE conversations SET title = $2 WHERE id = $1 AND title IS NULL`,
    [id, title],
  );
}

// Upsert a conversation with ingest provenance (source + start time). Idempotent
// on the deterministic id, so re-ingest updates metadata rather than
// duplicating. Used by the recall ingest path.
export async function upsertIngestConversation(
  pool: Pool,
  conv: {
    id: string;
    userId: string;
    title: string | null;
    source: string;
    startedAt: string | null;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO conversations (id, user_id, title, source, started_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE
       SET title = COALESCE(EXCLUDED.title, conversations.title),
           source = EXCLUDED.source,
           started_at = COALESCE(EXCLUDED.started_at, conversations.started_at)`,
    [conv.id, conv.userId, conv.title, conv.source, conv.startedAt],
  );
}
