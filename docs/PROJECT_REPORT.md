# LiveFX Real-Time Pricing Engine-Project Report

This document describes the codebase, engineering decisions, problems encountered during development, and how each problem was resolved. It is intended for reviewers, interviewers, or future maintainers who want to understand the system beyond the README quick-start.

---

## 1. Project Overview

### 1.1 Assignment Goal

Build a real-time pricing engine that:

1. Connects to an external WebSocket feed and consumes market prices continuously.
2. Ignores upstream `low_24h`, `high_24h`, and `change_24h` and **computes them** from tick history.
3. Maintains a **rolling 24-hour window** of price data per symbol.
4. Exposes a **custom WebSocket server** with symbol subscriptions.
5. **Optimizes outbound payload size** (target: well under 10 KB per client update).
6. Meets **low latency** requirements (processing in roughly one tick / ≤50 ms).
7. Handles **fault tolerance** (reconnect, duplicates, out-of-order, spikes).
8. **Persists state** so restarts do not lose rolling windows.
9. Runs via **Docker Compose**.

### 1.2 Technology Stack

| Layer | Choice |
|-------|--------|
| Runtime | Node.js 20 |
| Language | TypeScript (ES modules) |
| WebSocket | `ws` library |
| Serialization | `msgpackr` (binary deltas) |
| Persistence | Redis 7 (AOF enabled) |
| Containers | Docker + Docker Compose |
| Manual testing | `websocat` (Rust CLI WebSocket client) |

### 1.3 Repository Layout

```
livefx/
├── src/
│   ├── index.ts                 # Application entry, wiring, health HTTP
│   ├── config.ts                # Environment-based configuration
│   ├── types/index.ts           # Shared TypeScript interfaces
│   ├── ingest/
│   │   ├── feed-consumer.ts     # Upstream WebSocket client
│   │   └── tick-normalizer.ts   # Parse heterogeneous feed formats
│   ├── processing/
│   │   ├── quote-processor.ts   # Validation, stats, orchestration
│   │   ├── rolling-window.ts    # 24h deque + high/low/change
│   │   └── dedupe.ts            # Duplicate tick detection
│   ├── storage/
│   │   └── redis-store.ts       # Persist/load windows and quotes
│   ├── websocket/
│   │   └── output-server.ts     # Client server, subscriptions, broadcast
│   └── utils/
│       ├── delta.ts             # Delta compression between states
│       ├── logger.ts            # Structured logging
│       └── metrics.ts           # In-process counters
├── scripts/
│   ├── sample-feed.ts           # Inspect one upstream message
│   └── measure-payload.ts       # Compare input vs output sizes
├── Dockerfile
├── docker-compose.yml
├── README.md
└── docs/
    └── PROJECT_REPORT.md        # This file
```

---

## 2. System Architecture

### 2.1 High-Level Data Flow

```
                    ┌─────────────────────────────────────────┐
                    │         Upstream Feed (wss)              │
                    │  ~12 KB JSON batches (100+ symbols)      │
                    └──────────────────┬──────────────────────┘
                                       │
                                       ▼
                    ┌─────────────────────────────────────────┐
                    │  FeedConsumer (ingest/feed-consumer)     │
                    │  • Auto-reconnect + exponential backoff  │
                    │  • JSON parse → extractTicks()           │
                    └──────────────────┬──────────────────────┘
                                       │ RawTick per symbol
                                       ▼
                    ┌─────────────────────────────────────────┐
                    │  QuoteProcessor (processing/)            │
                    │  • Dedupe, out-of-order, spike filter    │
                    │  • RollingWindow → low/high/change 24h   │
                    └──────────┬──────────────────┬───────────┘
                               │                  │
              debounced 500ms  │                  │ on each valid tick
                               ▼                  ▼
                    ┌──────────────────┐  ┌──────────────────┐
                    │  RedisStore      │  │  OutputServer    │
                    │  windows+quotes  │  │  delta+msgpack   │
                    └──────────────────┘  └────────┬─────────┘
                                                   │
                                                   ▼
                                        ┌──────────────────┐
                                        │  WS Clients      │
                                        │  ws://host:8080  │
                                        └──────────────────┘
```

