import type { AppConfig, QuoteState, RawTick } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { DedupeCache } from "./dedupe.js";
import { RollingWindow } from "./rolling-window.js";

export type QuoteUpdateHandler = (quote: QuoteState) => void;

/**
 * Validates ticks, maintains per-symbol rolling windows,
 * and emits computed quote state.
 */
export class QuoteProcessor {
  private readonly windows = new Map<string, RollingWindow>();
  private readonly lastTimestamp = new Map<string, number>();
  private readonly lastMid = new Map<string, number>();
  private readonly quotes = new Map<string, QuoteState>();
  private readonly dedupe: DedupeCache;
  private seq = 0;
  private handler: QuoteUpdateHandler | null = null;

  constructor(private readonly config: AppConfig) {
    this.dedupe = new DedupeCache(config.dedupeCacheSize);
  }

  onUpdate(handler: QuoteUpdateHandler): void {
    this.handler = handler;
  }

  getQuote(symbol: string): QuoteState | undefined {
    return this.quotes.get(symbol);
  }

  getAllQuotes(): QuoteState[] {
    return [...this.quotes.values()];
  }

  /** Hydrate from Redis on startup. */
  hydrate(
    symbol: string,
    ticks: { mid: number; timestamp: number }[],
    latest?: QuoteState
  ): void {
    const window = this.getOrCreateWindow(symbol);
    window.load(ticks);
    if (latest) {
      this.quotes.set(symbol, latest);
      this.lastTimestamp.set(symbol, latest.timestamp);
      this.lastMid.set(symbol, latest.mid);
    }
  }

  getWindowTicks(symbol: string): { mid: number; timestamp: number }[] {
    return this.getOrCreateWindow(symbol).export();
  }

  /** @returns true if tick was applied */
  process(raw: RawTick): boolean {
    const { symbol, buy, sell, timestamp } = raw;

    if (!symbol || !Number.isFinite(buy) || !Number.isFinite(sell)) return false;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;

    if (this.dedupe.isDuplicate(symbol, timestamp, buy, sell)) return false;

    const lastTs = this.lastTimestamp.get(symbol);
    if (lastTs !== undefined && timestamp < lastTs) {
      logger.debug("Out-of-order tick ignored", { symbol, timestamp, lastTs });
      return false;
    }

    const mid = (buy + sell) / 2;
    const lastMid = this.lastMid.get(symbol);

    if (lastMid !== undefined && this.isSpike(lastMid, mid)) {
      logger.warn("Price spike ignored", {
        symbol,
        lastMid,
        mid,
        pct: ((Math.abs(mid - lastMid) / lastMid) * 100).toFixed(2),
      });
      return false;
    }

    const window = this.getOrCreateWindow(symbol);
    const stats = window.add(mid, timestamp);

    this.seq += 1;
    const quote: QuoteState = {
      symbol,
      buy,
      sell,
      mid,
      low24h: stats.low24h,
      high24h: stats.high24h,
      change24h: Number(stats.change24h.toFixed(4)),
      timestamp,
      seq: this.seq,
    };

    this.lastTimestamp.set(symbol, timestamp);
    this.lastMid.set(symbol, mid);
    this.quotes.set(symbol, quote);
    this.handler?.(quote);
    return true;
  }

  private isSpike(prev: number, next: number): boolean {
    if (prev === 0) return false;
    const pct = (Math.abs(next - prev) / prev) * 100;
    return pct > this.config.spikeThresholdPct;
  }

  private getOrCreateWindow(symbol: string): RollingWindow {
    let w = this.windows.get(symbol);
    if (!w) {
      w = new RollingWindow(this.config.windowMs);
      this.windows.set(symbol, w);
    }
    return w;
  }
}
