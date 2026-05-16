import Redis from "ioredis";
import type { QuoteState, WindowTick } from "../types/index.js";
import { logger } from "../utils/logger.js";

const WINDOW_PREFIX = "livefx:window:";
const QUOTE_PREFIX = "livefx:quote:";
const SYMBOLS_KEY = "livefx:symbols";

export interface PersistedSymbol {
  symbol: string;
  ticks: WindowTick[];
  quote?: QuoteState;
}

/**
 * Redis persistence for rolling windows and latest quotes.
 * Survives process restarts.
 */
export class RedisStore {
  private redis: Redis | null = null;
  private connected = false;

  constructor(private readonly url: string) {}

  async connect(): Promise<boolean> {
    try {
      this.redis = new Redis(this.url, {
        maxRetriesPerRequest: 3,
        lazyConnect: true,
        enableReadyCheck: true,
      });
      await this.redis.connect();
      this.connected = true;
      logger.info("Redis connected", { url: this.maskUrl(this.url) });
      return true;
    } catch (err) {
      logger.warn("Redis unavailable, running without persistence", {
        error: String(err),
      });
      this.redis = null;
      this.connected = false;
      return false;
    }
  }

  isConnected(): boolean {
    return this.connected && this.redis !== null;
  }

  async disconnect(): Promise<void> {
    if (this.redis) {
      await this.redis.quit();
      this.redis = null;
      this.connected = false;
    }
  }

  async saveQuote(quote: QuoteState, ticks: WindowTick[]): Promise<void> {
    if (!this.redis) return;
    const pipe = this.redis.pipeline();
    pipe.sadd(SYMBOLS_KEY, quote.symbol);
    pipe.set(QUOTE_PREFIX + quote.symbol, JSON.stringify(quote));
    pipe.set(WINDOW_PREFIX + quote.symbol, JSON.stringify(ticks));
    await pipe.exec();
  }

  async loadAll(): Promise<PersistedSymbol[]> {
    if (!this.redis) return [];

    const symbols = await this.redis.smembers(SYMBOLS_KEY);
    const result: PersistedSymbol[] = [];

    for (const symbol of symbols) {
      const [ticksRaw, quoteRaw] = await this.redis.mget(
        WINDOW_PREFIX + symbol,
        QUOTE_PREFIX + symbol
      );

      let ticks: WindowTick[] = [];
      if (ticksRaw) {
        try {
          ticks = JSON.parse(ticksRaw) as WindowTick[];
        } catch {
          logger.warn("Failed to parse window ticks", { symbol });
        }
      }

      let quote: QuoteState | undefined;
      if (quoteRaw) {
        try {
          quote = JSON.parse(quoteRaw) as QuoteState;
        } catch {
          logger.warn("Failed to parse quote", { symbol });
        }
      }

      result.push({ symbol, ticks, quote });
    }

    logger.info("Loaded persisted state", { symbols: result.length });
    return result;
  }

  private maskUrl(url: string): string {
    try {
      const u = new URL(url);
      if (u.password) u.password = "***";
      return u.toString();
    } catch {
      return "redis://***";
    }
  }
}
