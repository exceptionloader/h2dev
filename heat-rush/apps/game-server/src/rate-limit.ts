/** Token-Bucket, der pro Server-Tick aufgefüllt wird (deterministisch, ohne Uhr). */
export class TokenBucket {
  private tokens: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerTick: number,
  ) {
    this.tokens = capacity;
  }

  refill(): void {
    this.tokens = Math.min(this.capacity, this.tokens + this.refillPerTick);
  }

  tryTake(): boolean {
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
