import WebSocket from "ws";
import type { RawData } from "ws";
import type { RawTick } from "../types/index.js";
import { extractTicks } from "./tick-normalizer.js";
import { logger } from "../utils/logger.js";

export type TickHandler = (tick: RawTick) => void;
export type MessageHandler = () => void;

/**
 * Connects to upstream pricing feed with automatic reconnect
 * and exponential backoff.
 */
export class FeedConsumer {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private onTick: TickHandler | null = null;
  private onMessage: MessageHandler | null = null;

  constructor(
    private readonly url: string,
    private readonly reconnectMinMs: number,
    private readonly reconnectMaxMs: number
  ) {}

  start(handler: TickHandler, onMessage?: MessageHandler): void {
    this.onTick = handler;
    this.onMessage = onMessage ?? null;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;

    logger.info("Connecting to input feed", { url: this.sanitizeUrl(this.url) });

    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.on("open", () => {
      this.reconnectAttempt = 0;
      logger.info("Input feed connected");
    });

    ws.on("message", (data, isBinary) => {
      this.handleMessage(data, isBinary);
    });

    ws.on("error", (err) => {
      logger.error("Input feed error", { error: String(err) });
    });

    ws.on("close", (code, reason) => {
      logger.warn("Input feed closed", {
        code,
        reason: reason.toString(),
      });
      this.scheduleReconnect();
    });
  }

  private handleMessage(data: RawData, isBinary: boolean): void {
    try {
      const text = isBinary ? data.toString() : String(data);
      this.onMessage?.();
      const parsed: unknown = JSON.parse(text);
      const ticks = extractTicks(parsed);

      if (ticks.length === 0) {
        logger.debug("No ticks in feed message", {
          preview: text.slice(0, 200),
        });
        return;
      }

      for (const tick of ticks) {
        this.onTick?.(tick);
      }
    } catch (err) {
      logger.debug("Failed to parse feed message", { error: String(err) });
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;

    const delay = Math.min(
      this.reconnectMinMs * 2 ** this.reconnectAttempt,
      this.reconnectMaxMs
    );
    this.reconnectAttempt += 1;

    logger.info("Scheduling reconnect", { delayMs: delay });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private sanitizeUrl(url: string): string {
    return url.replace(/token=[^&]+/, "token=***");
  }
}
