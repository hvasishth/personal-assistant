// Run the agent loop from the terminal and watch each step.
//
//   npm run agent -- "<question>" [--user <email>]
//
// With the fake provider (ADVISOR_PROVIDER=fake) it runs offline: one search for
// a simple question, two for a compound "X and Y" — handy for building the loop.
// With anthropic it's the real thing. Either way you see each tool call, its
// result, and the streamed final answer.

import { loadConfig } from "../config";
import { setLogLevel } from "../logger";
import { createPool } from "../db";
import { createLlmProvider } from "../llm";
import { createEmbeddingProvider } from "../embeddings";
import { getOrCreateCliUser } from "../db/users";
import { runAgent } from "../agent/loop";

const SYSTEM =
  "You are a helpful personal assistant. You have tools for searching the " +
  "user's memory — their durable profile facts and their conversation/notes " +
  "history. Whenever answering needs information about the user or what was " +
  "said or decided, use the appropriate tool: search, read the results, and " +
  "search again with a refined query or a narrower time window if needed. " +
  "Prefer the retrieved material over assumptions, cite the ids you rely on, " +
  "and if nothing relevant turns up, say so plainly.";

function indent(text: string, pad: string, maxLines: number): string {
  const lines = text.split("\n").filter((l) => l.trim());
  const shown = lines.slice(0, maxLines).map((l) => pad + l).join("\n");
  return lines.length > maxLines ? `${shown}\n${pad}…(+${lines.length - maxLines} more)` : shown;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const question = argv.find((a) => !a.startsWith("--"));
  const userIdx = argv.indexOf("--user");
  const email = userIdx !== -1 ? argv[userIdx + 1]! : "eval@local";
  if (!question) {
    console.error('usage: npm run agent -- "<question>" [--user <email>]');
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  setLogLevel("warn"); // quiet the per-call logs so the step trace is readable
  const pool = createPool(config.databaseUrl);
  try {
    const llmProvider = createLlmProvider(config);
    const embeddingProvider = createEmbeddingProvider(config);
    const userId = await getOrCreateCliUser(pool, email);

    console.log(`\nQ: ${question}`);
    console.log(`(provider=${llmProvider.name}, embeddings=${embeddingProvider.name}, user=${email})`);

    let answerStarted = false;
    const outcome = await runAgent(
      { pool, llmProvider, embeddingProvider },
      { userId, system: SYSTEM, userMessage: question },
      {
        onToolCall: ({ step, name, input }) => {
          console.log(`\n  [step ${step}] → ${name}(${JSON.stringify(input)})`);
        },
        onToolResult: ({ content, isError }) => {
          console.log(indent((isError ? "ERROR: " : "") + content, "       ", 6));
        },
        onText: (t) => {
          if (!answerStarted) {
            process.stdout.write("\n\nA: ");
            answerStarted = true;
          }
          process.stdout.write(t);
        },
      },
    );
    console.log(`\n\n(${outcome.steps} model turn(s))`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
