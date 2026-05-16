/** Lightweight in-process metrics (no external deps). */
export class Metrics {
  messagesReceived = 0;
  ticksReceived = 0;
  ticksProcessed = 0;
  ticksRejected = 0;
  ticksDropped = 0;
  spikesIgnored = 0;
  duplicatesIgnored = 0;
  outOfOrderIgnored = 0;
  persistWrites = 0;
  broadcastCount = 0;
  startedAt = Date.now();

  snapshot(): Record<string, number> {
    const uptimeSec = (Date.now() - this.startedAt) / 1000;
    return {
      messagesReceived: this.messagesReceived,
      ticksReceived: this.ticksReceived,
      ticksProcessed: this.ticksProcessed,
      ticksRejected: this.ticksRejected,
      ticksDropped: this.ticksDropped,
      spikesIgnored: this.spikesIgnored,
      duplicatesIgnored: this.duplicatesIgnored,
      outOfOrderIgnored: this.outOfOrderIgnored,
      persistWrites: this.persistWrites,
      broadcastCount: this.broadcastCount,
      uptimeSec: Math.round(uptimeSec),
      ticksPerSec:
        uptimeSec > 0
          ? Math.round((this.ticksProcessed / uptimeSec) * 100) / 100
          : 0,
    };
  }
}
