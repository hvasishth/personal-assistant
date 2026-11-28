// Exercises the live chat's grounding exactly as routes/chat.ts does — calls
// buildPromptMessages with real providers against a corpus — and prints the
// assembled system prompt, so you can see the time-filtered recall turns that
// get injected. A debugging aid, not part of the app.
//
//   ADVISOR_PROVIDER=anthropic ADVISOR_EMBEDDING_PROVIDER=voyage \
//     tsx --env-file-if-exists=../.env eval/debug-chat-recall.ts [--user eval@local]

import { loadConfig } from "../src/config";
import { setLogLevel } from "../src/logger";
import { createPool } from "../src/db";
import { createLlmProvider } from "../src/llm";
import { createEmbeddingProvider } from "../src/embeddings";
import { getOrCreateCliUser } from "../src/recall/repo";
import { buildPromptMessages } from "../src/memory/retrieval";

const QUESTIONS = [
  "What was the codename for the migration project?", // no time filter
  "What did we agree on in September?", // September window — time filter should bite
];

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel("info");
  const pool = createPool(config.databaseUrl);
  const llmProvider = createLlmProvider(config);
  const embeddingProvider = createEmbeddingProvider(config);
  const i = process.argv.indexOf("--user");
  const email = i !== -1 ? process.argv[i + 1]! : "eval@local";
  try {
    const userId = await getOrCreateCliUser(pool, email);
    for (const q of QUESTIONS) {
      console.log("\n==================================================");
      console.log("USER:", q);
      console.log("==================================================");
      const messages = await buildPromptMessages(
        { pool, embeddingProvider, llmProvider },
        { userId, conversationId: "debug", history: [], userMessage: q },
      );
      const system = messages.find((m) => m.role === "system");
      console.log("\n--- SYSTEM PROMPT ---\n" + (system?.content ?? "(none)"));
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
