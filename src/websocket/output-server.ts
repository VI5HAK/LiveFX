import { pack } from "msgpackr";
import WebSocket, { WebSocketServer } from "ws";
import type { RawData } from "ws";
import type { ClientMessage, QuoteState } from "../types/index.js";
import { buildDelta } from "../utils/delta.js";
import { logger } from "../utils/logger.js";

interface ClientState {
  ws: WebSocket;
  subscriptions: Set<string>;
  lastSent: Map<string, QuoteState>;
}

export type GetQuoteFn = (symbol: string) => QuoteState | undefined;

/**
 * Output WebSocket server with per-client subscriptions,
 * delta updates, and MessagePack binary frames.
 */
export class OutputServer {
  private wss: WebSocketServer | null = null;
  private readonly clients = new Set<ClientState>();
  private getQuote: GetQuoteFn = () => undefined;

  constructor(private readonly port: number) {}

  setQuoteResolver(fn: GetQuoteFn): void {
    this.getQuote = fn;
  }

  start(): void {
    this.wss = new WebSocketServer({
      port: this.port,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 6 },
        threshold: 64,
      },
    });

    this.wss.on("connection", (ws) => {
      const client: ClientState = {
        ws,
        subscriptions: new Set(),
        lastSent: new Map(),
      };
      this.clients.add(client);
      logger.info("Client connected", { total: this.clients.size });

      ws.on("message", (data) => this.handleClientMessage(client, data));
      ws.on("close", () => {
        this.clients.delete(client);
        logger.info("Client disconnected", { total: this.clients.size });
      });
      ws.on("error", (err) => {
        logger.warn("Client error", { error: String(err) });
      });

      ws.send(
        JSON.stringify({
          type: "welcome",
          message: "Send { type: 'subscribe', symbols: ['EURUSD'] }",
        })
      );
    });

    logger.info("Output WebSocket server listening", { port: this.port });
  }

  /** Broadcast delta update to subscribed clients. */
  broadcast(quote: QuoteState): void {
    for (const client of this.clients) {
      if (!client.subscriptions.has(quote.symbol)) continue;
      if (client.ws.readyState !== WebSocket.OPEN) continue;

      const prev = client.lastSent.get(quote.symbol);
      const delta = buildDelta(prev, quote);
      if (!delta) continue;

      client.lastSent.set(quote.symbol, quote);
      client.ws.send(pack(delta));
    }
  }

  stop(): void {
    for (const client of this.clients) {
      client.ws.close();
    }
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private handleClientMessage(
    client: ClientState,
    data: RawData
  ): void {
    try {
      const msg = JSON.parse(String(data)) as ClientMessage;

      switch (msg.type) {
        case "subscribe":
          this.subscribe(client, msg.symbols);
          break;
        case "unsubscribe":
          this.unsubscribe(client, msg.symbols);
          break;
        case "ping":
          client.ws.send(JSON.stringify({ type: "pong" }));
          break;
        default:
          client.ws.send(
            JSON.stringify({ type: "error", message: "Unknown message type" })
          );
      }
    } catch {
      client.ws.send(
        JSON.stringify({ type: "error", message: "Invalid JSON" })
      );
    }
  }

  private subscribe(client: ClientState, symbols: string[]): void {
    for (const sym of symbols) {
      const upper = sym.toUpperCase();
      client.subscriptions.add(upper);

      const quote = this.getQuote(upper);
      if (quote) {
        client.lastSent.delete(upper);
        const delta = buildDelta(undefined, quote);
        if (delta) {
          client.lastSent.set(upper, quote);
          client.ws.send(pack(delta));
        }
      }
    }

    client.ws.send(
      JSON.stringify({
        type: "subscribed",
        symbols: [...client.subscriptions],
      })
    );
  }

  private unsubscribe(client: ClientState, symbols: string[]): void {
    for (const sym of symbols) {
      const upper = sym.toUpperCase();
      client.subscriptions.delete(upper);
      client.lastSent.delete(upper);
    }

    client.ws.send(
      JSON.stringify({
        type: "unsubscribed",
        symbols: [...client.subscriptions],
      })
    );
  }
}
