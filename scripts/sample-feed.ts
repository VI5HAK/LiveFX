/**
 * One-shot script to print the shape of the first upstream message.
 * Usage: npx tsx scripts/sample-feed.ts
 */
import WebSocket from "ws";

const url =
  process.env.INPUT_WS_URL ??
  "wss://quotes.livefxhub.com/?token=Lkj@asd@123&100";

const ws = new WebSocket(url);
ws.on("message", (data) => {
  const text = String(data);
  console.log("length:", text.length);
  console.log("preview:", text.slice(0, 500));
  try {
    const parsed = JSON.parse(text);
    console.log("top-level keys:", Object.keys(parsed as object).slice(0, 10));
    const first = Object.entries(parsed as Record<string, unknown>)[0];
    if (first) console.log("first entry:", first[0], first[1]);
  } catch {
    console.log("(not JSON)");
  }
  ws.close();
  process.exit(0);
});
ws.on("error", (e) => {
  console.error(e);
  process.exit(1);
});