### 2.2 Design Principles

1. **Hot path in memory** : Tick processing never awaits Redis or disk I/O. This keeps per-tick latency low.
2. **Debounced persistence** : Redis writes batch every 500 ms per changed symbols to avoid blocking the event loop.
3. **Fan-out per client** : Each client maintains its own `lastSent` map so deltas are relative to what *that* client already received.
4. **Graceful degradation** : If Redis is unavailable at startup, the engine still runs; persistence is skipped until Redis is reachable.

---

## 3. Module-by-Module Codebase Explanation

### 3.1 Entry Point (`src/index.ts`)

The main file wires all components:

1. Load config from environment variables.
2. Connect to Redis and **hydrate** `QuoteProcessor` from persisted symbol data.
3. Start the output WebSocket server on port 8080 (default).
4. Register `processor.onUpdate` to broadcast quotes and schedule Redis persistence.
5. Start `FeedConsumer` with callbacks that update metrics.
6. Expose HTTP endpoints on port 8081: `/health` and `/metrics`.
7. On `SIGINT`/`SIGTERM`, flush pending Redis writes and exit cleanly.

**Key constant:** `PERSIST_DEBOUNCE_MS = 500-balances durability vs write load.

---

### 3.2 Configuration (`src/config.ts`)

All tunables are read from environment variables with sensible defaults:

| Variable | Default | Purpose |
|----------|---------|---------|
| `INPUT_WS_URL` | Assignment feed URL | Upstream WebSocket |
| `OUTPUT_PORT` | 8080 | Client server |
| `REDIS_URL` | redis://localhost:6379 | Persistence |
| `WINDOW_MS` | 86400000 (24h) | Rolling window length |
| `SPIKE_THRESHOLD_PCT` | 5 | Max % price jump per tick |
| `DEDUPE_CACHE_SIZE` | 10000 | LRU dedupe entries |
| `RECONNECT_MIN_MS` / `RECONNECT_MAX_MS` | 500 / 30000 | Backoff bounds |

---

### 3.3 Ingest Layer

#### `feed-consumer.ts`

- Opens a WebSocket to the upstream URL.
- On each message: parse JSON, call `extractTicks()`, invoke the tick handler for each normalized tick.
- On disconnect: schedule reconnect with exponential backoff (capped at 30 s).
- Masks the token in logs for security.

#### `tick-normalizer.ts`

**Critical component** added after discovering the real feed format.

The assignment documentation shows a simple per-tick JSON object:

```json
{ "symbol": "EURUSD", "buy": 1.1234, "sell": 1.1236, "timestamp": ... }
```

The **actual** live feed sends large batched messages:

```json
{
  "type": "market_update",
  "time": 1778928409,
  "data": {
    "market_prices": {
      "EURUSD": { "buy": "1.12", "sell": "1.14", "change_24h": 0, ... },
      "AUDCAD": { ... }
    }
  }
}
```

Differences from the documented format:

- Symbols are **keys** in `market_prices`, not a `symbol` field inside each object.
- Prices are **strings**, not numbers.
- Timestamp is a single **`time`** field at the message root (Unix seconds), not per symbol.
- One message contains **many symbols** (~12 KB total).

`extractTicks()` handles:

- Wrapper keys: `data`, `quotes`, `payload`, etc.
- Nested `market_prices` maps.
- Field aliases: `bid`/`ask`, `b`/`a`.
- Timestamp normalization (seconds → milliseconds).
- Generic symbol-keyed maps for forward compatibility.

---

### 3.4 Processing Layer

#### `quote-processor.ts`

Central orchestrator. For each `RawTick`:

1. **Validate** — symbol, finite buy/sell, positive timestamp.
2. **Dedupe** — fingerprint `symbol:timestamp:buy:sell`; skip if seen recently.
3. **Out-of-order** — if `timestamp < lastTimestamp[symbol]`, drop.
4. **Spike filter** — if mid-price jumps more than `SPIKE_THRESHOLD_PCT` vs last mid, drop and log.
5. **Rolling window** — append mid-price, prune ticks older than 24h.
6. **Emit** -`QuoteState` with computed `low24h`, `high24h`, `change24h`.

Returns `boolean` so metrics can count rejected ticks.

**Mid-price:** `(buy + sell) / 2` is used for all rolling statistics for consistency.

**Change %:** `((currentMid - oldestMidInWindow) / oldestMidInWindow) * 100`

Upstream `low`, `high`, and `change_24h` inside each symbol object are **intentionally ignored**.

#### `rolling-window.ts`

- Stores `WindowTick[]` with `{ mid, timestamp }`.
- On each add: remove ticks where `timestamp < now - WINDOW_MS`.
- Supports limited out-of-order insert (binary search style splice).
- Recomputes min/max over the window for high/low.
- Exports ticks for Redis persistence.

#### `dedupe.ts`

- Fixed-size LRU implemented with `Set` + array queue.
- Prevents processing identical ticks from feed replays or duplicate delivery.

---

### 3.5 Storage Layer (`redis-store.ts`)

Redis keys:

| Key pattern | Content |
|-------------|---------|
| `livefx:symbols` | Set of all symbol names |
| `livefx:quote:{symbol}` | JSON `QuoteState` (latest) |
| `livefx:window:{symbol}` | JSON array of `WindowTick` |

Uses Redis **AOF** (`appendonly yes` in docker-compose) for durability.

On startup, `loadAll()` restores windows and quotes into `QuoteProcessor.hydrate()`.

If Redis connection fails, logs a warning and continues without persistence.

---

### 3.6 WebSocket Output Layer (`output-server.ts`)

- Listens on `OUTPUT_PORT` (8080).
- Enables `perMessageDeflate` for WebSocket-level compression.
- **Control messages** (JSON text): `subscribe`, `unsubscribe`, `ping`.
- **Quote updates** (binary): MessagePack-encoded deltas.

Per-client state:

- `subscriptions: Set<string>` — uppercase symbols.
- `lastSent: Map<string, QuoteState>` — for delta computation.

On subscribe, sends a full delta snapshot for symbols that already have state.

#### `delta.ts`

Builds minimal update objects with short keys:

| Key | Meaning |
|-----|---------|
| `s` | symbol |
| `b` | buy |
| `a` | ask (sell) |
| `l` | low 24h |
| `h` | high 24h |
| `c` | change 24h % |
| `t` | timestamp |
| `q` | sequence number |

Only fields that changed vs `lastSent` are included in subsequent updates.

---

### 3.7 Utilities

#### `metrics.ts`

Counters exposed at `GET /metrics`:

- `messagesReceived` — upstream WS frames
- `ticksReceived` — normalized ticks after `extractTicks`
- `ticksProcessed` — passed validation and updated state
- `ticksRejected` — failed validation/filters
- `broadcastCount`, `persistWrites`, `uptimeSec`, `ticksPerSec`

#### `logger.ts`

ISO-timestamped logs with configurable `LOG_LEVEL`.

---

### 3.8 Helper Scripts

| Script | Purpose |
|--------|---------|
| `scripts/sample-feed.ts` | Print first upstream message shape and size |
| `scripts/measure-payload.ts` | Compare ~12 KB input vs MessagePack delta sizes |

Run: `npm run measure-payload`

---

## 4. Docker Setup

### `Dockerfile`

Multi-stage build:

1. **builder** — `npm install`, `tsc` compile TypeScript.
2. **runner** — production deps only, run `node dist/index.js` as non-root `node` user.

### `docker-compose.yml`

Two services:

1. **redis** — port 6379, volume `redis-data`, healthcheck via `redis-cli ping`.
2. **pricing-engine** — ports 8080 (WS) and 8081 (HTTP), depends on healthy Redis.

---

## 5. Client Protocol Summary

### Subscribe (JSON text)

```json
{ "type": "subscribe", "symbols": ["EURUSD"] }
```

### Response

```json
{ "type": "subscribed", "symbols": ["EURUSD"] }
```

### Quote stream

Binary MessagePack frames (not human-readable in `websocat` without decoding).

Use the Node client in README or:

```bash
npm run measure-payload
```

---

## 6. Problems Encountered and Solutions

This section documents every significant issue hit during implementation and testing.

---

### Problem 1: Docker permission denied on `docker.sock`

**Symptom:**

```
permission denied while trying to connect to the docker API at unix:///var/run/docker.sock
```

**Cause:** User account was not in the `docker` group (or Docker daemon not running).

**Solution:**

- Short-term: `sudo docker compose up --build`
- Proper fix: `sudo usermod -aG docker $USER`, re-login, then run without sudo
- Ensure Docker service is enabled: `sudo systemctl enable --now docker`

---

### Problem 2: TypeScript build failure — `WebSocket` used as namespace

**Symptom:**

```
error TS2702: 'WebSocket' only refers to a type, but is being used as a namespace here.
src/websocket/output-server.ts(98,11)
```

**Cause:** Named import `{ WebSocket }` from `ws` was type-only in strict mode, so `WebSocket.OPEN` and `WebSocket.RawData` failed.

**Solution:**

```typescript
import WebSocket, { WebSocketServer } from "ws";
import type { RawData } from "ws";
```

Use `WebSocket.OPEN` with default import; use `RawData` type alias instead of `WebSocket.RawData`.

Same pattern applied in `feed-consumer.ts`.

---

### Problem 3: `npm install` failed in automated environment

**Symptom:**

```
npm error code EAI_AGAIN
getaddrinfo EAI_AGAIN registry.npmjs.org
```

**Cause:** DNS/network restrictions in sandboxed CI or agent environment.

**Solution:** Run `npm install` on the developer machine or inside Docker build (which has network during `docker compose build`). Not an application bug.

---

### Problem 4: Zero ticks processed despite high `ticksReceived` (CRITICAL)

**Symptom:**

```json
{
  "ticksReceived": 27617,
  "ticksProcessed": 0,
  "broadcastCount": 0
}
```

Client could subscribe but received **no quote updates**.

**Cause:** Feed format mismatch. The ingest layer treated each ~12 KB message as a single tick object expecting `{ symbol, buy, sell, timestamp }`. Real messages look like:

```json
{
  "type": "market_update",
  "time": 1778928091,
  "data": { "market_prices": { "EURUSD": { "buy": "...", "sell": "..." } } }
}
```

Validation failed silently because `symbol` was undefined and prices were nested strings.

**Solution:**

1. Created `src/ingest/tick-normalizer.ts` with `extractTicks()` to unpack batched formats.
2. Added support for `market_prices`, string-to-number coercion, and root-level `time`.
3. Updated `feed-consumer.ts` to emit one `RawTick` per symbol per message.
4. Added `ticksRejected` metric and `messagesReceived` vs `ticksReceived` for observability.

**Verification after fix:**

```json
{
  "messagesReceived": 193,
  "ticksReceived": 332,
  "ticksProcessed": 328,
  "broadcastCount": 328
}
```

---

### Problem 5: `websocat` shows subscribe but no readable quotes

**Symptom:** During manual testing with `websocat`, only JSON control messages appeared:

```
{"type":"welcome","message":"Send { type: 'subscribe', symbols: ['EURUSD'] }"}
{"type":"subscribe","symbols":["EURUSD"]}
{"type":"subscribed","symbols":["EURUSD"]}
```

No human-readable quote lines followed.

**Context:** `websocat` was installed via the Rust toolchain (`cargo install websocat`) and used to connect to `ws://localhost:8080` while the stack ran under Docker Compose. The subscription handshake succeeded, which confirmed the output WebSocket server, port mapping, and JSON control protocol were working.

