import type { RawTick } from "../types/index.js";

const WRAPPER_KEYS = ["data", "quotes", "ticks", "symbols", "payload", "items"];

interface ParseContext {
  timestamp?: number;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function hasPriceFields(obj: Record<string, unknown>): boolean {
  return (
    toNumber(obj.buy) !== undefined ||
    toNumber(obj.bid) !== undefined ||
    toNumber(obj.b) !== undefined ||
    toNumber(obj.sell) !== undefined ||
    toNumber(obj.ask) !== undefined ||
    toNumber(obj.a) !== undefined
  );
}

function normalizeTimestamp(value: unknown): number | undefined {
  const n = toNumber(value);
  if (n === undefined || n <= 0) return undefined;
  if (n < 1e12) return Math.round(n * 1000);
  return Math.round(n);
}

function withContext(
  obj: Record<string, unknown>,
  ctx: ParseContext
): ParseContext {
  const ts = normalizeTimestamp(obj.time ?? obj.timestamp ?? obj.ts);
  return ts !== undefined ? { timestamp: ts } : ctx;
}

/** Normalize one quote object into a RawTick. */
export function normalizeTick(
  obj: Record<string, unknown>,
  symbolOverride?: string,
  ctx: ParseContext = {}
): RawTick | null {
  const symbol =
    (typeof obj.symbol === "string" && obj.symbol) ||
    (typeof obj.s === "string" && obj.s) ||
    (typeof obj.pair === "string" && obj.pair) ||
    (typeof obj.instrument === "string" && obj.instrument) ||
    symbolOverride;

  if (!symbol) return null;

  const buy =
    toNumber(obj.buy) ?? toNumber(obj.bid) ?? toNumber(obj.b);
  const sell =
    toNumber(obj.sell) ?? toNumber(obj.ask) ?? toNumber(obj.a);

  const timestamp = normalizeTimestamp(
    obj.timestamp ?? obj.ts ?? obj.time ?? obj.t ?? ctx.timestamp
  );

  if (buy === undefined || sell === undefined || timestamp === undefined) {
    return null;
  }

  return {
    symbol: symbol.toUpperCase(),
    buy,
    sell,
    timestamp,
  };
}

function extractSymbolMap(
  map: Record<string, unknown>,
  ctx: ParseContext
): RawTick[] {
  const ticks: RawTick[] = [];
  for (const [symbol, value] of Object.entries(map)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const tick = normalizeTick(value as Record<string, unknown>, symbol, ctx);
    if (tick) ticks.push(tick);
  }
  return ticks;
}

function isSymbolPriceMap(obj: Record<string, unknown>): boolean {
  const values = Object.values(obj);
  if (values.length === 0) return false;
  return values.every(
    (v) =>
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      hasPriceFields(v as Record<string, unknown>)
  );
}

/**
 * Extract ticks from upstream payloads.
 * Supports assignment format and livefxhub format:
 * { type, time, data: { market_prices: { EURUSD: { buy, sell } } } }
 */
export function extractTicks(
  parsed: unknown,
  ctx: ParseContext = {}
): RawTick[] {
  if (parsed === null || parsed === undefined) return [];

  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => extractTicks(item, ctx));
  }

  if (typeof parsed !== "object") return [];

  const obj = parsed as Record<string, unknown>;
  ctx = withContext(obj, ctx);

  if (obj.market_prices && typeof obj.market_prices === "object") {
    return extractSymbolMap(
      obj.market_prices as Record<string, unknown>,
      ctx
    );
  }

  if (
    typeof obj.symbol === "string" ||
    typeof obj.s === "string" ||
    typeof obj.pair === "string"
  ) {
    const tick = normalizeTick(obj, undefined, ctx);
    return tick ? [tick] : [];
  }

  for (const key of WRAPPER_KEYS) {
    if (key in obj) {
      return extractTicks(obj[key], ctx);
    }
  }

  if (isSymbolPriceMap(obj)) {
    return extractSymbolMap(obj, ctx);
  }

  const ticks: RawTick[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key === "type" || key === "time" || key === "timestamp") continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;

    const inner = value as Record<string, unknown>;
    if (isSymbolPriceMap(inner)) {
      ticks.push(...extractSymbolMap(inner, ctx));
      continue;
    }
    if (hasPriceFields(inner)) {
      const tick = normalizeTick(inner, key, ctx);
      if (tick) ticks.push(tick);
    }
  }

  return ticks;
}
