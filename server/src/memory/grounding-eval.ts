// Unified-path eval: scores what the chat's grounding actually lands in the
// prompt. For each golden question it runs retrieveGrounding — the SAME retrieval
// buildPromptMessages runs (one parse + embed → facts + recall turns) — and
// checks the expected material per source. Two levels:
//   - landed: is the expected row in the prompt at all (top MAX_FACTS / top-k)?
//   - rank:   recall@1 (is it the TOP row of its source?) and MRR.
// "landed" is the product-reality metric; recall@1/MRR expose ranking quality
// even when everything lands. Parse is live (not pinned), so parse quality is
// part of what's measured.

import { retrieveGrounding, type RetrievalDeps } from "./retrieval";

export interface GroundingGolden {
  question: string;
  expectedFactIds?: string[];
  expectedTurnIds?: string[];
}

export interface GroundingRow {
  question: string;
  factRank: number | null; // 1-based rank of first expected fact; 0 = scored-but-absent; null = not scored
  turnRank: number | null;
  factCount: number; // facts that landed in the prompt
  turnCount: number; // turns that landed in the prompt
}

export interface SourceScore {
  scored: number;
  landed: number; // expected row present in the prompt
  top1: number; // expected row was rank 1
  mrrSum: number;
}

export interface GroundingEvalResult {
  total: number;
  facts: SourceScore;
  turns: SourceScore;
  grounded: number; // questions where ALL declared expectations landed
  rows: GroundingRow[];
}

// 1-based rank of the first expected id in the ranked list, or 0 if absent.
function firstRank(ids: string[], expected: string[]): number {
  for (let i = 0; i < ids.length; i++) {
    if (expected.includes(ids[i]!)) return i + 1;
  }
  return 0;
}

function tally(score: SourceScore, rank: number): void {
  score.scored += 1;
  if (rank > 0) {
    score.landed += 1;
    score.mrrSum += 1 / rank;
    if (rank === 1) score.top1 += 1;
  }
}

export async function runGroundingEval(
  deps: RetrievalDeps,
  userId: string,
  golden: GroundingGolden[],
): Promise<GroundingEvalResult> {
  const facts: SourceScore = { scored: 0, landed: 0, top1: 0, mrrSum: 0 };
  const turns: SourceScore = { scored: 0, landed: 0, top1: 0, mrrSum: 0 };
  let grounded = 0;
  const rows: GroundingRow[] = [];

  for (const q of golden) {
    const g = await retrieveGrounding(deps, {
      userId,
      conversationId: "grounding-eval",
      history: [],
      userMessage: q.question,
    });
    const factIds = g.facts.map((f) => f.id);
    const turnIds = g.turns.map((t) => t.id);
    const factExp = q.expectedFactIds ?? [];
    const turnExp = q.expectedTurnIds ?? [];

    const factRank = factExp.length > 0 ? firstRank(factIds, factExp) : null;
    const turnRank = turnExp.length > 0 ? firstRank(turnIds, turnExp) : null;
    if (factRank !== null) tally(facts, factRank);
    if (turnRank !== null) tally(turns, turnRank);

    const declared = [factRank, turnRank].filter((r): r is number => r !== null);
    if (declared.length > 0 && declared.every((r) => r > 0)) grounded += 1;

    rows.push({
      question: q.question,
      factRank,
      turnRank,
      factCount: g.facts.length,
      turnCount: g.turns.length,
    });
  }

  return { total: golden.length, facts, turns, grounded, rows };
}

export function formatGroundingEval(r: GroundingEvalResult): string {
  const pct = (n: number, d: number): string => (d > 0 ? `${((n / d) * 100).toFixed(0)}%` : "n/a");
  const line = (label: string, s: SourceScore): string =>
    `  ${label.padEnd(7)} landed ${s.landed}/${s.scored} (${pct(s.landed, s.scored)})   ` +
    `recall@1 ${s.top1}/${s.scored} (${pct(s.top1, s.scored)})   ` +
    `MRR ${s.scored > 0 ? (s.mrrSum / s.scored).toFixed(2) : "n/a"}`;
  const rank = (x: number | null): string => (x === null ? " · " : x === 0 ? " ✗ " : `#${x} `.padStart(3));

  const lines: string[] = [];
  lines.push("Unified grounding eval — did the right material land, and how well-ranked?");
  lines.push("");
  lines.push(`  questions:      ${r.total}`);
  lines.push(line("FACTS", r.facts));
  lines.push(line("TURNS", r.turns));
  lines.push(`  fully grounded: ${r.grounded}/${r.total}  (all declared material present)`);
  lines.push("");
  lines.push("  fact  turn   (landed f/t)  question");
  for (const row of r.rows) {
    lines.push(
      `  ${rank(row.factRank)}  ${rank(row.turnRank)}   ${String(row.factCount).padStart(2)}/${String(row.turnCount).padStart(2)}       ${row.question}`,
    );
  }
  return lines.join("\n");
}
