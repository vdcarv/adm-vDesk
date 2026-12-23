interface LimiterEntry {
  failures: number[];
  blockedUntil: number;
}

export class SlidingRateLimiter {
  private readonly entries = new Map<string, LimiterEntry>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly blockMs: number;

  constructor(maxFailures = 5, windowMs = 5 * 60_000, blockMs = 15 * 60_000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (!entry) return { allowed: true, retryAfterSec: 0 };
    if (entry.blockedUntil > now) {
      return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000) };
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.windowMs);
    if (entry.failures.length === 0) {
      this.entries.delete(key);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(key: string): { blocked: boolean; retryAfterSec: number } {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { failures: [], blockedUntil: 0 };
      this.entries.set(key, entry);
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.windowMs);
    entry.failures.push(now);
    if (entry.failures.length >= this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
      entry.failures = [];
      return { blocked: true, retryAfterSec: Math.ceil(this.blockMs / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.entries.delete(key);
  }
}

export function escapeCsvCell(value: unknown): string {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  // Guard against spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}