**Cause (two factors):**

1. **Binary quote frames** — Quote updates are **MessagePack**, not JSON. `websocat` prints them as non-text (garbled or invisible), not as structured quote objects.
2. **Earlier ingest bug** — Before the tick normalizer fix, `ticksProcessed` stayed at `0`, so no quotes were broadcast even after a successful subscribe. After the fix, binary frames are sent but still do not look like JSON in `websocat`.

**Solution:**

- Treat a successful `subscribed` response as proof of the control channel.
- Confirm data path with metrics: `ticksProcessed` and `broadcastCount` should increase.
- Decode binary frames with Node + `msgpackr`, or use `scripts/measure-payload.ts` / a small test client.
- Subscribe to symbols present in the live feed (`EURUSD`, `AUDCAD`, `NZDUSD`, etc.).

---

### Problem 6: Redis memory overcommit warning

**Symptom:**

```
WARNING Memory overcommit must be enabled!
```

**Cause:** Host kernel setting `vm.overcommit_memory=0`, common on Linux.

**Solution:** For development, safe to ignore. For production Redis host:

```bash
sudo sysctl vm.overcommit_memory=1
```

Does not affect application correctness in typical dev workloads.

---

### Problem 7: Understanding payload size requirements

**Question:** Assignment says input ~256 KB, output must be under 10 KB.

