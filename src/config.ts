import type { AppConfig } from "./types/index.js";

const HOUR_MS = 60 * 60 * 1000;

export function loadConfig(): AppConfig {
  return {
    inputWsUrl:
      process.env.INPUT_WS_URL ??
      "wss://quotes.livefxhub.com/?token=Lkj@asd@123&100",
    outputPort: Number(process.env.OUTPUT_PORT ?? 8080),
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    windowMs: Number(process.env.WINDOW_MS ?? 24 * HOUR_MS),
    spikeThresholdPct: Number(process.env.SPIKE_THRESHOLD_PCT ?? 5),
    dedupeCacheSize: Number(process.env.DEDUPE_CACHE_SIZE ?? 10_000),
    reconnectMinMs: Number(process.env.RECONNECT_MIN_MS ?? 500),
    reconnectMaxMs: Number(process.env.RECONNECT_MAX_MS ?? 30_000),
  };
}
