import type { QuoteDelta, QuoteState } from "../types/index.js";

/** Build a delta with only fields that changed since `prev`. */
export function buildDelta(
  prev: QuoteState | undefined,
  next: QuoteState
): QuoteDelta | null {
  if (!prev) {
    return {
      s: next.symbol,
      b: next.buy,
      a: next.sell,
      l: next.low24h,
      h: next.high24h,
      c: next.change24h,
      t: next.timestamp,
      q: next.seq,
    };
  }

  const delta: QuoteDelta = { s: next.symbol };
  let changed = false;

  if (prev.buy !== next.buy) {
    delta.b = next.buy;
    changed = true;
  }
  if (prev.sell !== next.sell) {
    delta.a = next.sell;
    changed = true;
  }
  if (prev.low24h !== next.low24h) {
    delta.l = next.low24h;
    changed = true;
  }
  if (prev.high24h !== next.high24h) {
    delta.h = next.high24h;
    changed = true;
  }
  if (prev.change24h !== next.change24h) {
    delta.c = next.change24h;
    changed = true;
  }
  if (prev.timestamp !== next.timestamp) {
    delta.t = next.timestamp;
    changed = true;
  }
  if (prev.seq !== next.seq) {
    delta.q = next.seq;
    changed = true;
  }

  return changed ? delta : null;
}
