// Data access for the `agent_runs` table — agent loops parked while they wait
// for the browser to run a client-side tool. See db/schema.sql for the why.
//
// Lifecycle of a row:
//   saveAgentRun            -> 'awaiting_client'  (loop paused, waiting on browser)
//   storeResultsAndClaim    -> 'applying'         (browser's answer stored + lease taken, atomically)
//   releaseRunForRetry      -> 'results_received' (apply failed; lease dropped)
//   claimRecoverableRun     -> 'applying'         (recovery worker retries a stored answer —
//                                                  also covers a crashed process, whose
//                                                  lease simply expires)
//   deleteAgentRun          -> gone               (turn finished)
//   after MAX_APPLY_ATTEMPTS -> 'failed'
//
// The state blob is opaque to this file (the loop owns its shape); we just
// store and load it as JSONB.

import type { Pool } from "./index";
import type { AgentState, ClientToolResult, PendingClientCall } from "../agent/loop";

export const MAX_APPLY_ATTEMPTS = 3;
// How long a holder may run the loop before others may take the run over. There
// is no heartbeat, so this must exceed the slowest realistic resume.
const LEASE_SECONDS = 300;

export interface AgentRunRow {
  id: string;
  conversation_id: string;
  user_id: string;
  state: AgentState;
  pending: PendingClientCall[];
  reply_text: string;
  status: "awaiting_client" | "applying" | "results_received" | "failed";
  client_results: ClientToolResult[] | null;
  attempts: number;
}

const COLUMNS =
  "id, conversation_id, user_id, state, pending, reply_text, status, client_results, attempts";

// Park (or re-park) a run. Upsert so a run that pauses a second time in the
// same turn overwrites its earlier state and starts a fresh cycle.
export async function saveAgentRun(
  pool: Pool,
  run: {
    id: string;
    conversationId: string;
    userId: string;
    state: AgentState;
    pending: PendingClientCall[];
    replyText: string;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, conversation_id, user_id, state, pending, reply_text)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
     ON CONFLICT (id) DO UPDATE
       SET state = EXCLUDED.state, pending = EXCLUDED.pending,
           reply_text = EXCLUDED.reply_text, status = 'awaiting_client',
           client_results = NULL, lease_expires_at = NULL, attempts = 0,
           updated_at = now()`,
    [run.id, run.conversationId, run.userId, JSON.stringify(run.state), JSON.stringify(run.pending), run.replyText],
  );
}

// Read a run without changing it — used to validate a tool-results request
// before accepting it. Scoped to the user so one user can't touch another's run.
export async function findAgentRun(
  pool: Pool,
  id: string,
  userId: string,
): Promise<AgentRunRow | undefined> {
  const { rows } = await pool.query<AgentRunRow>(
    `SELECT ${COLUMNS} FROM agent_runs WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return rows[0];
}

// Accept the browser's answer: store it durably AND take the lease, in one
// statement. Returns the row only for the ONE caller that flips
// 'awaiting_client' -> 'applying'; a duplicate POST gets undefined.
export async function storeResultsAndClaim(
  pool: Pool,
  id: string,
  userId: string,
  results: ClientToolResult[],
): Promise<AgentRunRow | undefined> {
  const { rows } = await pool.query<AgentRunRow>(
    `UPDATE agent_runs
        SET client_results = $3::jsonb, status = 'applying', attempts = 1,
            lease_expires_at = now() + make_interval(secs => $4), updated_at = now()
      WHERE id = $1 AND user_id = $2 AND status = 'awaiting_client'
      RETURNING ${COLUMNS}`,
    [id, userId, JSON.stringify(results), LEASE_SECONDS],
  );
  return rows[0];
}

// Recovery worker: take over one run whose stored answer still needs applying —
// either a failed apply waiting for retry, or one whose holder died (lease
// expired). SKIP LOCKED lets several server instances poll without colliding.
export async function claimRecoverableRun(pool: Pool): Promise<AgentRunRow | undefined> {
  const { rows } = await pool.query<AgentRunRow>(
    `UPDATE agent_runs
        SET status = 'applying', attempts = attempts + 1,
            lease_expires_at = now() + make_interval(secs => $2), updated_at = now()
      WHERE id = (
        SELECT id FROM agent_runs
         WHERE client_results IS NOT NULL AND attempts < $1
           AND (status = 'results_received'
                OR (status = 'applying' AND lease_expires_at < now()))
         ORDER BY updated_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}`,
    [MAX_APPLY_ATTEMPTS, LEASE_SECONDS],
  );
  return rows[0];
}

// An apply attempt failed in-process: drop the lease so the recovery worker can
// retry — or mark the run failed if it has used up its attempts.
export async function releaseRunForRetry(pool: Pool, id: string): Promise<void> {
  await pool.query(
    `UPDATE agent_runs
        SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'results_received' END,
            lease_expires_at = NULL, updated_at = now()
      WHERE id = $1`,
    [id, MAX_APPLY_ATTEMPTS],
  );
}

// Runs whose holder died on the LAST allowed attempt never reach
// releaseRunForRetry; mark them failed once their lease has expired.
export async function failExhaustedRuns(pool: Pool): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE agent_runs SET status = 'failed', updated_at = now()
      WHERE status = 'applying' AND lease_expires_at < now() AND attempts >= $1`,
    [MAX_APPLY_ATTEMPTS],
  );
  return rowCount ?? 0;
}

// The turn finished; nothing left to resume.
export async function deleteAgentRun(pool: Pool, id: string): Promise<void> {
  await pool.query(`DELETE FROM agent_runs WHERE id = $1`, [id]);
}
