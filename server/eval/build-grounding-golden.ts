// Builds eval/golden-grounding.json for the UNIFIED-path eval: a mix of
// questions answerable from facts, from turns, or from either, each resolved to
// the real ids in the DB. Run after ingesting the corpus AND seeding facts:
//
//   ADVISOR_EMBEDDING_PROVIDER=voyage ADVISOR_PROVIDER=anthropic \
//     tsx --env-file-if-exists=../.env eval/build-grounding-golden.ts [--user eval@local]
//
// Unlike the turn-ablation golden, these carry no pinned filter — the grounding
// eval runs the real query path (parse included), measuring what the product
// actually lands in the prompt.

import { writeFile } from "node:fs/promises";
import { loadConfig } from "../src/config";
import { createPool } from "../src/db";
import { getOrCreateCliUser } from "../src/db/users";

interface Spec {
  question: string;
  factPatterns?: string[]; // ILIKE over facts.content
  turnPatterns?: string[]; // ILIKE over messages.content
  note?: string;
}

const SPECS: Spec[] = [
  { question: "Who is my manager?", factPatterns: ["%manager is Priya%"], note: "fact-only" },
  { question: "What code editor do I prefer?", factPatterns: ["%prefers VS Code%"], note: "fact-only" },
  { question: "What are my dietary restrictions?", factPatterns: ["%vegetarian%"], note: "fact-only" },
  { question: "Where do I live?", factPatterns: ["%lives in Seattle%"], note: "fact-only" },
  {
    question: "When is the public launch?",
    factPatterns: ["%launch date is March 3%"],
    turnPatterns: ["%move the public launch%"],
    note: "either source",
  },
  {
    question: "What is the codename for the migration project?",
    factPatterns: ["%codename is Seahorse%"],
    turnPatterns: ["%codenamed Seahorse%"],
    note: "either source",
  },
  { question: "What port does the dev server run on?", turnPatterns: ["%dev server runs on port 8787%"], note: "turn-only" },
  { question: "How did we handle duplicate ingestion?", turnPatterns: ["%ON CONFLICT DO NOTHING%"], note: "turn-only" },
];

async function idsFor(
  pool: ReturnType<typeof createPool>,
  userId: string,
  table: "facts" | "messages",
  patterns: string[],
): Promise<string[]> {
  const ids = new Set<string>();
  for (const pat of patterns) {
    const sql =
      table === "facts"
        ? `SELECT id FROM facts WHERE user_id = $1 AND content ILIKE $2`
        : `SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
             WHERE c.user_id = $1 AND m.content ILIKE $2`;
    const { rows } = await pool.query<{ id: string }>(sql, [userId, pat]);
    for (const r of rows) ids.add(r.id);
  }
  return [...ids];
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const i = process.argv.indexOf("--user");
  const email = i !== -1 ? process.argv[i + 1]! : "eval@local";
  try {
    const userId = await getOrCreateCliUser(pool, email);
    const questions: {
      question: string;
      expectedFactIds: string[];
      expectedTurnIds: string[];
    }[] = [];
    for (const spec of SPECS) {
      const expectedFactIds = spec.factPatterns ? await idsFor(pool, userId, "facts", spec.factPatterns) : [];
      const expectedTurnIds = spec.turnPatterns ? await idsFor(pool, userId, "messages", spec.turnPatterns) : [];
      if ((spec.factPatterns && expectedFactIds.length === 0) || (spec.turnPatterns && expectedTurnIds.length === 0)) {
        console.warn(`  !! unmatched expectation for: "${spec.question}"`);
      }
      questions.push({ question: spec.question, expectedFactIds, expectedTurnIds });
    }
    await writeFile(
      "eval/golden-grounding.json",
      JSON.stringify({ _generatedFrom: `${email} corpus + facts`, questions }, null, 2) + "\n",
      "utf8",
    );
    console.log(`wrote eval/golden-grounding.json for ${email}:`);
    for (const q of questions) {
      console.log(`  facts:${q.expectedFactIds.length} turns:${q.expectedTurnIds.length}  ${q.question}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
