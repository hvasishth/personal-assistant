// Recovery worker for parked agent runs. The browser's answer is stored
// durably before the loop runs (db/agentRuns.ts), so if the process died — or
// the loop threw — mid-apply, the answer is still in the row. This polls for
// such rows (lease expired, or released for retry), takes the lease, and
// re-applies them; after MAX_APPLY_ATTEMPTS the run is marked 'failed'.
//
// No browser is connected when this runs, so nothing is streamed: the finished
// reply is saved to the conversation and shows up when it's reloaded.

import { claimRecoverableRun, failExhaustedRuns } from "../db/agentRuns";
import { applyParkedRun, type TurnDeps } from "./turn";
import { log } from "../logger";

export function startRunRecovery(deps: TurnDeps, intervalMs = 30_000): () => void {
  let running = false; // don't overlap ticks within this process

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const failed = await failExhaustedRuns(deps.pool);
      if (failed > 0) log.error(`gave up on ${failed} agent run(s) after repeated failures`);
      for (let run = await claimRecoverableRun(deps.pool); run; run = await claimRecoverableRun(deps.pool)) {
        log.warn(`recovering agent run ${run.id} (attempt ${run.attempts})`);
        await applyParkedRun(deps, run, () => {});
      }
    } catch (err) {
      log.error("agent run recovery tick failed:", err);
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref(); // never keep the process alive just for this
  return () => clearInterval(timer);
}
