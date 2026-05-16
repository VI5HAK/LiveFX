import type { WindowTick } from "../types/index.js";

export interface RollingStats {
  low24h: number;
  high24h: number;
  change24h: number;
}

/**
 * Per-symbol rolling 24h window.
 * Maintains ticks in chronological order and recomputes stats on each update.
 */
export class RollingWindow {
  private readonly ticks: WindowTick[] = [];
  private readonly windowMs: number;

  constructor(windowMs: number) {
    this.windowMs = windowMs;
  }

  get size(): number {
    return this.ticks.length;
  }

  /** Restore window from persisted ticks (must be sorted by timestamp). */
  load(ticks: WindowTick[]): void {
    this.ticks.length = 0;
    for (const t of ticks) {
      if (Number.isFinite(t.mid) && Number.isFinite(t.timestamp)) {
        this.ticks.push(t);
      }
    }
  }

  /** Export ticks for persistence. */
  export(): WindowTick[] {
    return [...this.ticks];
  }

  /** Prune ticks older than window and append new mid price. */
  add(mid: number, timestamp: number): RollingStats {
    const cutoff = timestamp - this.windowMs;
    while (this.ticks.length > 0 && this.ticks[0]!.timestamp < cutoff) {
      this.ticks.shift();
    }

    // Insert in timestamp order for out-of-order ticks within window
    const tick: WindowTick = { mid, timestamp };
    if (
      this.ticks.length === 0 ||
      timestamp >= this.ticks[this.ticks.length - 1]!.timestamp
    ) {
      this.ticks.push(tick);
    } else {
      let inserted = false;
      for (let i = this.ticks.length - 1; i >= 0; i--) {
        if (this.ticks[i]!.timestamp <= timestamp) {
          this.ticks.splice(i + 1, 0, tick);
          inserted = true;
          break;
        }
      }
      if (!inserted) this.ticks.unshift(tick);
      // Re-prune after insert
      while (this.ticks.length > 0 && this.ticks[0]!.timestamp < cutoff) {
        this.ticks.shift();
      }
    }

    return this.computeStats(mid);
  }

  private computeStats(currentMid: number): RollingStats {
    if (this.ticks.length === 0) {
      return { low24h: currentMid, high24h: currentMid, change24h: 0 };
    }

    let low = this.ticks[0]!.mid;
    let high = this.ticks[0]!.mid;
    for (const t of this.ticks) {
      if (t.mid < low) low = t.mid;
      if (t.mid > high) high = t.mid;
    }

    const oldest = this.ticks[0]!.mid;
    const change24h =
      oldest !== 0 ? ((currentMid - oldest) / oldest) * 100 : 0;

    return { low24h: low, high24h: high, change24h };
  }
}
