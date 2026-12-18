// The search behind the `search_memory` tool. Structured, not natural-language:
// the agent model supplies the query AND the filters (time window, source), so
// there is NO separate query-parse step here — the orchestrating model is the
// parser. Reuses the retrieval you already have: retrieveTurns for the turn
// corpus, the fact searches fused with RRF for the facts store.
//
// Note on the time filter: it is applied to TURNS (hard WHERE) but not to FACTS
// — facts are the always-on profile layer and the fact searches aren't
// time-scoped, consistent with the rest of the app.

import type { Pool } from "../db";
import type { EmbeddingProvider } from "../embeddings/types";
import type { ParsedQuery } from "../recall/types";
import { retrieveTurns } from "../recall/retrieve";
import { reciprocalRankFusion } from "../recall/fuse";
import { searchSimilarFacts, searchFactsByText, type FactRow } from "../db/facts";

export type MemorySource = "facts" | "turns" | "any";

export interface SearchMemoryArgs {
  userId: string;
  query: string;
  timeStart?: string | null; // YYYY-MM-DD, inclusive lower bound
  timeEnd?: string | null; // YYYY-MM-DD, exclusive upper bound
  source?: MemorySource; // default "any"
}

export interface MemoryHit {
  id: string;
  kind: "fact" | "turn";
  date: string | null;
  speaker?: string;
  content: string;
}

export interface SearchDeps {
  pool: Pool;
  embeddingProvider: EmbeddingProvider;
}

const PER_SOURCE = 5;
const MAX_HITS = 8;

export async function searchMemory(
  deps: SearchDeps,
  args: SearchMemoryArgs,
): Promise<MemoryHit[]> {
  const source = args.source ?? "any";
  const [embedding] = await deps.embeddingProvider.embed([args.query]);
  const questionEmbedding = embedding ?? null;

  const timeRange =
    args.timeStart || args.timeEnd
      ? {
          start: args.timeStart ? `${args.timeStart}T00:00:00Z` : null,
          end: args.timeEnd ? `${args.timeEnd}T00:00:00Z` : null,
        }
      : null;
  const parsed: ParsedQuery = {
    timeRange,
    people: [],
    surfaces: [],
    keyTerms: [],
    semanticQuery: args.query,
  };

  const hits: MemoryHit[] = [];

  if (source === 'any' || source === 'turns') {
    const turns = await retrieveTurns(
      { pool: deps.pool },
      { userId: args.userId, parsed, questionEmbedding, mode: "hybrid", topK: PER_SOURCE },
    );
    for (const t of turns) {
      hits.push({ id: t.id, kind: "turn", date: t.ts.slice(0, 10), speaker: t.speaker, content: t.text });
    }
  }

  if (source === 'any' || source === 'facts') {
    const [vec, lex] = await Promise.all([
      questionEmbedding ? searchSimilarFacts(deps.pool, args.userId, questionEmbedding, PER_SOURCE) : Promise.resolve([]),
      searchFactsByText(deps.pool, args.userId, args.query, PER_SOURCE),
    ]);
    const byId = new Map<string, { content: string; date: string | null }>();
    for (const f of [...vec, ...lex]) {
      byId.set(f.id, { content: f.content, date: f.created_at ? f.created_at.slice(0, 10) : null });
    }
    const ids = reciprocalRankFusion<FactRow>([
      { list: vec, weight: 1 },
      { list: lex, weight: 1 },
    ]).slice(0, PER_SOURCE);
    for (const id of ids) {
      const f = byId.get(id);
      if (f) hits.push({ id, kind: "fact", date: f.date, content: f.content });
    }
  }

  return hits.slice(0, MAX_HITS);
}
