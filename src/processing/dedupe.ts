/** LRU-style dedupe cache for recent tick fingerprints. */
export class DedupeCache {
  private readonly keys = new Set<string>();
  private readonly order: string[] = [];
  private readonly maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  /** Returns true if this tick is a duplicate and should be ignored. */
  isDuplicate(symbol: string, timestamp: number, buy: number, sell: number): boolean {
    const key = `${symbol}:${timestamp}:${buy}:${sell}`;
    if (this.keys.has(key)) return true;

    this.keys.add(key);
    this.order.push(key);

    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift();
      if (oldest) this.keys.delete(oldest);
    }

    return false;
  }
}
