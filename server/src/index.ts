import { loadConfig } from "./config";
import { createApp } from "./app";
import { log, setLogLevel } from "./logger";
import { createLlmProvider } from "./llm";
import { createPool } from "./db";
import { createEmbeddingProvider } from "./embeddings";
import { startRunRecovery } from "./agent/recovery";

// Step 1: load config, build the Express app, and start listening.
const config = loadConfig();
setLogLevel(config.logLevel);
const llmProvider = createLlmProvider(config);
const pool = createPool(config.databaseUrl);
const embeddingProvider = createEmbeddingProvider(config);
const app = createApp(config, llmProvider, pool, embeddingProvider);

// Re-apply browser tool results whose resume failed or whose server died.
const stopRunRecovery = startRunRecovery({ pool, llmProvider, embeddingProvider });

const server = app.listen(config.port, () => {
  log.info(
    `personal-assistant server listening on http://localhost:${config.port}`,
  );
  log.info(
    `  provider=${config.llmProviderName} model=${config.llmModel} logLevel=${config.logLevel}`,
  );
});

// Close the port cleanly on Ctrl+C / termination so `tsx watch` restarts and
// repeated runs don't leave the port stuck in use.
function shutdown(): void {
  stopRunRecovery();
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
