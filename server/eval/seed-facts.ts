// Seeds a known set of facts for the eval user so the unified-path eval has
// ground truth on the facts layer (ingest never extracts facts, so eval@local
// has none otherwise). Deterministic fixture, not real extraction — we're
// scoring retrieval, not extraction quality. Idempotent: wipes the user's facts
// first, then inserts.
//
//   ADVISOR_EMBEDDING_PROVIDER=voyage \
//     tsx --env-file-if-exists=../.env eval/seed-facts.ts [--user eval@local]
//
// Some facts deliberately overlap a turn in the corpus (launch date, codename)
// so a question can be satisfied from EITHER source; others are profile-only
// (manager, editor, diet) with no turn equivalent.

import { loadConfig } from "../src/config";
import { createPool } from "../src/db";
import { createEmbeddingProvider } from "../src/embeddings";
import { getOrCreateCliUser } from "../src/db/users";
import { insertFact } from "../src/db/facts";

// The 7 ANSWER facts the golden questions target (content kept exact so
// build-grounding-golden can resolve them), each surrounded by near-miss DECOYS
// in the same domain, plus unrelated FILLER for volume. With ~40 facts and
// MAX_FACTS=6, landing the right one in the prompt is no longer automatic — the
// decoys share the question's key terms, so only real semantic ranking wins.
const PLANTED_FACTS: { subject: string; content: string }[] = [
  // manager (answer + decoys)
  { subject: "manager", content: "The user's manager is Priya." },
  { subject: "manager", content: "The user's skip-level manager is Marco." },
  { subject: "manager", content: "The user's previous manager was Luke." },
  { subject: "manager", content: "Dana is the user's tech lead, not their manager." },
  { subject: "manager", content: "The user mentors a junior engineer named Sam." },
  // editor (answer + decoys)
  { subject: "editor", content: "The user prefers VS Code as their code editor." },
  { subject: "editor", content: "The user used Vim for years before switching editors." },
  { subject: "editor", content: "The user keeps Sublime Text around for quick edits." },
  { subject: "editor", content: "The user dislikes working in Eclipse." },
  { subject: "editor", content: "The team's shared formatter is Prettier." },
  // diet (answer + decoys)
  { subject: "diet", content: "The user is vegetarian." },
  { subject: "diet", content: "The user's partner is vegan." },
  { subject: "diet", content: "The user avoids shellfish due to an allergy." },
  { subject: "diet", content: "The user drinks oat-milk lattes." },
  { subject: "diet", content: "The office caters pizza every Friday." },
  // location (answer + decoys)
  { subject: "location", content: "The user lives in Seattle." },
  { subject: "location", content: "The user grew up in Portland." },
  { subject: "location", content: "The user's office is in Bellevue." },
  { subject: "location", content: "The user travels to San Francisco most months." },
  { subject: "location", content: "The user's parents live in Chicago." },
  // standup time (answer + decoys)
  { subject: "standup time", content: "The user's preferred standup time is 8:45am." },
  { subject: "standup time", content: "The user blocks focus time from 2 to 4pm." },
  { subject: "standup time", content: "The user's 1:1 with Priya is on Tuesdays." },
  { subject: "standup time", content: "The team retro is every other Friday afternoon." },
  // launch date (answer + decoys) — also present in the turn corpus
  { subject: "launch date", content: "The public launch date is March 3, 2027." },
  { subject: "launch date", content: "The internal beta opens February 1, 2027." },
  { subject: "launch date", content: "The code freeze is set for February 20, 2027." },
  { subject: "launch date", content: "The marketing campaign starts in April 2027." },
  // migration codename (answer + decoys) — also present in the turn corpus
  { subject: "migration codename", content: "The migration project's codename is Seahorse." },
  { subject: "migration codename", content: "The analytics project is codenamed Compass." },
  { subject: "migration codename", content: "The onboarding revamp is codenamed Sprout." },
  { subject: "migration codename", content: "The deprecated prototype was nicknamed Jellyfish." },
  // unrelated filler (volume / noise)
  { subject: "language", content: "The user's favorite programming language is TypeScript." },
  { subject: "hours", content: "The user's working hours are 9am to 6pm Pacific." },
  { subject: "pets", content: "The user has two cats named Mochi and Pixel." },
  { subject: "theme", content: "The user prefers dark mode in every app." },
  { subject: "commute", content: "The user commutes to the office by bike." },
  { subject: "coffee", content: "The user's coffee order is a flat white." },
  { subject: "hobby", content: "The user runs on weekend mornings." },
  { subject: "desk", content: "The user uses a standing desk." },
  { subject: "reading", content: "The user reads science fiction on the commute." },
];

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const embeddings = createEmbeddingProvider(config);
  const i = process.argv.indexOf("--user");
  const email = i !== -1 ? process.argv[i + 1]! : "eval@local";
  try {
    const userId = await getOrCreateCliUser(pool, email);
    const { rowCount } = await pool.query(`DELETE FROM facts WHERE user_id = $1`, [userId]);
    const vectors = await embeddings.embed(PLANTED_FACTS.map((f) => f.content));
    let inserted = 0;
    for (let k = 0; k < PLANTED_FACTS.length; k++) {
      const f = PLANTED_FACTS[k]!;
      const embedding = vectors[k];
      if (!embedding) throw new Error(`no embedding for fact: ${f.content}`);
      await insertFact(pool, {
        userId,
        content: f.content,
        subject: f.subject,
        embedding,
        embeddingModel: embeddings.name,
      });
      inserted++;
    }
    console.log(`seed-facts ${email}: cleared ${rowCount ?? 0}, inserted ${inserted} facts`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
