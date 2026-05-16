# LiveFX Real-Time Pricing Engine

A real-time pricing engine that ingests market data from an upstream WebSocket feed, computes rolling 24-hour analytics, persists state to Redis, and serves optimized updates to clients over a dedicated WebSocket server.

## Documentation

For a detailed walkthrough of the codebase, architecture, problems encountered during development, and their solutions, see **[docs/PROJECT_REPORT.md](docs/PROJECT_REPORT.md)**.

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Upstream Feed  │────▶│  Quote Processor │────▶│  Output WS      │
│  (wss ingest)   │     │  rolling 24h     │     │  subscriptions  │
└─────────────────┘     │  dedupe/spikes   │     │  delta + msgpack│
                        └────────┬─────────┘     └─────────────────┘
                                 │
                                 ▼
                        ┌──────────────────┐
                        │  Redis (AOF)     │
                        └──────────────────┘
```

| Module | Responsibility |
|--------|----------------|
| `src/ingest/` | Upstream WebSocket consumer with auto-reconnect |
| `src/processing/` | Rolling 24h window, dedupe, spike filter, stats |
| `src/storage/` | Redis persistence for windows + latest quotes |
| `src/websocket/` | Client server, subscriptions, delta + MessagePack |
| `src/utils/` | Delta encoding, logging, metrics |

## Features

- **Rolling 24h stats** — Computes `low_24h`, `high_24h`, and `change_24h` from tick mid-prices (ignores upstream values).
- **Fault tolerance** — Auto-reconnect, duplicate detection, out-of-order rejection, price spike filtering.
- **Persistence** — Redis stores per-symbol tick windows and latest quotes; survives restarts.
- **Optimized payloads** — Delta updates (only changed fields) + MessagePack binary frames + permessage-deflate.
- **Low latency** — Non-blocking async pipeline; processing is in-memory with debounced Redis writes.

## Quick Start

### Docker (recommended)

```bash
docker compose up --build
```

- Output WebSocket: `ws://localhost:8080`
- Health: `http://localhost:8081/health`
- Metrics: `http://localhost:8081/metrics`

### Local development

```bash
# Start Redis
docker run -d -p 6379:6379 redis:7-alpine

npm install
npm run dev
```

## Client Protocol

### Subscribe

Send JSON text:

```json
{ "type": "subscribe", "symbols": ["EURUSD", "BTCUSD"] }
```

### Unsubscribe

```json
{ "type": "unsubscribe", "symbols": ["EURUSD"] }
```

### Updates

Quote updates are **binary MessagePack** frames with short keys:

| Key | Field |
|-----|-------|
| `s` | symbol |
| `b` | buy |
| `a` | ask (sell) |
| `l` | low 24h |
| `h` | high 24h |
| `c` | change 24h (%) |
| `t` | timestamp |
| `q` | sequence |

Only fields that changed since the last update for that client are included (delta compression).

Example Node.js client:

```javascript
import WebSocket from "ws";
import { unpack } from "msgpackr";

const ws = new WebSocket("ws://localhost:8080");
ws.on("open", () => {
  ws.send(JSON.stringify({ type: "subscribe", symbols: ["EURUSD"] }));
});
ws.on("message", (data) => {
  if (typeof data === "string") {
    console.log("control:", JSON.parse(data));
  } else {
    console.log("quote:", unpack(data));
  }
});
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `INPUT_WS_URL` | assignment feed URL | Upstream WebSocket |
| `OUTPUT_PORT` | `8080` | Client WebSocket port |
| `HEALTH_PORT` | `8081` | Health/metrics HTTP |
| `REDIS_URL` | `redis://localhost:6379` | Persistence |
| `WINDOW_MS` | `86400000` | Rolling window (24h) |
| `SPIKE_THRESHOLD_PCT` | `5` | Ignore ticks exceeding this % move |

## Engineering Decisions

1. **Mid-price for analytics** — `(buy + sell) / 2` drives rolling high/low/change for consistency.
2. **In-memory hot path** — Ticks are processed synchronously in memory; Redis writes are debounced (500ms) to meet the ≤50ms latency target.
3. **Delta + MessagePack** — Typical update frames are tens of bytes vs hundreds in full JSON.
4. **Graceful Redis degradation** — Engine runs without Redis if unavailable; persistence is best-effort.
5. **Out-of-order policy** — Ticks with `timestamp < lastTimestamp` for a symbol are dropped (simple, predictable).

## Project Structure

```
src/
├── ingest/feed-consumer.ts    # Upstream WebSocket
├── processing/
│   ├── quote-processor.ts     # Orchestration
│   ├── rolling-window.ts      # 24h window
│   └── dedupe.ts              # Duplicate detection
├── storage/redis-store.ts     # Persistence
├── websocket/output-server.ts # Client server
├── utils/                     # Delta, logger, metrics
├── types/index.ts
├── config.ts
└── index.ts
```

## Payload size demo

Compare upstream batch size (~12 KB) vs per-client delta (MessagePack, often &lt; 100 bytes):

```bash
npm run measure-payload
```
