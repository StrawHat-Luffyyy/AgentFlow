/** Thrown when more work is waiting than the limiter allows; the API answers 503 with Retry-After. */
export class OverloadedError extends Error {}

/** Runs at most `concurrency` tasks at once and queues at most `maxQueued` more. */
export function createConcurrencyLimiter(concurrency: number, maxQueued: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (running >= concurrency) {
      if (waiting.length >= maxQueued) throw new OverloadedError("Too many requests are waiting for this resource");
      // The finishing task hands its slot over, so `running` is not incremented again here.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running += 1;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/**
 * Fixed-window request counter per caller, in memory and therefore per API process: with N
 * replicas a caller can reach N times the limit. Returns 0, or milliseconds until the window ends.
 */
export function createRateLimiter(maxPerMinute: number, now: () => number = Date.now) {
  const windowMs = 60_000;
  let windowStart = now();
  let counts = new Map<string, number>();
  return (key: string): number => {
    if (now() - windowStart >= windowMs) {
      windowStart = now();
      counts = new Map();
    }
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= maxPerMinute ? 0 : Math.max(1, windowStart + windowMs - now());
  };
}

/** Rejects if `work` has not settled in time. The work itself is not cancelled. */
export async function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
