import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { FeedConsumer } from "./ingest/feed-consumer.js";
import { QuoteProcessor } from "./processing/quote-processor.js";
import { RedisStore } from "./storage/redis-store.js";
import { logger } from "./utils/logger.js";
import { Metrics } from "./utils/metrics.js";
import { OutputServer } from "./websocket/output-server.js";
import type { QuoteState } from "./types/index.js";

const config = loadConfig();
const metrics = new Metrics();
const processor = new QuoteProcessor(config);
const store = new RedisStore(config.redisUrl);
const output = new OutputServer(config.outputPort);
const feed = new FeedConsumer(
  config.inputWsUrl,
  config.reconnectMinMs,
  config.reconnectMaxMs
);

const pendingPersist = new Map<
  string,
  { quote: QuoteState; ticks: ReturnType<QuoteProcessor["getWindowTicks"]> }
>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
const PERSIST_DEBOUNCE_MS = 500;

async function main(): Promise<void> {
  await store.connect();
  const persisted = await store.loadAll();
  for (const { symbol, ticks, quote } of persisted) {
    processor.hydrate(symbol, ticks, quote);
  }

  output.setQuoteResolver((sym) => processor.getQuote(sym));
  output.start();

  processor.onUpdate((quote) => {
    metrics.ticksProcessed += 1;
    output.broadcast(quote);
    metrics.broadcastCount += 1;
    schedulePersist(quote);
  });

  feed.start(
    (tick) => {
      metrics.ticksReceived += 1;
      const processed = processor.process(tick);
      if (!processed) metrics.ticksRejected += 1;
    },
    () => {
      metrics.messagesReceived += 1;
    }
  );

  startHealthServer();
  setupShutdown();

  logger.info("Pricing engine started", {
    outputPort: config.outputPort,
    redis: store.isConnected(),
  });
}

function schedulePersist(quote: QuoteState): void {
  if (!store.isConnected()) return;

  pendingPersist.set(quote.symbol, {
    quote,
    ticks: processor.getWindowTicks(quote.symbol),
  });

  if (!persistTimer) {
    persistTimer = setTimeout(() => {
      void flushPersist();
    }, PERSIST_DEBOUNCE_MS);
  }
}

async function flushPersist(): Promise<void> {
  persistTimer = null;
  if (!store.isConnected() || pendingPersist.size === 0) return;

  const batch = [...pendingPersist.entries()];
  pendingPersist.clear();

  for (const [, { quote, ticks }] of batch) {
    try {
      await store.saveQuote(quote, ticks);
      metrics.persistWrites += 1;
    } catch (err) {
      logger.error("Persist failed", {
        symbol: quote.symbol,
        error: String(err),
      });
    }
  }
}

function startHealthServer(): void {
  const port = Number(process.env.HEALTH_PORT ?? 8081);
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          redis: store.isConnected(),
          clients: output.clientCount,
          symbols: processor.getAllQuotes().length,
        })
      );
      return;
    }

    if (req.url === "/metrics") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(metrics.snapshot()));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(port, () => {
    logger.info("Health server listening", { port });
  });
}

function setupShutdown(): void {
  const shutdown = async (signal: string) => {
    logger.info("Shutting down", { signal });
    feed.stop();
    output.stop();
    if (persistTimer) {
      clearTimeout(persistTimer);
      await flushPersist();
    }
    await store.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error("Fatal startup error", { error: String(err) });
  process.exit(1);
});
