import type { ScoredTurn } from "./types";

export const DEFAULT_RRF_K = 60; // spec's starting dampening constant

// A pre-ranked list to fuse. Generic over the row type — anything with an `id`
// works, so the same fuser serves both the turn corpus (ScoredTurn) and the
// facts store (FactRow). Only rank (list position) matters, never the row's
// score field, which is why mixing scales (ts_rank vs cosine) is fine.
export interface WeightedList<T extends { id: string } = ScoredTurn> {
  list: T[];
  weight: number;
}

// Reciprocal Rank Fusion over several pre-ranked lists. Each list contributes
// weight/(k + rank) per id, where rank is 0-based list position; ids appearing
// in several lists accumulate. Because only rank matters, the lexical and
// vector score scales (ts_rank vs cosine) never need reconciling. Returns the
// fused ids, best-first. This is the single fuser for all retrieval — facts and
// turns alike route through it.
export function reciprocalRankFusion<T extends { id: string }>(
  lists: WeightedList<T>[],
  k: number = DEFAULT_RRF_K,
): string[] {
  const scores = new Map<string, number>();
  for (const { list, weight } of lists) {
    list.forEach((hit, rank) => {
      scores.set(hit.id, (scores.get(hit.id) ?? 0) + weight / (k + rank));
    });
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}