**Clarification:**

- **Input:** One upstream message ≈ **12 KB** containing ~100 symbols (not 256 KB in practice, but same principle).
- **Output:** Per-client, per-symbol **delta** in MessagePack is typically **25–80 bytes**, far under 10 KB.

**Solution:** Added `scripts/measure-payload.ts` to print side-by-side comparison:

```bash
npm run measure-payload
```

Demonstrates ~500× reduction from batch input to typical single-symbol delta.

---

## 7. Fault Tolerance Implementation

| Requirement | Implementation |
|-------------|----------------|
| Disconnects | `FeedConsumer` exponential backoff reconnect |
| Duplicates | `DedupeCache` keyed by symbol+timestamp+buy+sell |
| Out-of-order | Drop tick if `timestamp < lastTimestamp[symbol]` |
| Price spikes | Reject if mid moves > `SPIKE_THRESHOLD_PCT` (default 5%) |
| Restart survival | Redis AOF + hydrate on startup |

---

## 8. Performance and Latency

| Technique | Rationale |
|-----------|-----------|
| Synchronous in-memory processing | No await on hot path |
| Debounced Redis (500 ms) | Avoid I/O per tick |
| Delta + MessagePack | Minimize bytes on wire |
| perMessageDeflate | Extra compression for larger frames |
| Event-driven `ws` handlers | Standard Node non-blocking I/O |

