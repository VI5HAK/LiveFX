/** Raw tick from upstream feed (some fields ignored for computation). */
export interface RawTick {
  symbol: string;
  buy: number;
  sell: number;
  low_24h?: number;
  high_24h?: number;
  change_24h?: number;
  timestamp: number;
}

/** Single price point in the rolling window. */
export interface WindowTick {
  mid: number;
  timestamp: number;
}

/** Computed quote state served to clients. */
export interface QuoteState {
  symbol: string;
  buy: number;
  sell: number;
  mid: number;
  low24h: number;
  high24h: number;
  change24h: number;
  timestamp: number;
  seq: number;
}

/** Compact delta payload (short keys for minimal size). */
export interface QuoteDelta {
  s: string;
  b?: number;
  a?: number;
  l?: number;
  h?: number;
  c?: number;
  t?: number;
  q?: number;
}

export type ClientMessage =
  | { type: "subscribe"; symbols: string[] }
  | { type: "unsubscribe"; symbols: string[] }
  | { type: "ping" };

export interface AppConfig {
  inputWsUrl: string;
  outputPort: number;
  redisUrl: string;
  windowMs: number;
  spikeThresholdPct: number;
  dedupeCacheSize: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
}
