/**
 * Compare upstream message size vs outbound delta (MessagePack).
 *
 * Usage:
 *   npx tsx scripts/measure-payload.ts
 */
import { pack } from "msgpackr";
import WebSocket from "ws";
import { extractTicks } from "../src/ingest/tick-normalizer.js";
import { buildDelta } from "../src/utils/delta.js";
import type { QuoteState } from "../src/types/index.js";

const INPUT_URL =
  process.env.INPUT_WS_URL ??
  "wss://quotes.livefxhub.com/?token=Lkj@asd@123&100";

function bytes(label: string, buf: Buffer | string): number {
  const n = typeof buf === "string" ? Buffer.byteLength(buf, "utf8") : buf.length;
  return n;
}

function kb(n: number): string {
  return `${(n / 1024).toFixed(2)} KB`;
}

function printRow(name: string, size: number, note?: string): void {
  const line = `  ${name.padEnd(28)} ${String(size).padStart(6)} B  (${kb(size)})`;
  console.log(note ? `${line}  — ${note}` : line);
}

const ws = new WebSocket(INPUT_URL);

ws.on("message", (data) => {
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const text = raw.toString("utf8");
  const ticks = extractTicks(JSON.parse(text));

  console.log("\n=== Payload size comparison ===\n");
  printRow("Upstream (1 WS message)", raw.length, "full market_update batch");

  if (ticks.length === 0) {
    console.log("\nNo ticks extracted — check feed format.\n");
    ws.close();
    process.exit(1);
  }

  console.log(`  ${"Symbols in message".padEnd(28)} ${String(ticks.length).padStart(6)}     (${ticks.length} instruments)`);

  const t = ticks[0]!;
  const mid = (t.buy + t.sell) / 2;
  const quote: QuoteState = {
    symbol: t.symbol,
    buy: t.buy,
    sell: t.sell,
    mid,
    low24h: mid,
    high24h: mid,
    change24h: 0,
    timestamp: t.timestamp,
    seq: 1,
  };

  const fullJson = JSON.stringify(quote);
  const fullDelta = buildDelta(undefined, quote)!;
  const fullMsgpack = pack(fullDelta);

  printRow("Per-symbol JSON (full)", bytes("", fullJson), "if sent as JSON");
  printRow("Per-symbol delta (JSON)", bytes("", JSON.stringify(fullDelta)));
  printRow("Per-symbol delta (msgpack)", fullMsgpack.length, "what clients receive (1st)");

  const quote2: QuoteState = {
    ...quote,
    buy: t.buy + 0.00001,
    sell: t.sell + 0.00001,
    mid: mid + 0.00001,
    seq: 2,
  };
  const smallDelta = buildDelta(quote, quote2)!;
  const smallMsgpack = pack(smallDelta);

  printRow("Typical update (msgpack)", smallMsgpack.length, "only changed fields");
  console.log("\n  Typical delta keys:", Object.keys(smallDelta).join(", "));
  console.log(
    `\n  Ratio (upstream / typical delta): ${(raw.length / smallMsgpack.length).toFixed(0)}x smaller per tick`
  );
  console.log(
    `  Assignment target: output < 10 KB — typical delta is ${smallMsgpack.length < 10_240 ? "OK" : "TOO LARGE"}\n`
  );

  ws.close();
  process.exit(0);
});

ws.on("error", (err) => {
  console.error(err);
  process.exit(1);
});

setTimeout(() => {
  console.error("Timeout waiting for feed message");
  process.exit(1);
}, 15_000);