Observed ~35 ticks/sec processed in testing with multi-symbol batches, well within assignment latency expectations.

---

## 9. How to Run and Verify

### Start stack

```bash
docker compose up --build
```

Wait for logs similar to:

```
pricing-engine-1  | [INFO] Redis connected
pricing-engine-1  | [INFO] Output WebSocket server listening {"port":8080}
pricing-engine-1  | [INFO] Input feed connected
```

### Health and metrics

```bash
curl http://localhost:8081/health
curl http://localhost:8081/metrics
```

Example healthy metrics after the feed-format fix:

```json
{
  "messagesReceived": 193,
  "ticksReceived": 332,
  "ticksProcessed": 328,
  "ticksRejected": 4,
  "broadcastCount": 328,
  "persistWrites": 243,
  "ticksPerSec": 35.49
}
```

### Inspect feed format

```bash
npx tsx scripts/sample-feed.ts
```

### Measure payload compression

```bash
npm run measure-payload
```

---

## 10. Manual Testing with websocat (Rust)

End-to-end testing of the **output WebSocket server** was performed using **websocat**, a command-line WebSocket client written in Rust. This is a practical way to verify subscriptions without writing a full client application.

### 10.1 Installing websocat via Rust

Prerequisites: Rust toolchain ([rustup](https://rustup.rs)).

```bash
# Install Rust (if not already installed)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# Install websocat from crates.io
cargo install websocat

# Verify
websocat --version
```

On Fedora/Linux, ensure `~/.cargo/bin` is on your `PATH` so `websocat` is found in new shells.

Alternative install methods (not used in this project but equivalent): distro packages where available, or prebuilt binaries from the websocat releases page.

### 10.2 Test procedure

1. Start the pricing engine:

   ```bash
   docker compose up --build
   ```

2. In a second terminal, connect to the local output server:

   ```bash
   websocat ws://localhost:8080
   ```

3. Observe the welcome message (JSON text):

   ```json
   {"type":"welcome","message":"Send { type: 'subscribe', symbols: ['EURUSD'] }"}
   ```

4. Send a subscribe command (paste and press Enter):

   ```json
   {"type":"subscribe","symbols":["EURUSD"]}
   ```

5. Observe the subscription confirmation (JSON text):

   ```json
   {"type":"subscribed","symbols":["EURUSD"]}
   ```

### 10.3 Recorded test session (actual output)

The following transcript is from a real test run against `ws://localhost:8080`:

```
websocat ws://localhost:8080
{"type":"welcome","message":"Send { type: 'subscribe', symbols: ['EURUSD'] }"}
{"type":"subscribe","symbols":["EURUSD"]}
{"type":"subscribed","symbols":["EURUSD"]}
```

**Interpretation:**

| Observation | Conclusion |
|-------------|------------|
| Welcome received | Output server accepts connections on port 8080 |
| `subscribed` includes `EURUSD` | JSON control protocol and subscription routing work |
| No readable quote lines after subscribe | Expected — quotes are binary MessagePack, not JSON |

After the ingest normalizer fix, additional binary frames are delivered to the client for each quote update; they do not render as JSON in `websocat`.

### 10.4 Correlating websocat with backend health

While `websocat` is connected and subscribed, confirm the pipeline in another terminal:

```bash
curl http://localhost:8081/metrics
```

- `ticksProcessed` > 0 — ingest and processing are working
- `broadcastCount` > 0 — server is emitting updates (including to subscribed clients)

### 10.5 Reading quote data (beyond websocat)

`websocat` is ideal for **control-plane** testing (connect, subscribe, ping). For **data-plane** verification (decoded quotes), use Node:

```bash
cd /home/vishak/Projects/livefx
node -e "
const WebSocket = require('ws');
const { unpack } = require('msgpackr');
const ws = new WebSocket('ws://localhost:8080');
ws.on('open', () => ws.send(JSON.stringify({ type: 'subscribe', symbols: ['EURUSD'] })));
ws.on('message', (d) => typeof d === 'string' ? console.log('control:', d) : console.log('quote:', unpack(d)));
"
```

Example decoded quote shape:

```json
{ "s": "EURUSD", "b": 1.12, "a": 1.14, "l": 1.11, "h": 1.15, "c": 0.04, "t": 1778928409000, "q": 42 }
```

### 10.6 Other useful websocat commands

```bash
# Ping (expect JSON pong)
echo '{"type":"ping"}' | websocat ws://localhost:8080

# Unsubscribe
echo '{"type":"unsubscribe","symbols":["EURUSD"]}' | websocat ws://localhost:8080
```

### Verify persistence

```bash
docker compose restart pricing-engine
curl http://localhost:8081/health   # symbols > 0 after warm-up
```

---



## 11. Summary

This project implements a production-style real-time pricing pipeline: ingest batched upstream data, normalize heterogeneous JSON, compute rolling 24-hour analytics in memory, persist debounced state to Redis, and serve space-efficient deltas to subscribed WebSocket clients.

The most important lesson from development was **never assume the feed matches documentation** , always inspect live messages (`sample-feed.ts`) and align metrics (`ticksReceived` vs `ticksProcessed`) to detect silent parsing failures early.

The codebase is modular (`ingest` → `processing` → `storage` / `websocket`), configurable via environment variables, and runnable with a single `docker compose up --build` command.

---

