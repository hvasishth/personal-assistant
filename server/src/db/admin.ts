// Read queries for the dev admin inspector. Unlike the rest of db/, these are
// deliberately CROSS-USER (the admin picks whose data to look at), so they are
// only ever reached behind the ADVISOR_ADMIN flag — never in normal request
// flow. Read-only; no mutations here.

import type { Pool } from "./index";

export interface AdminUser {
  id: string;
  email: string;
  conversations: number;
  turns: number;
  facts: number;
}

export interface Page<T> {
  rows: T[];
  total: number;
}

export interface AdminFact {
  id: string;
  content: string;
  subject: string | null;
  created_at: string;
  superseded_by: string | null;
  source_message_id: string | null;
  embedded: boolean;
}

export interface AdminTurn {
  id: string;
  conversation_id: string;
  conversation_title: string | null;
  role: string;
  surface: string;
  seq: number | null;
  created_at: string;
  embedded: boolean;
  content: string;
}

export interface AdminConversation {
  id: string;
  title: string | null;
  source: string;
  started_at: string | null;
  created_at: string;
  updated_at: string;
  turns: number;
}

// Users with per-user counts, for the picker. Includes every account (the CLI
// eval users and real signups alike).
export async function adminListUsers(pool: Pool): Promise<AdminUser[]> {
  const { rows } = await pool.query<AdminUser>(
    `SELECT u.id, u.email,
            (SELECT count(*) FROM conversations c WHERE c.user_id = u.id)::int AS conversations,
            (SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id
              WHERE c.user_id = u.id)::int AS turns,
            (SELECT count(*) FROM facts f WHERE f.user_id = u.id)::int AS facts
       FROM users u
      ORDER BY u.email`,
  );
  return rows;
}

export async function adminListFacts(
  pool: Pool,
  userId: string,
  opts: { q?: string; limit: number; offset: number },
): Promise<Page<AdminFact>> {
  const q = opts.q?.trim() ? `%${opts.q.trim()}%` : null;
  const { rows } = await pool.query<AdminFact>(
    `SELECT id, content, subject, created_at::text AS created_at,
            superseded_by, source_message_id,
            (embedding IS NOT NULL) AS embedded
       FROM facts
      WHERE user_id = $1
        AND ($2::text IS NULL OR content ILIKE $2)
      ORDER BY created_at DESC
      LIMIT $3 OFFSET $4`,
    [userId, q, opts.limit, opts.offset],
  );
  const { rows: countRows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM facts
      WHERE user_id = $1 AND ($2::text IS NULL OR content ILIKE $2)`,
    [userId, q],
  );
  return { rows, total: countRows[0]?.total ?? 0 };
}

// Distinct surfaces present for a user, so the UI can offer a filter.
export async function adminTurnSurfaces(pool: Pool, userId: string): Promise<string[]> {
  const { rows } = await pool.query<{ surface: string }>(
    `SELECT DISTINCT m.surface
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1
      ORDER BY m.surface`,
    [userId],
  );
  return rows.map((r) => r.surface);
}

export async function adminListTurns(
  pool: Pool,
  userId: string,
  opts: { q?: string; surface?: string; limit: number; offset: number },
): Promise<Page<AdminTurn>> {
  const q = opts.q?.trim() ? `%${opts.q.trim()}%` : null;
  const surface = opts.surface?.trim() ? opts.surface.trim() : null;
  const where = `c.user_id = $1
        AND ($2::text IS NULL OR m.content ILIKE $2)
        AND ($3::text IS NULL OR m.surface = $3)`;
  const { rows } = await pool.query<AdminTurn>(
    `SELECT m.id, m.conversation_id, c.title AS conversation_title,
            m.role, m.surface, m.seq, m.created_at::text AS created_at,
            (m.embedding IS NOT NULL) AS embedded, m.content
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE ${where}
      ORDER BY m.created_at DESC, m.id
      LIMIT $4 OFFSET $5`,
    [userId, q, surface, opts.limit, opts.offset],
  );
  const { rows: countRows } = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE ${where}`,
    [userId, q, surface],
  );
  return { rows, total: countRows[0]?.total ?? 0 };
}

export async function adminListConversations(
  pool: Pool,
  userId: string,
): Promise<AdminConversation[]> {
  const { rows } = await pool.query<AdminConversation>(
    `SELECT c.id, c.title, c.source, c.started_at::text AS started_at,
            c.created_at::text AS created_at, c.updated_at::text AS updated_at,
            (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id)::int AS turns
       FROM conversations c
      WHERE c.user_id = $1
      ORDER BY c.updated_at DESC`,
    [userId],
  );
  return rows;
}
